/**
 * Night City Atlas (Cyberpunk RED): an interactive 3D map of Night City for Foundry VTT, with a
 * 2045 / 2077 era toggle, districts, buildings, GM-placed pins, drawn gang and corp turf, routes,
 * and a ruler with Cyberpunk RED travel times. Built on the same core as City Atlas, with its own
 * ID, settings and socket so the two modules never interfere.
 *
 * Map content (base maps, districts, buildings) is NOT part of the module: it loads from a data
 * folder in the Foundry Data directory (setting "Map data folder"), described by a manifest.json.
 */
import { AtlasView } from "./atlas-view.js";
import { DEFAULT_SPEEDS, ERAS, FALLBACK_VIEW, emptyData, inEra } from "./defaults.js";
import { configForm, pinForm, routeForm, territoryForm } from "./forms.js";

const MODULE_ID = "night-city-cpr";
const SOCKET = `module.${MODULE_ID}`;
const { ApplicationV2 } = foundry.applications.api;

/* ---------------------------------------------------------------- MapLibre loader */

let mapLibrePromise = null;
function loadMapLibre() {
	if (globalThis.maplibregl) return Promise.resolve(globalThis.maplibregl);
	mapLibrePromise ??= new Promise((resolve, reject) => {
		const s = document.createElement("script");
		s.src = foundry.utils.getRoute(`modules/${MODULE_ID}/lib/maplibre-gl.js`);
		s.onload = () => (globalThis.maplibregl ? resolve(globalThis.maplibregl) : reject(new Error("MapLibre didn't load")));
		s.onerror = () => reject(new Error("Couldn't load lib/maplibre-gl.js"));
		document.head.appendChild(s);
	});
	return mapLibrePromise;
}

/* ---------------------------------------------------------------- map content (private data folder) */

let worldPromise = null;

/** The data folder's URL, with no trailing slash. */
function dataFolderUrl() {
	const folder = String(game.settings.get(MODULE_ID, "dataFolder") || "night-city-data").replace(/^\/+|\/+$/g, "");
	return foundry.utils.getRoute(folder);
}

/** Expand the compact 2045 building format (grid rectangles) into GeoJSON. */
function gridRectsToGeoJSON(src) {
	const G = src.G, r = src.rects, k = 3 * (src.heightScale ?? 1), features = [];
	const P = (x, y) => [G[0][0] * x + G[0][1] * y + G[0][2], G[1][0] * x + G[1][1] * y + G[1][2]];
	for (let i = 0; i < r.length; i += 5) {
		const x = r[i], y = r[i + 1], w = r[i + 2], h = r[i + 3];
		features.push({ type: "Feature", properties: { h: r[i + 4] * k, b: 0 },
			geometry: { type: "Polygon", coordinates: [[P(x, y), P(x + w, y), P(x + w, y + h), P(x, y + h), P(x, y)]] } });
	}
	return { type: "FeatureCollection", features };
}

/**
 * Load manifest.json and everything it points to, once. Resolves to
 * { view, eras: { "2045": {...}, "2077": {...} } } or { error }.
 */
function loadWorld({ reload = false } = {}) {
	if (reload) worldPromise = null;
	worldPromise ??= (async () => {
		const base = dataFolderUrl();
		const get = async (path, kind = "json") => {
			const res = await fetch(`${base}/${path}`);
			if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
			return kind === "json" ? res.json() : res;
		};
		try {
			const manifest = await get("manifest.json");
			const eras = {};
			for (const [key, e] of Object.entries(manifest.eras ?? {})) {
				const transit = e.transit?.file ? await get(e.transit.file).catch((err) => (console.warn(`${MODULE_ID} |`, err), null)) : null;
				const [districts, rawBuildings] = await Promise.all([
					e.districts ? get(e.districts).catch((err) => (console.warn(`${MODULE_ID} |`, err), null)) : null,
					e.buildings ? get(e.buildings).catch((err) => (console.warn(`${MODULE_ID} |`, err), null)) : null
				]);
				const regions = e.regions ? await get(e.regions).catch((err) => (console.warn(`${MODULE_ID} |`, err), null)) : null;
				const subdistricts = e.subdistricts ? await get(e.subdistricts).catch((err) => (console.warn(`${MODULE_ID} |`, err), null)) : null;
				const buildings = rawBuildings?.format === "grid-rects" ? gridRectsToGeoJSON(rawBuildings) : rawBuildings;
				const overlays = (e.overlays ?? []).map((o) => ({ ...o, imageUrl: o.image ? `${base}/${o.image}` : null, legendUrl: o.legend ? `${base}/${o.legend}` : null }));
				eras[key] = { ...e, key, imageUrl: e.image ? `${base}/${e.image}` : null, streetsUrl: e.streets ? `${base}/${e.streets}` : null, subdistrictsData: subdistricts, regionsData: regions, city3dUrl: e.city3d?.folder ? `${base}/${e.city3d.folder}` : null, cleanTilesUrl: e.clean?.tiles ? new URL(`${base}/${e.clean.tiles}`, window.location.href).href.replace(/%7B/g, "{").replace(/%7D/g, "}") : null, districts, buildings, overlays, transitData: transit };
			}
			if (!Object.keys(eras).length) throw new Error("manifest.json lists no eras");
			return { view: { ...FALLBACK_VIEW, ...(manifest.view ?? {}) }, eras, manifest };
		} catch (err) {
			console.error(`${MODULE_ID} | couldn't load the map data`, err);
			return { error: err.message, folder: game.settings.get(MODULE_ID, "dataFolder") };
		}
	})();
	return worldPromise;
}

/* ---------------------------------------------------------------- starter packs (pins, gang territories) */

/** An era's starter packs from the manifest (older data folders used a single "starterPins"). */
function eraPacks(e) {
	if (Array.isArray(e?.starterPacks)) return e.starterPacks;
	return e?.starterPins?.file ? [{ id: "pins", ...e.starterPins }] : [];
}

/**
 * GM: add one of an era's starter packs from the data folder: pins and/or territories, plus any
 * pin types and factions they need. Items already on the map (same source and reference) are skipped.
 */
async function importStarterPack(era, packId = "pins", { hidden = false } = {}) {
	if (!game.user.isGM) return 0;
	const world = await loadWorld();
	const sp = eraPacks(world?.eras?.[era]).find((p) => p.id === packId);
	if (!sp?.file) { ui.notifications.warn(`No "${packId}" pack for ${era} in the data folder.`); return 0; }
	const res = await fetch(`${dataFolderUrl()}/${sp.file}`);
	if (!res.ok) { ui.notifications.error(`Couldn't load ${sp.file}.`); return 0; }
	const pack = await res.json();
	let added = 0;
	await updateData((d) => {
		for (const t of pack.pinTypes ?? []) if (!d.config.pinTypes.some((x) => x.id === t.id)) d.config.pinTypes.splice(Math.max(0, d.config.pinTypes.length - 1), 0, structuredClone(t));
		for (const f of pack.factions ?? []) {
			const have = d.config.factions.find((x) => x.id === f.id);
			if (!have) d.config.factions.push(structuredClone(f));
			else for (const k of ["leader", "activities", "look", "description"]) if (f[k] && !have[k]) have[k] = f[k];
		}
		for (const kind of ["pins", "territories"]) {
			const have = new Set(d[kind].filter((p) => p.source).map((p) => `${p.source}:${p.ref}:${p.era}`));
			for (const p of pack[kind] ?? []) {
				if (have.has(`${p.source}:${p.ref}:${p.era}`)) continue;
				d[kind].push({ ...p, id: newId(), audience: "all", revealed: !hidden });
				added++;
			}
		}
	});
	ui.notifications.info(added ? `Added ${added} items from "${sp.label ?? packId}" to ${era}.` : `Everything in "${sp.label ?? packId}" for ${era} is already on the map.`);
	return added;
}

/** GM: remove everything a starter pack added (matched by its source and era), e.g. before re-importing a newer version. */
async function removeStarterPack(era, packId) {
	if (!game.user.isGM) return 0;
	const world = await loadWorld();
	const sp = eraPacks(world?.eras?.[era]).find((p) => p.id === packId);
	if (!sp?.file) return 0;
	const pack = await (await fetch(`${dataFolderUrl()}/${sp.file}`)).json();
	const sources = new Set([...(pack.pins ?? []), ...(pack.territories ?? [])].map((x) => x.source).filter(Boolean));
	let removed = 0;
	await updateData((d) => {
		for (const kind of ["pins", "territories"]) {
			const before = d[kind].length;
			d[kind] = d[kind].filter((x) => !(sources.has(x.source) && x.era === era));
			removed += before - d[kind].length;
		}
	});
	ui.notifications.info(`Removed ${removed} items from "${sp.label ?? packId}" (${era}).`);
	return removed;
}

/**
 * The map data can move to a new coordinate frame (0.10: everything moved onto Atlasforge's game-aligned
 * frame). Shift the world's saved pins, territories, routes and overpass marks once, so they stay put.
 */
async function migrateFrame() {
	if (!game.user.isGM || game.users.activeGM?.id !== game.user.id) return;
	const world = await loadWorld();
	const mig = world.manifest?.frameMigration;
	if (world.error || !mig?.id || !Array.isArray(mig.affine)) return;
	const data = getData();
	if (data.config.frame === mig.id) return;
	const [a, b, c, d, e, f] = mig.affine;
	const P = (p) => (Array.isArray(p) && typeof p[0] === "number" ? [+(a * p[0] + b * p[1] + c).toFixed(7), +(d * p[0] + e * p[1] + f).toFixed(7), ...p.slice(2)] : p);
	const L = (list) => (Array.isArray(list) ? list.map(P) : list);
	const count = data.pins.length + data.territories.length + data.routes.length;
	await updateData((dt) => {
		dt.pins = dt.pins.map((x) => ({ ...x, coords: P(x.coords) }));
		dt.territories = dt.territories.map((x) => ({ ...x, coords: L(x.coords) }));
		dt.routes = dt.routes.map((x) => ({ ...x, coords: L(x.coords), waypoints: L(x.waypoints) }));
		for (const era of Object.keys(dt.config.streetBlocks ?? {})) dt.config.streetBlocks[era] = L(dt.config.streetBlocks[era]);
		dt.config.frame = mig.id;
	});
	if (count) ui.notifications.info(`Night City Atlas: moved ${count} pins, territories and routes onto the new map.`);
}

/**
 * 2045 starter content was rebuilt (0.13): every numbered location from the book's district maps,
 * and gang turf drawn around hangouts and influence markers. Offer to swap the old copies once.
 * Pins, territories and routes the GM made themselves are never touched.
 */
// 2045 pin data versions, oldest first. A world at (or past) a version is never asked about it again.
const PACKS2045 = ["district-maps", "companion-1"];
const packs2045At = (v) => PACKS2045.indexOf(getData().config.packs2045) >= PACKS2045.indexOf(v);

async function refresh2045Packs() {
	if (!game.user.isGM || game.users.activeGM?.id !== game.user.id) return;
	const data = getData();
	if (packs2045At("district-maps") || data.config.packs2045Declined?.includes("district-maps")) return;
	const oldPins = data.pins.filter((p) => p.source === "nc2045" && p.era === "2045");
	const oldTurf = data.territories.filter((t) => ["nc2045-gangs", "nc2045-hangouts"].includes(t.source) && t.era === "2045");
	if (!oldPins.length && !oldTurf.length) { await updateData((d) => { d.config.packs2045 = "district-maps"; }); return; }
	const ok = await foundry.applications.api.DialogV2.confirm({
		window: { title: "Night City Atlas: new 2045 pins and turf" },
		content: `<p>The 2045 map now has every numbered location from Night City 2045's district maps (about 530 pins, each with its page and codes), and gang turf drawn around each gang's hangouts and influence markers.</p>
			<p>Replace the ${oldPins.length} old book pins and ${oldTurf.length} old turf areas with the new ones? Anything you made yourself is kept. Notes you typed on the old book pins will be lost.</p>`
	});
	await updateData((d) => {
		if (ok) {
			d.pins = d.pins.filter((p) => !(p.source === "nc2045" && p.era === "2045"));
			d.territories = d.territories.filter((t) => !(["nc2045-gangs", "nc2045-hangouts"].includes(t.source) && t.era === "2045"));
			d.config.packs2045 = "district-maps";
		} else {
			d.config.packs2045Declined = [...new Set([...(d.config.packs2045Declined ?? []), "district-maps"])];
		}
	});
	if (ok) {
		await importStarterPack("2045", "pins", { hidden: false });
		await importStarterPack("2045", "gangs", { hidden: false });
	}
}

/**
 * 2045 pins got the Cyberpunk RED Companion's data (0.16): every pin sorted into the Companion's categories with an
 * icon, ~230 more locations, gang hangouts noted, and turf for two more gangs. Updated in place, once:
 * the GM's own pins, moved positions, show/hide choices and edited notes are kept.
 */
async function refresh2045Companion({ force = false } = {}) {
	if (!game.user.isGM || game.users.activeGM?.id !== game.user.id) return;
	const data = getData();
	if (!force && (packs2045At("companion-1") || data.config.packs2045Declined?.includes("companion-1"))) return;
	const world = await loadWorld();
	const sp = eraPacks(world?.eras?.["2045"]).find((x) => x.id === "pins");
	if (!sp?.file) return;
	const res = await fetch(`${dataFolderUrl()}/${sp.file}`);
	if (!res.ok) return;
	const pack = await res.json();
	if (pack.version !== "companion-1") return;
	const mine = data.pins.filter((q) => q.source === "nc2045" && q.era === "2045");
	if (!mine.length) { await updateData((d) => { d.config.packs2045 = "companion-1"; }); return; }
	const have = new Set(mine.map((q) => q.ref));
	const added = pack.pins.filter((q) => !have.has(q.ref)).length;
	const ok = await foundry.applications.api.DialogV2.confirm({
		window: { title: "Night City Atlas: Cyberpunk RED Companion locations" },
		content: `<p>The 2045 map data now includes the Cyberpunk RED Companion's locations (used with Level Up Software's permission).</p>
			<p>Update your 2045 pins? This adds <b>${added}</b> locations, sorts every book pin into the Companion's categories with its own icon (bars, ripperdocs, NCART stations…), notes which gangs hang out where, and adds turf for the Red Chrome Legion and the Sinful Adams.</p>
			<p>Your own pins, any pin you moved, your show/hide choices and notes you edited are kept.</p>
			<p><i>You won't be asked again either way.</i></p>`
	});
	if (!ok) {
		await updateData((d) => { d.config.packs2045Declined = [...new Set([...(d.config.packs2045Declined ?? []), "companion-1"])]; });
		return;
	}
	const byRef = new Map(pack.pins.map((q) => [q.ref, q]));
	const revealed = mine.filter((q) => q.revealed !== false).length >= mine.length / 2;
	await updateData((d) => {
		for (const t of pack.pinTypes ?? []) if (!d.config.pinTypes.some((x) => x.id === t.id)) d.config.pinTypes.push(structuredClone(t));
		const seen = new Set();
		d.pins = d.pins.filter((q) => {
			if (!(q.source === "nc2045" && q.era === "2045")) return true;
			const np = byRef.get(q.ref);
			if (!np) return false; // duplicate book entries folded into their Companion location
			seen.add(q.ref);
			Object.assign(q, { type: np.type, icon: np.icon, category: np.category, categories: np.categories, cid: np.cid, hangout: np.hangout, description: np.description, district: q.district || np.district });
			if (!q.note || (np.note ?? "").startsWith(q.note)) q.note = np.note;
			return true;
		});
		for (const np of pack.pins) if (!seen.has(np.ref)) d.pins.push({ ...structuredClone(np), id: newId(), audience: "all", revealed });
		d.config.packs2045 = "companion-1";
	});
	await importStarterPack("2045", "gangs", { hidden: !revealed });
}

/** Turf whose faction id was written as "g-the-…" (Prime-Time Players, Street Queens) points at no faction; point it at the real one. */
async function fixOrphanTurf() {
	if (!game.user.isGM || game.users.activeGM?.id !== game.user.id) return;
	const data = getData();
	const ids = new Set(data.config.factions.map((f) => f.id));
	const bad = data.territories.filter((t) => t.faction && !ids.has(t.faction) && ids.has(t.faction.replace(/^g-the-/, "g-")));
	if (!bad.length) return;
	await updateData((d) => {
		for (const t of d.territories) if (t.faction && !ids.has(t.faction) && ids.has(t.faction.replace(/^g-the-/, "g-"))) t.faction = t.faction.replace(/^g-the-/, "g-");
	});
}

/** A window showing the user's own sourcebook PDF (Foundry's built-in PDF viewer), opened at a page. */
class BookViewer extends foundry.applications.api.ApplicationV2 {
	static DEFAULT_OPTIONS = {
		id: "nc-book-viewer",
		classes: ["nc-book-window"],
		window: { title: "Night City 2045", icon: "fa-solid fa-book-open", resizable: true },
		position: { width: 820, height: 900 }
	};
	static show(book, page, label) {
		const app = (BookViewer._app ??= new BookViewer());
		app.book = book; app.page = page; app.label = label;
		app.render({ force: true, window: { title: `${book.title} · p. ${page - Number(game.settings.get(MODULE_ID, "bookPageOffset") || 0)}${label ? ` · ${label}` : ""}` } });
		app.bringToFront?.();
	}
	async _renderHTML() {
		const file = this.book.src.startsWith("http") ? this.book.src : `${window.location.origin}${foundry.utils.getRoute(this.book.src.replace(/^\//, ""))}`;
		const viewer = foundry.utils.getRoute("scripts/pdfjs/web/viewer.html");
		const el = document.createElement("iframe");
		el.className = "nc-book-frame";
		el.src = `${viewer}?file=${encodeURIComponent(file)}#page=${this.page}`;
		return el;
	}
	_replaceHTML(result, content) { content.replaceChildren(result); }
}

/** Offer each era's starter packs to the GM once per world. */
async function offerStarterPins() {
	if (!game.user.isGM || game.users.activeGM?.id !== game.user.id) return;
	const world = await loadWorld();
	if (world.error) return;
	const offered = { ...(game.settings.get(MODULE_ID, "starterOffered") ?? {}) };
	for (const [era, e] of Object.entries(world.eras)) {
		for (const sp of eraPacks(e)) {
			const key = `${era}:${sp.id}`;
			if (offered[key] || (sp.id === "pins" && offered[era] === true)) continue;
			const what = sp.kind === "territories" ? "territories" : "pins";
			const choice = await foundry.applications.api.DialogV2.wait({
				window: { title: "Night City Atlas: starter content", icon: sp.kind === "territories" ? "fa-solid fa-flag" : "fa-solid fa-map-pin" },
				content: `<p>Your map data includes <b>${foundry.utils.escapeHTML(sp.label ?? sp.id)}</b> for ${era}${sp.count ? ` (${sp.count} ${what})` : ""}. Add them to the map?</p>
					<p class="hint">You can edit, hide or delete any of them later, or add them another time with <code>game.modules.get("night-city-cpr").api.importStarterPack("${era}", "${sp.id}")</code>.</p>`,
				buttons: [
					{ action: "visible", label: "Add, visible to players", icon: "fa-solid fa-eye", default: true },
					{ action: "hidden", label: "Add, hidden from players", icon: "fa-solid fa-eye-slash" },
					{ action: "no", label: "Not now", icon: "fa-solid fa-xmark" }
				],
				rejectClose: false
			});
			offered[key] = true;
			await game.settings.set(MODULE_ID, "starterOffered", offered);
			if (choice === "visible" || choice === "hidden") await importStarterPack(era, sp.id, { hidden: choice === "hidden" });
		}
	}
}

/* ---------------------------------------------------------------- data (pins, territories, routes) */

function getData() {
	const raw = game.settings.get(MODULE_ID, "data");
	const base = emptyData();
	if (!raw || typeof raw !== "object") return base;
	return {
		...base,
		...raw,
		pins: Array.isArray(raw.pins) ? raw.pins : [],
		territories: Array.isArray(raw.territories) ? raw.territories : [],
		routes: Array.isArray(raw.routes) ? raw.routes : [],
		config: { ...base.config, ...(raw.config ?? {}) }
	};
}

/** GM only: change the shared data and save it (everyone's open map updates). */
async function updateData(mutate) {
	if (!game.user.isGM) return ui.notifications.warn("Only the GM can change the Night City Atlas.");
	const data = foundry.utils.deepClone(getData());
	mutate(data);
	await game.settings.set(MODULE_ID, "data", data);
}

function canSee(item) {
	if (game.user.isGM) return true;
	if (!item || item.revealed === false) return false;
	if (item.audience === "gm") return false;
	if (item.audience === "users") return (item.users ?? []).includes(game.user.id);
	return true;
}

const newId = () => foundry.utils.randomID(12);

/** The era this user is looking at: their own last choice, else the world default. */
function currentEra() {
	const mine = game.settings.get(MODULE_ID, "era");
	const fallback = game.settings.get(MODULE_ID, "defaultEra");
	return ERAS.includes(mine) ? mine : ERAS.includes(fallback) ? fallback : "2077";
}

function speeds() {
	return {
		walk: DEFAULT_SPEEDS.walk,
		run: DEFAULT_SPEEDS.run,
		car: Number(game.settings.get(MODULE_ID, "carSpeed")) || DEFAULT_SPEEDS.car,
		major: Number(game.settings.get(MODULE_ID, "majorSpeed")) || DEFAULT_SPEEDS.major,
		av: Number(game.settings.get(MODULE_ID, "avSpeed")) || DEFAULT_SPEEDS.av
	};
}

/* ---------------------------------------------------------------- host: what the map asks Foundry to do */

function makeHost() {
	const list = (kind) => (d) => d[kind];
	const replace = (kind, item) => updateData((d) => {
		const arr = list(kind)(d);
		const i = arr.findIndex((x) => x.id === item.id);
		if (i >= 0) arr[i] = item; else arr.push(item);
	});
	const remove = async (kind, item, label) => {
		const ok = await foundry.applications.api.DialogV2.confirm({
			window: { title: `Delete ${label}` },
			content: `<p>Delete <b>${foundry.utils.escapeHTML(item.name || label)}</b> from the map? This can't be undone.</p>`
		});
		if (ok) await updateData((d) => { d[kind] = d[kind].filter((x) => x.id !== item.id); });
	};

	return {
		isGM: game.user.isGM,
		get units() { return game.settings.get(MODULE_ID, "units"); },
		get speeds() { return speeds(); },
		get era() { return currentEra(); },
		setEra: (era) => game.settings.set(MODULE_ID, "era", era),
		canSee,
		inEra,
		userNames: (ids) => (ids ?? []).map((id) => game.users.get(id)?.name).filter(Boolean).join(", "),
		getLayerPrefs: () => game.settings.get(MODULE_ID, "layers") ?? {},
		setLayerPrefs: (prefs) => game.settings.set(MODULE_ID, "layers", foundry.utils.deepClone(prefs)),
		notify: (msg) => ui.notifications.info(msg),

		async createPin(coords, preset = {}) {
			const types = getData().config.pinTypes;
			const type = types.some((t) => t.id === preset.type) ? preset.type : types[0]?.id ?? "";
			const defaults = { name: preset.name ?? "", type, coords, audience: "all", revealed: true };
			const values = await pinForm(defaults, getData().config, currentEra());
			if (values) await replace("pins", { ...defaults, ...values, id: newId(), coords });
		},
		async editPin(pin) {
			const values = await pinForm(pin, getData().config, currentEra());
			if (values) await replace("pins", { ...pin, ...values, ...(values.type && values.type !== pin.type ? { icon: undefined, category: undefined, categories: undefined } : {}) });
		},
		movePin: (pin, coords) => pin && replace("pins", { ...pin, coords }),
		deletePin: (pin) => remove("pins", pin, "pin"),

		async createTerritory(coords) {
			const defaults = { name: "", faction: getData().config.factions[0]?.id ?? "", clan: "", coords, opacity: 0.22, audience: "all", revealed: true };
			const values = await territoryForm(defaults, getData().config, currentEra());
			if (values) await replace("territories", { ...defaults, ...values, id: newId(), coords });
		},
		async editTerritory(t) {
			const values = await territoryForm(t, getData().config, currentEra());
			if (values) await replace("territories", { ...t, ...values });
		},
		updateTerritoryShape: (t, coords) => replace("territories", { ...t, coords }),
		deleteTerritory: (t) => remove("territories", t, "territory"),

		async createRoute(coords, meta = {}) {
			const defaults = { name: meta.name ?? "", color: "#facc15", width: 4, dashed: false, coords, waypoints: meta.waypoints ?? coords, followStreets: !!meta.followStreets, travel: meta.travel ?? "", street: meta.street ?? null, audience: "all", revealed: true };
			const values = await routeForm(defaults, game.settings.get(MODULE_ID, "units"), currentEra());
			if (values) await replace("routes", { ...defaults, ...values, id: newId(), coords });
		},
		async editRoute(r) {
			const values = await routeForm(r, game.settings.get(MODULE_ID, "units"), currentEra());
			if (values) await replace("routes", { ...r, ...values });
		},
		deleteRoute: (r) => remove("routes", r, "route"),

		showToPlayers: (focus) => game.modules.get(MODULE_ID).api?.showToPlayers(focus),
		toggleRevealed: (kind, item) => replace(kind, { ...item, revealed: item.revealed === false }),
		/** GM: roll 1d10 against a Security or Utility Code and whisper the result to the GMs. */
		async rollCode({ kind, place, era, code, faction, intensity }) {
			const esc = foundry.utils.escapeHTML;
			const gms = game.users.filter((u) => u.isGM).map((u) => u.id);
			const rows = [];
			const rolls = [];
			const checks = kind === "utility" ? ["Power", "Water", "CitiNet"] : ["Security response"];
			for (const what of checks) {
				const r = await new Roll("1d10").evaluate();
				rolls.push(r);
				const hit = r.total < code;
				const result = kind === "utility" ? (hit ? "<b style=\"color:#ef4444\">DOWN</b>" : "working") : (hit ? `<b style="color:#ef4444">RESPONDS</b>: ${esc(faction ?? "")}${intensity ? `, ${esc(intensity)}` : ""}` : "no response");
				rows.push(`<li>${what}: rolled <b>${r.total}</b> vs ${code} → ${result}</li>`);
			}
			if (kind !== "utility" && rolls[0].total < code) {
				const t = await new Roll("1d6").evaluate(); rolls.push(t);
				rows.push(`<li>If you need a time: quick response in about ${t.total} min (1d6)</li>`);
			}
			await ChatMessage.create({ whisper: gms, rolls, speaker: { alias: "Night City Atlas" },
				content: `<div class="nc-chat-roll"><b>${esc(place)}</b> (${esc(era)}): ${kind === "utility" ? `Utility Code ${code}` : `Security Code ${code}`}<ul>${rows.join("")}</ul></div>` });
		},
		/** GM: change a district's threat level for this era (null = back to the book's rating). */
		/** The sourcebook PDF set up for an era, if this user may open it. */
		bookFor(era) {
			if (era !== "2045") return null;
			const src = String(game.settings.get(MODULE_ID, "book2045") || "").trim();
			if (!src || (!game.user.isGM && !game.settings.get(MODULE_ID, "bookPlayers"))) return null;
			return { src, title: "Night City 2045" };
		},
		/** Open the era's sourcebook at a printed page number, in a Foundry window. */
		openBook(page, label = "", era = "2045") {
			const b = this.bookFor(era);
			if (!b) return;
			const n = Math.max(1, Math.round(Number(page) + Number(game.settings.get(MODULE_ID, "bookPageOffset") || 0)));
			BookViewer.show(b, n, label);
		},
		/** GM: crossings where roads only carry straight on (overpasses), per era. */
		setStreetBlocks: (era, list) => updateData((d) => { (d.config.streetBlocks ??= {})[era] = list; }),
		setThreat: (era, district, key) => updateData((d) => {
			const all = d.config.threatOverrides ??= {};
			const o = all[era] ??= {};
			if (key) o[district] = key; else delete o[district];
		}),

		async editConfig() {
			const values = await configForm(getData().config);
			if (values) await updateData((d) => { d.config = values; });
		},

		linkLabel(uuid) {
			const doc = fromUuidSync(uuid, { strict: false });
			return doc?.name ? `Open ${doc.name}` : "Open link";
		},

		async openLink(uuid) {
			const doc = await fromUuid(uuid).catch(() => null);
			if (!doc) return ui.notifications.warn("That linked document no longer exists.");
			if (doc.documentName === "Scene") {
				if (!game.user.isGM && !doc.testUserPermission(game.user, "LIMITED")) return ui.notifications.warn("You don't have access to that scene.");
				return doc.view();
			}
			if (!doc.testUserPermission?.(game.user, "LIMITED")) return ui.notifications.warn("You don't have permission to view that.");
			if (doc.documentName === "JournalEntryPage") return doc.parent.sheet.render(true, { pageId: doc.id });
			return doc.sheet?.render(true);
		}
	};
}

/** Build a map view, or explain in the container why the map data couldn't load. */
async function createView(container) {
	const [ml, world] = await Promise.all([loadMapLibre(), loadWorld()]);
	if (world.error) {
		container.innerHTML = `<div class="nc-nodata">
			<h3><i class="fa-solid fa-triangle-exclamation"></i> Night City map data not found</h3>
			<p>The module looked in <code>${foundry.utils.escapeHTML(world.folder || "night-city-data")}</code> and couldn't load it (${foundry.utils.escapeHTML(world.error)}).</p>
			<p>Copy your <b>night-city-data</b> folder into Foundry's Data folder, then set <b>Map data folder</b> in this module's settings.</p></div>`;
		return null;
	}
	return new AtlasView({ container, maplibregl: ml, host: makeHost(), data: getData(), view: world.view, world, era: currentEra() });
}

/** Every live map: the pop-out window and the one shown inside a Night City Atlas scene. */
const allViews = () => [NightCityAtlasApp.instance?.view, SceneAtlas.view].filter(Boolean);

/* ---------------------------------------------------------------- scene mode */

/**
 * A scene flagged as a Night City Atlas scene shows the live map exactly over the scene's area,
 * just under Foundry's interface layer (works with map-surround frames such as Landing Page Maker's).
 */
class SceneAtlas {
	static view = null;
	static host = null;
	static #frame = null;
	static #lastRect = "";
	static #mounting = null;

	static isAtlasScene(scene) {
		return !!scene?.getFlag?.(MODULE_ID, "sceneMode");
	}

	static async sync({ fit = false } = {}) {
		if (this.isAtlasScene(canvas?.scene) && canvas.ready) await this.mount({ fit });
		else this.unmount();
	}

	static async mount({ fit = false } = {}) {
		if (this.host) { if (fit) this.fitScene(); return; }
		if (this.#mounting) return this.#mounting;
		this.#mounting = (async () => {
			const host = document.createElement("div");
			host.id = "night-city-cpr-scene";
			host.className = "night-city-cpr-scene";
			const board = document.getElementById("board");
			const bz = board ? Number.parseInt(getComputedStyle(board).zIndex, 10) : NaN;
			const iface = document.getElementById("interface");
			if (board?.parentElement) {
				board.after(host);
				host.style.zIndex = String(Number.isFinite(bz) ? bz : 0);
			} else if (iface) {
				iface.before(host);
				host.style.zIndex = "auto";
			} else document.body.appendChild(host);
			this.host = host;
			for (const type of ["wheel", "contextmenu"]) host.addEventListener(type, (ev) => ev.stopPropagation());
			this.#position(true);
			try {
				const view = await createView(host);
				if (this.host !== host) { view?.destroy(); return; }
				this.view = view;
			} catch (err) {
				console.error(`${MODULE_ID} |`, err);
				host.innerHTML = `<p class="night-city-cpr-scene-error">The map couldn't load: ${foundry.utils.escapeHTML(err.message)}</p>`;
			}
			if (fit) this.fitScene();
			const tick = () => { this.#position(); this.#frame = requestAnimationFrame(tick); };
			this.#frame = requestAnimationFrame(tick);
		})();
		try { await this.#mounting; } finally { this.#mounting = null; }
	}

	static unmount() {
		if (this.#frame) cancelAnimationFrame(this.#frame);
		this.#frame = null;
		this.view?.destroy();
		this.view = null;
		this.host?.remove();
		this.host = null;
		this.#lastRect = "";
	}

	/** Screen rectangle of the scene's area (the part inside the padding), following pan and zoom. */
	static sceneRect() {
		const d = canvas?.dimensions;
		const wt = canvas?.stage?.worldTransform;
		const board = (canvas?.app?.view ?? document.getElementById("board"))?.getBoundingClientRect?.();
		if (!d || !wt || !board) return null;
		const x = d.sceneX ?? d.sceneRect?.x ?? 0, y = d.sceneY ?? d.sceneRect?.y ?? 0;
		const w = d.sceneWidth ?? d.sceneRect?.width ?? d.width, h = d.sceneHeight ?? d.sceneRect?.height ?? d.height;
		return {
			left: board.left + wt.a * x + wt.c * y + wt.tx,
			top: board.top + wt.b * x + wt.d * y + wt.ty,
			width: w * wt.a,
			height: h * wt.d
		};
	}

	static #position(force = false) {
		const host = this.host;
		if (!host) return;
		const editing = !!document.querySelector(".slpm-scene-overlay-host--edit");
		host.classList.toggle("night-city-cpr-scene-hidden", editing);
		const r = this.sceneRect();
		if (!r) return;
		const key = [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10).join(",");
		if (!force && key === this.#lastRect) return;
		this.#lastRect = key;
		Object.assign(host.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
	}

	/** Zoom Foundry's canvas so the whole padded canvas (frame included) fits the screen. */
	static fitScene() {
		const d = canvas?.dimensions;
		const board = (canvas?.app?.view ?? document.getElementById("board"))?.getBoundingClientRect?.();
		if (!d || !board?.width) return;
		const scale = Math.min(board.width / d.width, board.height / d.height);
		canvas.pan({ x: d.width / 2, y: d.height / 2, scale });
	}

	static async setSceneMode(scene, on, { notify = false } = {}) {
		scene = typeof scene === "string" ? game.scenes.get(scene) ?? game.scenes.getName?.(scene) : scene;
		if (!game.user.isGM) return;
		if (!scene) return ui.notifications.warn("Night City Atlas couldn't tell which scene that was. Try again from the scene's own right-click menu, or use the macro in the README.");
		if (on) await scene.setFlag(MODULE_ID, "sceneMode", true);
		else await scene.unsetFlag(MODULE_ID, "sceneMode");
		await this.sync({ fit: on });
		if (!notify) return;
		const viewing = scene.id === canvas?.scene?.id;
		if (on) ui.notifications.info(viewing ? `Night City Atlas is now showing in "${scene.name}".` : `Night City Atlas will show in "${scene.name}" when you view that scene.`);
		else ui.notifications.info(`Night City Atlas won't show in "${scene.name}" any more.`);
	}

	/** What the scene map is doing right now, for troubleshooting from the console. */
	static status() {
		const host = this.host;
		const r = host?.getBoundingClientRect();
		const info = {
			viewedScene: canvas?.scene?.name ?? "(none)",
			viewedSceneIsAtlasScene: this.isAtlasScene(canvas?.scene),
			atlasScenes: game.scenes.filter((sc) => this.isAtlasScene(sc)).map((sc) => sc.name),
			canvasReady: !!canvas?.ready,
			mapMounted: !!host,
			mapLoaded: !!this.view?.map?.loaded?.(),
			mapBox: r ? `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)}` : ""
		};
		console.table(info);
		return info;
	}
}

Hooks.on("canvasReady", () => SceneAtlas.sync({ fit: true }));
Hooks.on("canvasTearDown", () => SceneAtlas.unmount());
Hooks.on("updateScene", (scene, change) => {
	if (scene.id === canvas?.scene?.id && foundry.utils.hasProperty(change, `flags.${MODULE_ID}`)) SceneAtlas.sync({ fit: true });
	if (scene.id === canvas?.scene?.id && foundry.utils.hasProperty(change, `flags.-=${MODULE_ID}`)) SceneAtlas.sync();
});

/** Right-click a scene in the Scenes sidebar: "Show Night City Atlas in this scene". */
function sceneContextOptions(_app, options) {
	const sceneOf = (li) => {
		const el = li?.jquery ? li[0] : li;
		const holder = el?.closest?.("[data-entry-id], [data-document-id], [data-scene-id]") ?? el;
		const id = holder?.dataset?.entryId ?? holder?.dataset?.documentId ?? holder?.dataset?.sceneId;
		return game.scenes.get(id) ?? (holder?.dataset?.uuid ? fromUuidSync(holder.dataset.uuid) : null);
	};
	options.push({
		name: "Show Night City Atlas in this scene",
		icon: '<i class="fa-solid fa-city"></i>',
		condition: (li) => game.user.isGM && !SceneAtlas.isAtlasScene(sceneOf(li)),
		callback: (li) => SceneAtlas.setSceneMode(sceneOf(li), true, { notify: true })
	});
	options.push({
		name: "Stop showing Night City Atlas in this scene",
		icon: '<i class="fa-solid fa-map"></i>',
		condition: (li) => game.user.isGM && SceneAtlas.isAtlasScene(sceneOf(li)),
		callback: (li) => SceneAtlas.setSceneMode(sceneOf(li), false, { notify: true })
	});
}
Hooks.on("getSceneContextOptions", sceneContextOptions);
Hooks.on("getSceneDirectoryEntryContext", sceneContextOptions);

/* ---------------------------------------------------------------- window */

class NightCityAtlasApp extends ApplicationV2 {
	static instance = null;

	static DEFAULT_OPTIONS = {
		id: "night-city-cpr",
		classes: ["night-city-cpr"],
		window: { title: "Night City Atlas", icon: "fa-solid fa-city", resizable: true },
		position: { width: 1100, height: 760 }
	};

	async _renderHTML() {
		const div = document.createElement("div");
		div.className = "nc-host";
		div.style.cssText = "width:100%;height:100%;";
		return div;
	}

	_replaceHTML(result, content) {
		if (!content.querySelector(".nc-host")) content.replaceChildren(result);
	}

	async _onFirstRender(context, options) {
		await super._onFirstRender(context, options);
		const container = this.element.querySelector(".nc-host");
		try {
			this.view = await createView(container);
			if (this.view && this._pendingFocus) {
				const focus = this._pendingFocus;
				this._pendingFocus = null;
				this.view.map.once("load", () => this.view.focus(focus));
			}
		} catch (err) {
			console.error(`${MODULE_ID} |`, err);
			container.innerHTML = `<p style="padding:1em">The map couldn't load: ${foundry.utils.escapeHTML(err.message)}</p>`;
		}
	}

	async _onClose(options) {
		this.view?.destroy();
		this.view = null;
		NightCityAtlasApp.instance = null;
		return super._onClose(options);
	}

	refresh() {
		this.view?.setData(getData());
	}

	focus(target) {
		if (target?.era) this.view?.setEra(target.era);
		if (this.view?.map?.loaded()) this.view.focus(target);
		else this._pendingFocus = target;
	}

	/** Open the atlas (or bring it to the front), optionally centred on a pin/territory/route. */
	static async open(focus = null) {
		if (focus?.era && ERAS.includes(focus.era)) await game.settings.set(MODULE_ID, "era", focus.era);
		let app = NightCityAtlasApp.instance;
		if (!app) {
			app = NightCityAtlasApp.instance = new NightCityAtlasApp();
			if (focus) app._pendingFocus = focus;
			await app.render({ force: true });
		} else {
			app.bringToFront?.();
			if (app.minimized) await app.maximize();
			if (focus) app.focus(focus);
		}
		return app;
	}
}

/* ---------------------------------------------------------------- settings, controls, API */

Hooks.once("init", () => {
	game.settings.register(MODULE_ID, "data", {
		scope: "world", config: false, type: Object, default: emptyData(),
		onChange: () => { NightCityAtlasApp.instance?.refresh(); SceneAtlas.view?.setData(getData()); }
	});
	game.settings.register(MODULE_ID, "layers", { scope: "client", config: false, type: Object, default: {} });
	game.settings.register(MODULE_ID, "starterOffered", { scope: "world", config: false, type: Object, default: {} });
	game.settings.register(MODULE_ID, "era", {
		scope: "client", config: false, type: String, default: "",
		onChange: (v) => allViews().forEach((view) => view.setEra(v))
	});
	game.settings.register(MODULE_ID, "dataFolder", {
		name: "Map data folder",
		hint: "The folder (inside Foundry's Data folder) holding your private Night City map data: manifest.json, base maps, districts and buildings. Close and reopen the map after changing it.",
		scope: "world", config: true, type: String, default: "night-city-data", filePicker: "folder",
		onChange: () => { loadWorld({ reload: true }); }
	});
	game.settings.register(MODULE_ID, "defaultEra", {
		name: "Default era", hint: "Which Night City the map shows first. Everyone can switch eras on their own map with the era button.",
		scope: "world", config: true, type: String, default: "2077",
		choices: { "2077": "2077", "2045": "2045 (Cyberpunk RED)" }
	});
	game.settings.register(MODULE_ID, "units", {
		name: "Distance units", scope: "world", config: true, type: String, default: "metric",
		choices: { metric: "Kilometres / metres", imperial: "Miles / feet" }
	});
	game.settings.register(MODULE_ID, "book2045", {
		name: "Night City 2045 PDF (your own copy)",
		hint: "Upload your Night City 2045 PDF to Foundry's Data folder and pick it here. Pins and districts then get buttons that open the book at their page.",
		scope: "world", config: true, type: String, default: "", filePicker: "any"
	});
	game.settings.register(MODULE_ID, "bookPageOffset", {
		name: "PDF page offset",
		hint: "How many pages the PDF is ahead of the printed page numbers (Night City 2045's PDF: 1, because of the cover). Change it if the book opens a page or two off.",
		scope: "world", config: true, type: Number, default: 1
	});
	game.settings.register(MODULE_ID, "bookPlayers", {
		name: "Players can open the book",
		hint: "Off: only GMs see the book buttons.",
		scope: "world", config: true, type: Boolean, default: false
	});
	game.settings.register(MODULE_ID, "carSpeed", {
		name: "Car speed in the city (km/h)",
		hint: "Used for the ruler's driving time. Walking (4 km/h) and running (11 km/h) follow Cyberpunk RED's narrative movement. City traffic is far below a groundcar's top speed.",
		scope: "world", config: true, type: Number, default: 40
	});
	game.settings.register(MODULE_ID, "majorSpeed", {
		name: "Car speed on major roads (km/h)",
		hint: "Street routes drive faster on highways and the big boulevards (the yellow roads on the 2045 map). Used for routed driving times only.",
		scope: "world", config: true, type: Number, default: 70
	});
	game.settings.register(MODULE_ID, "avSpeed", {
		name: "AV speed (km/h)", hint: "Used for the ruler's AV flight time. Default is about 200 MPH.",
		scope: "world", config: true, type: Number, default: 320
	});
	game.settings.register(MODULE_ID, "sceneButton", {
		name: "Scene controls button", hint: "Show a Night City Atlas button in the token controls on the left.",
		scope: "world", config: true, type: Boolean, default: true, requiresReload: true
	});
});

Hooks.on("getSceneControlButtons", (controls) => {
	if (!game.settings.get(MODULE_ID, "sceneButton")) return;
	const tokens = controls.tokens ?? controls.token;
	if (!tokens?.tools) return;
	tokens.tools[MODULE_ID] = {
		name: MODULE_ID,
		title: "Night City Atlas",
		icon: "fa-solid fa-city",
		button: true,
		order: Object.keys(tokens.tools).length + 1,
		onChange: () => NightCityAtlasApp.open()
	};
});

Hooks.once("ready", () => {
	const api = {
		/** Run the 2045 Companion pin update on demand: game.modules.get("night-city-cpr").api.update2045Pins() */
		update2045Pins: () => refresh2045Companion({ force: true }),
		/** Open the map. Optionally focus: { pin: id } / { territory: id } / { route: id }, plus { era: "2045" | "2077" } */
		open: (focus) => NightCityAtlasApp.open(focus),
		close: () => NightCityAtlasApp.instance?.close(),
		/** Switch this user's era. */
		setEra: (era) => ERAS.includes(String(era)) && game.settings.set(MODULE_ID, "era", String(era)),
		/** GM: show (true) or stop showing (false) the map inside a scene. */
		setSceneMode: (scene, on = true) => SceneAtlas.setSceneMode(scene, on),
		fitScene: () => SceneAtlas.fitScene(),
		sceneStatus: () => SceneAtlas.status(),
		/** Reload the map data folder (after replacing files) and reopen open maps. */
		async reloadData() {
			await loadWorld({ reload: true });
			const open = !!NightCityAtlasApp.instance;
			await NightCityAtlasApp.instance?.close();
			await SceneAtlas.sync();
			if (open) await NightCityAtlasApp.open();
		},
		/** GM: open the map for every connected player in the GM's era, optionally centred on something they can see. */
		showToPlayers(focus = null) {
			if (!game.user.isGM) return;
			const f = { ...(focus ?? {}), era: currentEra() };
			game.socket.emit(SOCKET, { action: "open", focus: f });
			return NightCityAtlasApp.open(f);
		},
		/** GM: add an era's starter pins (e.g. Kama's map markers for 2077). { hidden: true } adds them hidden from players. */
		importStarterPins: (era = "2077", opts = {}) => importStarterPack(String(era), "pins", opts),
		/** GM: add a starter pack by id, e.g. importStarterPack("2045", "gangs") for the gang territories. */
		importStarterPack: (era, id = "pins", opts = {}) => importStarterPack(String(era), String(id), opts),
		/** GM: remove what a starter pack added, e.g. removeStarterPack("2045", "gangs"). */
		removeStarterPack: (era, id) => removeStarterPack(String(era), String(id)),
		getData,
		findPin: (name) => getData().pins.find((p) => p.name?.toLowerCase() === String(name).toLowerCase())
	};
	game.modules.get(MODULE_ID).api = api;

	migrateFrame().then(() => refresh2045Packs()).then(() => refresh2045Companion()).then(() => fixOrphanTurf()).then(() => offerStarterPins());

	game.socket.on(SOCKET, (msg) => {
		if (msg?.action !== "open") return;
		const f = msg.focus ?? {};
		const data = getData();
		const item = f.pin ? data.pins.find((p) => p.id === f.pin) : f.territory ? data.territories.find((t) => t.id === f.territory) : f.route ? data.routes.find((r) => r.id === f.route) : null;
		NightCityAtlasApp.open(item && canSee(item) ? f : { era: f.era });
	});
});
