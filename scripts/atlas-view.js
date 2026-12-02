/**
 * AtlasView: the interactive Night City map. Knows nothing about Foundry: it draws whatever data it
 * is given and asks its `host` to do anything that changes data, opens documents or checks
 * permissions. Map content (per-era base image, districts, buildings) comes in `world`.
 */
import { bbox, centroid, closeRing, formatDistance, formatDuration, lineLength, pointInGeometry, travelTimes } from "./geo.js";
import { StreetRouter, streetTimes } from "./router.js";
import { City3DLayer } from "./city3d.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nl2br = (s) => esc(s).replace(/\n/g, "<br>");
const EMPTY_FC = { type: "FeatureCollection", features: [] };
/** Free glyph server for map text (territory and district names, ruler labels). */
const GLYPHS = "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf";
const FONT = ["Noto Sans Regular"];
const FONT_BOLD = ["Noto Sans Bold"];

const metresBetween = (a, b) => (a && b ? lineLength([a, b]) : 0);
const SAME = (a, b) => Math.abs(a[0] - b[0]) < 1e-7 && Math.abs(a[1] - b[1]) < 1e-7;

export class AtlasView {
	/**
	 * @param {object} opts
	 * @param {HTMLElement} opts.container
	 * @param {object} opts.maplibregl   the MapLibre GL namespace
	 * @param {object} opts.host         see README "AtlasView host" for the contract
	 * @param {object} opts.data         { pins, territories, routes, config }
	 * @param {object} opts.view         { center, zoom, pitch, bearing, bounds }
	 * @param {object} opts.world        { eras: { "2045": {imageUrl, corners, districts, buildings, ...}, "2077": {...} } }
	 * @param {string} opts.era          era to show first
	 */
	constructor({ container, maplibregl, host, data, view, world, era }) {
		this.ml = maplibregl;
		this.host = host;
		this.data = data;
		this.viewDefaults = view;
		this.world = world;
		this.eraKeys = Object.keys(world?.eras ?? {}).sort();
		this.era = this.eraKeys.includes(era) ? era : this.eraKeys.at(-1);
		this.mode = "none";
		this.draft = [];
		this.markers = new Map();
		this.prefs = Object.assign({ buildings: true, districts: true, districtLabels: true, threat: true, shade: "threat", overlays: {}, pinTypes: {}, factions: {}, clans: {}, territories: true, routes: true, labels: true, travel: "car" }, host.getLayerPrefs?.() ?? {});
		this._onKey = this._onKey.bind(this);
		this._build(container);
	}

	/* ------------------------------------------------------------------ setup */

	_build(container) {
		container.innerHTML = "";
		const root = document.createElement("div");
		root.className = "nc-root";
		root.innerHTML = `
			<div class="nc-map"></div>
			<div class="nc-toolbar">
				<button type="button" data-nc="era" class="nc-era-btn" title="Switch era (2045 / 2077)"><span class="nc-era-label"></span></button>
				<button type="button" data-nc="layers" title="Layers"><i class="fa-solid fa-layer-group"></i></button>
				<button type="button" data-nc="measure" title="Measure distance"><i class="fa-solid fa-ruler"></i></button>
				<button type="button" data-nc="home" title="Back to the city"><i class="fa-solid fa-house"></i></button>
				<button type="button" data-nc="tilt" class="nc-3d-btn" title="3D view (tilt the map; right-drag or Ctrl-drag to turn it)" hidden><i class="fa-solid fa-cube"></i></button>
				${this.host.isGM ? `
				<span class="nc-sep"></span>
				<button type="button" data-nc="pin" title="Add a pin"><i class="fa-solid fa-map-pin"></i></button>
				<button type="button" data-nc="territory" title="Draw a territory"><i class="fa-solid fa-draw-polygon"></i></button>
				<button type="button" data-nc="route" title="Draw a route"><i class="fa-solid fa-route"></i></button>
				<button type="button" data-nc="settings" title="Pin types, factions and clans"><i class="fa-solid fa-gear"></i></button>` : ""}
			</div>
			${this.host.search !== false ? `
			<div class="nc-search">
				<i class="fa-solid fa-magnifying-glass"></i>
				<input type="search" placeholder="Search pins, districts and turf" autocomplete="off" spellcheck="false">
				<div class="nc-search-results" hidden></div>
			</div>` : ""}
			<div class="nc-panel" hidden></div>
			<div class="nc-hint" hidden></div>
			<div class="nc-menu" hidden></div>`;
		container.appendChild(root);
		this.root = root;
		this.panel = root.querySelector(".nc-panel");
		this.hint = root.querySelector(".nc-hint");
		this.menu = root.querySelector(".nc-menu");
		root.querySelector(".nc-toolbar").addEventListener("click", (ev) => {
			const btn = ev.target.closest("[data-nc]");
			if (btn) this._toolbar(btn.dataset.nc);
		});
		root.addEventListener("contextmenu", (ev) => { if (!ev.target.closest("input")) ev.preventDefault(); });
		this._setupSearch();

		const v = this.viewDefaults;
		const [[w, s], [e, n]] = this._worldBounds();
		this.minZoom = Math.max(0, (v.zoom ?? 14) - 2.5);
		this.map = new this.ml.Map({
			container: root.querySelector(".nc-map"),
			style: { version: 8, glyphs: GLYPHS, sources: {}, layers: [{ id: "nc-bg", type: "background", paint: { "background-color": "#05060a" } }] },
			center: v.center,
			zoom: v.zoom,
			pitch: 0,
			bearing: this._eraBearing(),
			// No snap-to-north: 2045 sits ~5° off north to show its atlas square, and the snap pulled it back after every drag.
			bearingSnap: 0,
			minZoom: this.minZoom,
			maxPitch: 0,
			dragRotate: false,
			pitchWithRotate: false,
			// Keep the centre of the view inside the city instead of the whole viewport: panning never locks up,
			// whatever the zoom, tilt or window shape.
			transformConstrain: (ll, zoom) => ({
				center: new this.ml.LngLat(Math.min(e, Math.max(w, ll.lng)), Math.min(n, Math.max(s, ll.lat))),
				zoom: Math.min(22, Math.max(this.minZoom, zoom))
			}),
			// smooth edges on the 3D city (MapLibre leaves antialiasing off by default)
			canvasContextAttributes: { antialias: true },
			attributionControl: { compact: true },
			fadeDuration: 150
		});
		this.map.addControl(new this.ml.NavigationControl({ showCompass: true, visualizePitch: true }), "top-right");
		// The compass straightens the map (the era's image square on screen) instead of turning it to north
		root.querySelector(".maplibregl-ctrl-compass")?.addEventListener("click", (ev) => {
			ev.stopImmediatePropagation(); ev.preventDefault();
			this.map.easeTo({ bearing: this._eraBearing(), pitch: 0, duration: 600 });
		}, true);
		this.map.on("moveend", () => { if (this._pinList?.length) this._renderPins(); });
		this.map.on("zoomend", () => {
			if (this._focus && this.map.getZoom() < (this.viewDefaults.zoom ?? 14) - 0.4) this._focus = null;
			this._applyRegions();
		});
		this.map.on("pitchend", () => this.root.querySelector(".nc-3d-btn")?.classList.toggle("active", this.map.getPitch() > 5));
		this.map.touchZoomRotate.disableRotation();
		this.map.addControl(new this.ml.ScaleControl({ unit: this.host.units === "metric" ? "metric" : "imperial" }), "bottom-left");
		this.map.on("style.load", () => this._installLayers());
		this.map.on("click", (ev) => this._onMapClick(ev));
		this.map.on("dblclick", (ev) => this._onMapDblClick(ev));
		this.map.on("mousemove", (ev) => this._onMouseMove(ev));
		this.map.on("contextmenu", (ev) => this._onContextMenu(ev));
		this.map.on("zoom", () => {
			const z = this.map.getZoom();
			this.root.classList.toggle("nc-zoomed", z >= (v.zoom ?? 14) + 1);
			// zoomed out: pins shrink to dots so the map stays readable
			this.root.classList.toggle("nc-far", z < (v.zoom ?? 14) + 0.35);
		});
		this.root.classList.toggle("nc-far", (v.zoom ?? 14) < (v.zoom ?? 14) + 0.35);
		this.root.classList.toggle("nc-zoomed", false);
		this._updateEraButton();
		this._resizeObserver = new ResizeObserver(() => this.map.resize());
		this._resizeObserver.observe(root);
	}

	destroy() {
		document.removeEventListener("keydown", this._onKey, true);
		if (this._onOutsideSearch) document.removeEventListener("pointerdown", this._onOutsideSearch, true);
		this._resizeObserver?.disconnect();
		for (const m of this.markers.values()) m.remove();
		this.markers.clear();
		this.popup?.remove();
		this.map?.remove();
	}

	/** Our own sources and layers. Runs again whenever the base style changes. */
	_installLayers() {
		const map = this.map;
		this.font = FONT;
		this.fontBold = FONT_BOLD;
		const firstSymbol = undefined;

		// Softer, camera-relative light: walls facing away from it stay readable instead of fading into the ground
		map.setLight({ anchor: "viewport", color: "#ffffff", intensity: 0.3, position: [1.2, 210, 40] });

		this._installEras();

		const add = (id, data = EMPTY_FC) => { if (!map.getSource(id)) map.addSource(id, { type: "geojson", data }); };
		add("nc-territories"); add("nc-territory-labels"); add("nc-routes"); add("nc-draft"); add("nc-draft-points"); add("nc-blocks");

		const before = this._firstBuildingLayer();
		const layer = (def, beforeId) => { if (!map.getLayer(def.id)) map.addLayer(def, beforeId); };
		layer({ id: "nc-territory-fill", type: "fill", source: "nc-territories", layout: { "fill-sort-key": ["get", "sort"] },
			paint: { "fill-color": ["get", "color"], "fill-opacity": ["get", "opacity"] } }, before);
		layer({ id: "nc-territory-line", type: "line", source: "nc-territories",
			paint: { "line-color": ["get", "color"], "line-width": ["case", ["get", "clan"], 1.5, 2.5], "line-opacity": 0.95,
				"line-dasharray": ["case", ["get", "secret"], ["literal", [2, 2]], ["literal", [1, 0]]] } });
		layer({ id: "nc-route-casing", type: "line", source: "nc-routes", layout: { "line-join": "round", "line-cap": "round" },
			paint: { "line-color": "#000000", "line-width": ["+", ["get", "width"], 3], "line-opacity": 0.55 } });
		layer({ id: "nc-route-line", type: "line", source: "nc-routes", layout: { "line-join": "round", "line-cap": "round" },
			paint: { "line-color": ["get", "color"], "line-width": ["get", "width"],
				"line-dasharray": ["case", ["get", "dashed"], ["literal", [2, 1.5]], ["literal", [1, 0]]] } });
		layer({ id: "nc-block", type: "circle", source: "nc-blocks", minzoom: 13,
			paint: { "circle-radius": 7, "circle-color": "rgba(0,0,0,0.35)", "circle-stroke-color": "#e5e7eb", "circle-stroke-width": 2 } });
		layer({ id: "nc-block-x", type: "symbol", source: "nc-blocks", minzoom: 13,
			layout: { "text-field": "×", "text-font": this.font, "text-size": 14, "text-allow-overlap": true, "text-ignore-placement": true },
			paint: { "text-color": "#e5e7eb" } });
		layer({ id: "nc-territory-label", type: "symbol", source: "nc-territory-labels", minzoom: 11.5,
			layout: { "text-field": ["get", "label"], "text-font": this.font, "text-size": ["case", ["get", "clan"], 11, 13],
				"text-transform": "uppercase", "text-letter-spacing": 0.12, "text-allow-overlap": false },
			paint: { "text-color": ["get", "color"], "text-halo-color": "#0b0b0d", "text-halo-width": 1.6 } });
		layer({ id: "nc-draft-fill", type: "fill", source: "nc-draft", filter: ["==", ["geometry-type"], "Polygon"],
			paint: { "fill-color": "#f43f5e", "fill-opacity": 0.18 } });
		layer({ id: "nc-draft-line", type: "line", source: "nc-draft",
			paint: { "line-color": "#f43f5e", "line-width": 2.5, "line-dasharray": [2, 1] } });
		layer({ id: "nc-draft-point", type: "circle", source: "nc-draft-points",
			paint: { "circle-radius": 5, "circle-color": "#0b0b0d", "circle-stroke-color": "#f43f5e", "circle-stroke-width": 2 } });
		layer({ id: "nc-draft-label", type: "symbol", source: "nc-draft-points", filter: ["has", "label"],
			layout: { "text-field": ["get", "label"], "text-font": this.font, "text-size": 12, "text-offset": [0, -1.4], "text-allow-overlap": true },
			paint: { "text-color": "#ffffff", "text-halo-color": "#0b0b0d", "text-halo-width": 2 } });

		for (const id of ["nc-territory-fill", "nc-route-line"]) {
			map.on("mouseenter", id, () => { if (this.mode === "none") map.getCanvas().style.cursor = "pointer"; });
			map.on("mouseleave", id, () => { if (this.mode === "none") map.getCanvas().style.cursor = ""; });
		}
		// Buildings above territory fills and district outlines, below routes and labels
		this._applyEra();
		this.render();
	}

	/* ------------------------------------------------------------------ eras: base map, districts, buildings */

	/** Box covering every era's base map, with a little margin. */
	_worldBounds() {
		const pts = this.eraKeys.flatMap((k) => this.world.eras[k].corners ?? []);
		if (!pts.length) return this.viewDefaults.bounds;
		const [[w, s], [e, n]] = bbox(pts);
		const mx = (e - w) * 0.02, my = (n - s) * 0.02;
		return [[w - mx, s - my], [e + mx, n + my]];
	}

	_firstBuildingLayer() {
		return this.eraKeys.map((k) => `nc-bld-${k}`).find((id) => this.map.getLayer(id));
	}

	/** Height expression: buildings lie flat when zoomed out and rise as you zoom in. */
	_heightExpr(prop) {
		const z = this.viewDefaults.zoom ?? 14;
		const full = ["coalesce", ["get", prop], 0];
		return ["interpolate", ["linear"], ["zoom"], z - 0.4, 0, z + 1.8, full];
	}

	_installEras() {
		const map = this.map;
		const add = (id, def) => { if (!map.getSource(id)) map.addSource(id, def); };
		const layer = (def, before) => { if (!map.getLayer(def.id)) map.addLayer(def, before); };
		for (const k of this.eraKeys) {
			const e = this.world.eras[k];
			if (e.imageUrl && e.corners) {
				add(`nc-base-${k}`, { type: "image", url: e.imageUrl, coordinates: e.corners });
				layer({ id: `nc-base-${k}`, type: "raster", source: `nc-base-${k}`, paint: { "raster-fade-duration": 0, "raster-brightness-max": 0.85 } });
			}
			// The clean map: tiles drawn from the map data, crisp at every zoom
			if (e.cleanTilesUrl) {
				const lng = (e.corners ?? []).map((c) => c[0]), lat = (e.corners ?? []).map((c) => c[1]);
				add(`nc-clean-${k}`, { type: "raster", tiles: [e.cleanTilesUrl], tileSize: e.clean.tileSize ?? 512, minzoom: e.clean.minzoom ?? 11, maxzoom: e.clean.maxzoom ?? 16,
					...(lng.length ? { bounds: [Math.min(...lng), Math.min(...lat), Math.max(...lng), Math.max(...lat)] } : {}) });
				layer({ id: `nc-clean-${k}`, type: "raster", source: `nc-clean-${k}`, paint: { "raster-fade-duration": 0, "raster-resampling": "linear" } });
			}
		}
		// Overlays (e.g. NCART) sit right on top of the base map
		for (const k of this.eraKeys) {
			for (const o of this.world.eras[k].overlays ?? []) {
				if (!o.imageUrl || !o.corners) continue;
				const id = `nc-ov-${k}-${o.id}`;
				add(id, { type: "image", url: o.imageUrl, coordinates: o.corners });
				layer({ id, type: "raster", source: id, paint: { "raster-fade-duration": 0 } });
			}
		}
		for (const k of this.eraKeys) {
			const e = this.world.eras[k];
			add(`nc-dist-${k}`, { type: "geojson", data: e.districts ?? EMPTY_FC });
			add(`nc-distlab-${k}`, { type: "geojson", data: { type: "FeatureCollection", features: (e.districts?.features ?? [])
				.filter((f) => f.properties?.labelPoint).map((f) => ({ type: "Feature", properties: { name: f.properties.name, label: f.properties.label ?? f.properties.name, fit: f.properties.fit ?? null, region: f.properties.region ?? "", color: f.properties.color || "#ffffff" },
					geometry: { type: "Point", coordinates: f.properties.labelPoint } })) } });
			const color = ["coalesce", ["get", "color"], "#ffffff"];
			if (e.threat?.levels || e.codes) layer({ id: `nc-threat-${k}`, type: "fill", source: `nc-dist-${k}`, paint: { "fill-color": "#000000", "fill-opacity": 0.32 } });
			if (e.codes) add(`nc-code-${k}`, { type: "geojson", data: { type: "FeatureCollection", features: (e.districts?.features ?? [])
				.filter((f) => f.properties?.labelPoint && f.properties.security).map((f) => ({ type: "Feature",
					properties: { s: `SEC ${f.properties.security.code}`, u: `UTIL ${f.properties.utility}`, region: f.properties.region ?? "" }, geometry: { type: "Point", coordinates: f.properties.labelPoint } })) } });
			layer({ id: `nc-dist-fill-${k}`, type: "fill", source: `nc-dist-${k}`, paint: { "fill-color": color, "fill-opacity": 0.035 } });
			layer({ id: `nc-dist-glow-${k}`, type: "line", source: `nc-dist-${k}`, paint: { "line-color": color, "line-width": 5, "line-blur": 5, "line-opacity": 0.22 } });
			layer({ id: `nc-dist-line-${k}`, type: "line", source: `nc-dist-${k}`, paint: { "line-color": color, "line-width": 2, "line-opacity": 0.85 } });
			// Overview map (2045): the core rulebook's flat, colour-coded districts; click one to open it up
			if (e.regionsData?.features?.length) {
				const R = e.regionsData;
				add(`nc-regback-${k}`, { type: "geojson", data: { type: "FeatureCollection", features: R.backdrop ?? [] } });
				add(`nc-reg-${k}`, { type: "geojson", data: { type: "FeatureCollection", features: R.features } });
				add(`nc-regroad-${k}`, { type: "geojson", data: { type: "FeatureCollection", features: R.roads ?? [] } });
				add(`nc-reglab-${k}`, { type: "geojson", data: { type: "FeatureCollection", features: R.features.flatMap((f) => {
					const p = f.properties ?? {};
					const pieces = Array.isArray(p.labels) && p.labels.length ? p.labels : p.labelPoint ? [[p.labelPoint, p.label ?? p.name, p.fit]] : [];
					return pieces.map(([pt, label, fit]) => ({ type: "Feature", properties: { name: p.name, label, fit, ink: p.textColor || "#111111" }, geometry: { type: "Point", coordinates: pt } }));
				}) } });
				layer({ id: `nc-regback-${k}`, type: "fill", source: `nc-regback-${k}`, paint: { "fill-color": ["get", "color"], "fill-opacity": 0.95 } });
				layer({ id: `nc-reg-fill-${k}`, type: "fill", source: `nc-reg-${k}`, paint: { "fill-color": color, "fill-opacity": 0.95 } });
				layer({ id: `nc-regroad-case-${k}`, type: "line", source: `nc-regroad-${k}`, layout: { "line-join": "round", "line-cap": "round" },
					paint: { "line-color": "#6b4f1d", "line-width": ["interpolate", ["linear"], ["zoom"], 12, 3, 15, 7], "line-opacity": 0.6 } });
				layer({ id: `nc-regroad-${k}`, type: "line", source: `nc-regroad-${k}`, layout: { "line-join": "round", "line-cap": "round" },
					paint: { "line-color": "#f3d38a", "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.8, 15, 5] } });
				layer({ id: `nc-reg-line-${k}`, type: "line", source: `nc-reg-${k}`, layout: { "line-join": "round" },
					paint: { "line-color": "#141414", "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.6, 15, 3.5], "line-opacity": 0.95 } });
			}
			// Subdistricts: thin outlines and small names once zoomed in
			if (e.subdistrictsData?.features?.length) {
				add(`nc-sub-${k}`, { type: "geojson", data: e.subdistrictsData });
				add(`nc-sublab-${k}`, { type: "geojson", data: { type: "FeatureCollection", features: e.subdistrictsData.features.filter((f) => f.properties?.labelPoint)
					.map((f) => ({ type: "Feature", properties: { name: f.properties.name, color: f.properties.color || "#ffffff" }, geometry: { type: "Point", coordinates: f.properties.labelPoint } })) } });
				const z = this.viewDefaults.zoom ?? 14;
				layer({ id: `nc-sub-line-${k}`, type: "line", source: `nc-sub-${k}`, minzoom: z + 0.6, paint: { "line-color": color, "line-width": 1, "line-opacity": 0.55, "line-dasharray": [2, 2] } });
				layer({ id: `nc-sublab-${k}`, type: "symbol", source: `nc-sublab-${k}`, minzoom: z + 1,
					layout: { "text-field": ["upcase", ["get", "name"]], "text-font": this.font, "text-size": 11, "text-letter-spacing": 0.15, "text-allow-overlap": false },
					paint: { "text-color": ["coalesce", ["get", "color"], "#ffffff"], "text-opacity": 0.8, "text-halo-color": "#02060b", "text-halo-width": 1.5 } });
			}
		}
	}

	/** Vector transit (e.g. 2045 NCART): coloured lines, station dots, station names from mid zoom. */
	_installTransit() {
		const map = this.map;
		const z = this.viewDefaults.zoom ?? 14;
		for (const k of this.eraKeys) {
			const t = this.world.eras[k].transitData;
			if (!t || map.getSource(`nc-tr-${k}`)) continue;
			map.addSource(`nc-tr-${k}`, { type: "geojson", data: t });
			const line = ["==", ["get", "kind"], "line"], st = ["==", ["get", "kind"], "station"];
			map.addLayer({ id: `nc-tr-casing-${k}`, type: "line", source: `nc-tr-${k}`, filter: line, layout: { "line-join": "round", "line-cap": "round" },
				paint: { "line-color": "#05060a", "line-width": ["interpolate", ["linear"], ["zoom"], z - 2, 4, z + 3, 9], "line-opacity": 0.75, "line-offset": ["interpolate", ["linear"], ["zoom"], z - 2, ["*", ["coalesce", ["get", "off"], 0], 2.2], z + 3, ["*", ["coalesce", ["get", "off"], 0], 5.5]] } });
			map.addLayer({ id: `nc-tr-line-${k}`, type: "line", source: `nc-tr-${k}`, filter: line, layout: { "line-join": "round", "line-cap": "round", "line-sort-key": ["coalesce", ["get", "sort"], 1] },
				// lines sharing a track sit side by side ("off" = place in the bundle)
				paint: { "line-color": ["get", "color"], "line-width": ["interpolate", ["linear"], ["zoom"], z - 2, 2, z + 3, 5.5], "line-offset": ["interpolate", ["linear"], ["zoom"], z - 2, ["*", ["coalesce", ["get", "off"], 0], 2.2], z + 3, ["*", ["coalesce", ["get", "off"], 0], 5.5]] } });
			map.addLayer({ id: `nc-tr-st-${k}`, type: "circle", source: `nc-tr-${k}`, filter: st,
				paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], z - 2, 3, z + 3, 7], "circle-color": ["case", ["get", "cargo"], "#71717a", "#ffffff"],
					"circle-stroke-color": ["get", "color"], "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], z - 2, 1.5, z + 3, 3] } });
			map.addLayer({ id: `nc-tr-lab-${k}`, type: "symbol", source: `nc-tr-${k}`, filter: st, minzoom: z + 0.6,
				layout: { "text-field": ["coalesce", ["get", "label"], ["get", "name"]], "text-font": this.font, "text-size": 11, "text-variable-anchor": ["left", "right", "top", "bottom"], "text-radial-offset": 0.9, "text-optional": true },
				paint: { "text-color": "#ffffff", "text-halo-color": "#05060a", "text-halo-width": 1.6 } });
			map.on("mouseenter", `nc-tr-st-${k}`, () => { if (this.mode === "none") map.getCanvas().style.cursor = "pointer"; });
			map.on("mouseleave", `nc-tr-st-${k}`, () => { if (this.mode === "none") map.getCanvas().style.cursor = ""; });
		}
	}

	_transitOn() {
		const v = this.prefs.overlays?.transit;
		return v === undefined ? true : !!v;
	}

	_showStation(f) {
		const p = f.properties ?? {};
		const coords = f.geometry.coordinates;
		const html = `
			<div class="nc-card" style="--card-color:${esc(p.color || "#ffffff")}">
				<div class="nc-card-head"><i class="fa-solid ${p.cargo ? "fa-train" : "fa-train-subway"}"></i><div><div class="nc-card-title">${esc(p.name)}</div><div class="nc-card-sub">${esc(p.lines || "")}</div></div></div>
				<div class="nc-card-foot nc-card-foot-start">
					${this.host.isGM ? `<button type="button" data-act="pin"><i class="fa-solid fa-map-pin"></i> Add a pin</button>` : ""}
					<button type="button" data-act="measure"><i class="fa-solid fa-ruler"></i> Measure from here</button>
				</div>
			</div>`;
		this._popup(coords, html, (act) => {
			this.popup?.remove();
			if (act === "pin") this.host.createPin(coords, { name: p.name, type: "transit" });
			else if (act === "measure") this.startMode("measure", { start: coords });
		});
	}

	/** District names go on top of everything else; added after our other layers. */
	_installDistrictLabels() {
		const map = this.map;
		this._installTransit();
		for (const k of this.eraKeys) {
			if (!map.getSource(`nc-code-${k}`) || map.getLayer(`nc-codelab-${k}`)) continue;
			map.addLayer({ id: `nc-codelab-${k}`, type: "symbol", source: `nc-code-${k}`,
				layout: { "text-field": ["get", "s"], "text-font": this.font, "text-size": 13, "text-offset": [0, 1.6], "text-allow-overlap": true, "text-ignore-placement": true },
				paint: { "text-color": "#ffffff", "text-halo-color": "#05060a", "text-halo-width": 2.2 } });
		}
		const z0 = this.viewDefaults.zoom ?? 14;
		// Names sized to fit inside their area ("fit" = size at zoom 14), clamped so they stay readable
		const fitted = (lo, hi, fallback) => ["interpolate", ["linear"], ["zoom"],
			...[11, 12, 13, 14, 15, 16, 17, 18].flatMap((z) => [z, ["case", ["to-boolean", ["get", "fit"]],
				["min", hi, ["max", lo, ["*", ["to-number", ["get", "fit"]], 2 ** (z - 14)]]], fallback(z)]])];
		// Atlas-style names: one small, even size (growing gently with zoom), shrunk only where the area is too small
		const small = (cap14) => ["interpolate", ["linear"], ["zoom"],
			...[11, 12, 13, 14, 15, 16, 17, 18].flatMap((z) => [z, ["max", 7, ["min", +(cap14 * 2 ** ((z - 14) * 0.5)).toFixed(2),
				["*", ["to-number", ["coalesce", ["get", "fit"], 99]], 2 ** (z - 14)]]]])];
		for (const k of this.eraKeys) {
			if (map.getLayer(`nc-distlab-${k}`)) continue;
			map.addLayer({ id: `nc-distlab-${k}`, type: "symbol", source: `nc-distlab-${k}`,
				layout: { "text-field": ["get", "label"], "text-font": this.font, "text-letter-spacing": 0.14, "text-line-height": 1.1,
					"text-size": small(11),
					"text-max-width": 30, "text-allow-overlap": false, "text-padding": 1, "text-pitch-alignment": "viewport" },
				paint: { "text-color": ["get", "color"], "text-halo-color": "#05060a", "text-halo-width": 1.8,
					"text-opacity": ["interpolate", ["linear"], ["zoom"], z0 + 2, 0.95, z0 + 3.5, 0] } });
			if (map.getSource(`nc-reglab-${k}`) && !map.getLayer(`nc-reglab-${k}`)) {
				map.addLayer({ id: `nc-reglab-${k}`, type: "symbol", source: `nc-reglab-${k}`,
					layout: { "text-field": ["get", "label"], "text-font": this.fontBold ?? this.font, "text-letter-spacing": 0.12, "text-line-height": 1.1,
						"text-size": small(12), "text-max-width": 30, "text-allow-overlap": true, "text-padding": 0, "text-pitch-alignment": "viewport" },
					paint: { "text-color": ["get", "ink"], "text-halo-color": "rgba(255,255,255,0.35)", "text-halo-width": 0.6 } });
			}
		}
	}

	/* ---- big areas: solid when zoomed out, opened up by a click or by zooming in */

	/** Map rotation that shows an era's image square on screen (0 for a north-up image). Set "straight": false in the data to keep north up. */
	_eraBearing(era = this.era) {
		const e = this.world?.eras?.[era];
		const c = e?.corners;
		if (!c || c.length < 2 || e.straight === false) return 0;
		const m = (p) => [p[0] / 360, -Math.log(Math.tan(Math.PI / 4 + (p[1] * Math.PI) / 360)) / (2 * Math.PI)];
		const [a, b] = [m(c[0]), m(c[1])];
		const deg = (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
		return Math.abs(deg) < 0.3 ? 0 : deg;
	}

	_hasRegions(era = this.era) { return !!this.world?.eras?.[era]?.regionsData?.features?.length; }
	_revealZoom() { return (this.viewDefaults.zoom ?? 14) + 1.4; }
	regionAt(pt) { return (this.world?.eras?.[this.era]?.regionsData?.features ?? []).find((f) => pointInGeometry(pt, f.geometry)) ?? null; }

	/** Open one big area (or null to close): its districts show, the others stay solid. */
	focusRegion(name, { fly = true } = {}) {
		this._focus = name || null;
		if (name && fly) {
			const f = this.regionAt ? (this.world.eras[this.era].regionsData.features.find((x) => x.properties.name === name)) : null;
			if (f) {
				const g = f.geometry, rings = g.type === "Polygon" ? g.coordinates : g.coordinates.flat();
				this.map.fitBounds(bbox(rings.flat()), { padding: 50, maxZoom: this._revealZoom() - 0.15, duration: 700 });
			}
		}
		this._applyRegions();
	}

	_applyRegions() {
		const map = this.map;
		if (!map?.getStyle?.()) return;
		for (const k of this.eraKeys) {
			if (!this.world.eras[k]?.regionsData) continue;
			const open = map.getZoom() >= this._revealZoom();
			const f = k === this.era ? this._focus : null;
			// districts: hidden while zoomed out, except inside the opened area
			const dfilt = open ? null : ["==", ["coalesce", ["get", "region"], ""], f || "__none__"];
			for (const id of [`nc-dist-fill-${k}`, `nc-dist-glow-${k}`, `nc-dist-line-${k}`, `nc-distlab-${k}`, `nc-threat-${k}`, `nc-codelab-${k}`])
				if (map.getLayer(id)) map.setFilter(id, dfilt);
			// overview: the opened district becomes see-through; zoomed in, the whole overview fades away
			const rfilt = f && !open ? ["!=", ["coalesce", ["get", "name"], ""], f] : null;
			for (const id of [`nc-reg-fill-${k}`, `nc-reglab-${k}`]) if (map.getLayer(id)) map.setFilter(id, rfilt);
			const setOp = (id, prop, v) => { if (map.getLayer(id)) map.setPaintProperty(id, prop, v); };
			setOp(`nc-reg-fill-${k}`, "fill-opacity", open ? 0 : 0.95);
			setOp(`nc-regback-${k}`, "fill-opacity", open ? 0 : f ? 0.6 : 0.95);
			setOp(`nc-regroad-${k}`, "line-opacity", open ? 0 : 1);
			setOp(`nc-regroad-case-${k}`, "line-opacity", open ? 0 : 0.6);
			setOp(`nc-reg-line-${k}`, "line-opacity", open ? 0.35 : 0.95);
			setOp(`nc-reglab-${k}`, "text-opacity", open ? 0 : 1);
		}
		// pins: hidden on the overview, except inside the opened district
		const ov = this._overviewState();
		if (ov !== this._lastOverview) { this._lastOverview = ov; this.render?.(); }
	}

	_overviewState() {
		if (!this._hasRegions() || !this.map) return "off";
		return this.map.getZoom() >= this._revealZoom() ? "open" : this._focus ? `focus:${this._focus}` : "overview";
	}

	_pinOnOverview(pin) {
		const st = this._overviewState();
		if (st === "off" || st === "open") return true;
		if (!this._focus) return false;
		const f = this.world.eras[this.era].regionsData.features.find((x) => x.properties.name === this._focus);
		return !!f && Array.isArray(pin.coords) && pointInGeometry(pin.coords, f.geometry);
	}

	/** Which base map an era shows: "clean" (drawn from map data) when it has one, else the original image. */
	_baseFor(era = this.era) {
		const e = this.world.eras[era];
		if (!e?.cleanTilesUrl) return "original";
		if (!e.imageUrl) return "clean";
		return (this.prefs.base ?? {})[era] ?? "clean";
	}

	/** Show the current era's layers only (and respect the layer toggles). */
	_applyEra() {
		const map = this.map;
		if (!map?.getStyle?.()) return;
		this._installDistrictLabels();
		const vis = (id, on) => { if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none"); };
		for (const k of this.eraKeys) {
			const here = k === this.era;
			const clean = this._baseFor(k) === "clean";
			vis(`nc-base-${k}`, here && !clean);
			vis(`nc-clean-${k}`, here && clean);
			for (const id of [`nc-dist-fill-${k}`, `nc-dist-glow-${k}`, `nc-dist-line-${k}`]) vis(id, here && this.prefs.districts);
			for (const id of [`nc-sub-line-${k}`, `nc-sublab-${k}`]) vis(id, here && this.prefs.districts && this.prefs.subdistricts !== false);
			vis(`nc-distlab-${k}`, here && this.prefs.districtLabels);
			for (const id of [`nc-regback-${k}`, `nc-reg-fill-${k}`, `nc-reg-line-${k}`, `nc-regroad-case-${k}`, `nc-regroad-${k}`]) vis(id, here && this.prefs.districts);
			vis(`nc-reglab-${k}`, here && this.prefs.districtLabels);
			vis(`nc-threat-${k}`, here && this._shade(k) !== "none");
			vis(`nc-codelab-${k}`, here && ["security", "utility"].includes(this._shade(k)));
			if (map.getLayer(`nc-codelab-${k}`)) map.setLayoutProperty(`nc-codelab-${k}`, "text-field", ["get", this._shade(k) === "utility" ? "u" : "s"]);
			for (const o of this.world.eras[k].overlays ?? []) vis(`nc-ov-${k}-${o.id}`, here && this._overlayOn(o));
			for (const id of [`nc-tr-casing-${k}`, `nc-tr-line-${k}`, `nc-tr-st-${k}`, `nc-tr-lab-${k}`]) vis(id, here && this._transitOn());
		}
		this._update3D();
		this._applyRegions();
		this._updateEraButton();
	}

	/* ---- 3D city (eras whose data has a "city3d" folder, i.e. 2077) */

	_has3D(era = this.era) { return !!this.world?.eras?.[era]?.city3dUrl; }

	_install3D() {
		for (const k of this.eraKeys) {
			const e = this.world.eras[k];
			const id = `nc-3d-${k}`;
			if (!e.city3dUrl || this.map.getLayer(id)) continue;
			const c = e.city3d ?? {};
			const layer = new City3DLayer(id, {
				baseUrl: e.city3dUrl,
				origin: c.origin,
				colors: c.colors,
				opacity: c.opacity,
				edges: this.prefs.edges3d ?? false,
				meshes: c.meshes ?? []
			});
			this._layers3d ??= {};
			this._layers3d[k] = layer;
			// under the NCART lines and labels, so the coloured lines stay readable in 3D
			const before = [`nc-tr-casing-${k}`, "nc-distlab-" + k, "nc-territory-fill"].find((l) => this.map.getLayer(l));
			this.map.addLayer(layer, before);
		}
	}

	_update3D() {
		const map = this.map;
		if (!map) return;
		const has = this._has3D();
		if (has) this._install3D();
		// Every era can be turned and tilted (right-drag or Ctrl-drag); only eras with 3D data get buildings.
		map.setMaxPitch(70);
		map.dragRotate.enable();
		map.touchPitch?.enable();
		map.keyboard?.enable();
		for (const [k, l] of Object.entries(this._layers3d ?? {})) l.setVisible(k === this.era && this.prefs.city3d !== false);
		const btn = this.root.querySelector(".nc-3d-btn");
		if (btn) {
			btn.toggleAttribute("hidden", false);
			btn.title = has ? "3D view (tilt the map; right-drag or Ctrl-drag to turn it)" : "Tilt the map (right-drag or Ctrl-drag to turn it)";
			btn.classList.toggle("active", map.getPitch() > 5);
		}
	}

	/* ---- threat levels (2045) */

	_threatLevels(era = this.era) { return this.world?.eras?.[era]?.threat?.levels ?? []; }

	/** A district's threat key: the GM's override if any, else the data's. */
	threatKey(name, era = this.era) {
		const o = this.data?.config?.threatOverrides?.[era]?.[name];
		if (o) return o;
		return (this.world?.eras?.[era]?.districts?.features ?? []).find((f) => f.properties?.name === name)?.properties?.threatKey ?? null;
	}

	_threatLevel(key, era = this.era) { return this._threatLevels(era).find((l) => l.id === key) ?? null; }

	/** What districts are coloured by in an era: threat, security, utility or none. */
	_shade(era = this.era) {
		const e = this.world?.eras?.[era];
		const s = this.prefs.shade ?? (this.prefs.threat === false ? "none" : "threat");
		if (s === "threat" && !e?.threat?.levels) return "none";
		if ((s === "security" || s === "utility") && !e?.codes) return "none";
		return s;
	}

	static SEC_RAMP = [[1, "#7f1d1d"], [4, "#c2410c"], [6, "#ca8a04"], [8, "#0e7490"], [10, "#2563eb"], [11, "#a5b4fc"]];
	static UTIL_RAMP = [[2, "#16a34a"], [4, "#84cc16"], [6, "#eab308"], [8, "#ea580c"], [10, "#b91c1c"]];

	/** Recolour the shading layer (threat keys plus GM overrides, or a code ramp). */
	_applyThreat() {
		const map = this.map;
		for (const k of this.eraKeys) {
			const id = `nc-threat-${k}`;
			if (!map?.getLayer(id)) continue;
			const mode = this._shade(k);
			if (mode === "security" || mode === "utility") {
				const ramp = (mode === "security" ? AtlasView.SEC_RAMP : AtlasView.UTIL_RAMP).flat();
				const val = mode === "security" ? ["get", "code", ["get", "security"]] : ["to-number", ["get", "utility"], -1];
				map.setPaintProperty(id, "fill-color", ["case", [">=", ["coalesce", val, -1], 0], ["interpolate", ["linear"], val, ...ramp], "#00000000"]);
				continue;
			}
			const levels = this._threatLevels(k);
			const byKey = ["match", ["get", "threatKey"], ...levels.flatMap((l) => [l.id, l.color]), "#00000000"];
			const ov = Object.entries(this.data?.config?.threatOverrides?.[k] ?? {}).filter(([, key]) => this._threatLevel(key, k));
			map.setPaintProperty(id, "fill-color", ov.length ? ["match", ["get", "name"], ...ov.flatMap(([n, key]) => [n, this._threatLevel(key, k).color]), byKey] : byKey);
		}
	}

	_overlayOn(o) {
		const v = this.prefs.overlays?.[o.id];
		return v === undefined ? o.default !== false : !!v;
	}

	_updateEraButton() {
		const btn = this.root?.querySelector(".nc-era-btn");
		if (!btn) return;
		const e = this.world?.eras?.[this.era];
		btn.querySelector(".nc-era-label").textContent = e?.label ?? this.era ?? "";
		btn.style.setProperty("--era-color", e?.color ?? "#1fb5c9");
		this.root.dataset.era = this.era ?? "";
	}

	/** Switch era (also called when this user's era setting changes). */
	setEra(era) {
		if (!this.eraKeys.includes(era) || era === this.era) return;
		const turn = this.map ? this.map.getBearing() - this._eraBearing() : 0;
		this.era = era;
		this.map?.jumpTo({ bearing: this._eraBearing() + (Math.abs(turn) < 0.5 ? 0 : turn) });
		this.popup?.remove();
		this._applyEra();
		this.render();
		if (!this.panel.hidden) this._renderPanel();
	}

	_nextEra() {
		const i = this.eraKeys.indexOf(this.era);
		return this.eraKeys[(i + 1) % this.eraKeys.length];
	}

	/** "Read in the book" buttons for printed page numbers (only when a book PDF is set up for this era). */
	_bookButtons(pages) {
		const list = [...new Set((pages ?? []).map(Number).filter((n) => n > 0))];
		if (!list.length || !this.host.bookFor?.(this.era)) return "";
		const title = this.host.bookFor(this.era).title;
		return `<div class="nc-card-foot nc-card-foot-start">${list.map((n) => `<button type="button" data-act="book-${n}"><i class="fa-solid fa-book-open"></i> ${esc(title)}, p. ${n}</button>`).join("")}</div>`;
	}

	/** The district (current era) under a point, or null. */
	districtAt(pt) {
		return (this.world?.eras?.[this.era]?.districts?.features ?? []).find((f) => pointInGeometry(pt, f.geometry)) ?? null;
	}

	_showDistrict(f, lngLat) {
		const p = f.properties ?? {};
		const tk = this.threatKey(p.name);
		const lvl = this._threatLevel(tk);
		const overridden = !!this.data?.config?.threatOverrides?.[this.era]?.[p.name];
		const sub = [p.zone, lvl ? `Threat: ${lvl.label}${overridden ? " (GM)" : ""}` : p.threat ? `Threat rating: ${p.threat}` : ""].filter(Boolean).join(" · ") || `Night City ${this.era}`;
		const levels = this._threatLevels();
		const threatBlock = lvl ? `
				<div class="nc-threat" style="--threat:${esc(lvl.color)}"><span class="nc-threat-chip">${esc(lvl.label)}</span> ${esc(lvl.summary)}
					<div class="nc-dim">${esc(this.world.eras[this.era].threat.ref ?? "")}${overridden ? " · changed by the GM" : ""}</div></div>
				${this.host.isGM ? `<label class="nc-threat-set">Set threat <select data-threat>${levels.map((l) => `<option value="${esc(l.id)}" ${l.id === tk ? "selected" : ""}>${esc(l.label)}</option>`).join("")}
					${overridden ? `<option value="">↺ Book default</option>` : ""}</select></label>` : ""}` : "";
		const cinfo = this.world?.eras?.[this.era]?.codes;
		const sec = p.security, util = p.utility;
		const codesBlock = cinfo && sec ? `
				<div class="nc-codes">
					<div title="${esc(cinfo.securityHelp)}"><span class="nc-code-chip nc-sec">SEC ${esc(sec.code)}</span> ${esc(sec.faction)}${sec.intensity ? `, ${esc(sec.intensity)}` : ""}</div>
					<div title="${esc(cinfo.utilityHelp)}"><span class="nc-code-chip nc-util">UTIL ${esc(util)}</span> power · water · CitiNet</div>
					<div class="nc-dim">${esc(cinfo.securityHelp)} ${esc(cinfo.utilityHelp)}${p.page ? ` Chapter starts p. ${esc(p.page)}.` : ""}</div>
					${this.host.isGM && this.host.rollCode ? `<div class="nc-card-foot nc-card-foot-start"><button type="button" data-act="roll-sec"><i class="fa-solid fa-shield-halved"></i> Roll security</button>
						${Number.isFinite(Number(util)) ? `<button type="button" data-act="roll-util"><i class="fa-solid fa-plug-circle-xmark"></i> Roll utilities</button>` : ""}</div>` : ""}
				</div>` : "";
		const html = `
			<div class="nc-card" style="--card-color:${esc(p.color || "#ffffff")}">
				<div class="nc-card-head"><i class="fa-solid fa-city"></i><div><div class="nc-card-title">${esc(p.name)}</div><div class="nc-card-sub">${esc(sub)}</div></div></div>
				${threatBlock}${codesBlock}
				${this._bookButtons(p.page ? [p.page] : [])}
				<div class="nc-card-foot nc-card-foot-start">
					${this.host.isGM ? `<button type="button" data-act="pin"><i class="fa-solid fa-map-pin"></i> Add a pin</button>` : ""}
					<button type="button" data-act="measure"><i class="fa-solid fa-ruler"></i> Measure from here</button>
				</div>
			</div>`;
		const pt = [lngLat.lng, lngLat.lat];
		this._popup(pt, html, (act) => {
			this.popup?.remove();
			if (act === "pin") this.host.createPin(pt);
			else if (act.startsWith("book-")) this.host.openBook?.(Number(act.slice(5)), p.name);
			else if (act === "measure") this.startMode("measure", { start: pt });
			else if (act === "roll-sec") this.host.rollCode({ kind: "security", place: p.name, era: this.era, code: sec.code, faction: sec.faction, intensity: sec.intensity });
			else if (act === "roll-util") this.host.rollCode({ kind: "utility", place: p.name, era: this.era, code: Number(util) });
		});
		this.popup?.getElement().querySelector("[data-threat]")?.addEventListener("change", (ev) => {
			this.host.setThreat?.(this.era, p.name, ev.target.value || null);
			this.popup?.remove();
		});
	}

	/* ------------------------------------------------------------------ data & rendering */

	setData(data) {
		this.data = data;
		this.render();
		if (!this.panel.hidden) this._renderPanel();
	}

	_config() {
		return this.data.config ?? { pinTypes: [], factions: [], clans: [] };
	}

	_pinType(id) {
		const types = this._config().pinTypes;
		return types.find((t) => t.id === id) ?? types[0] ?? { id: "", name: "Pin", icon: "fa-solid fa-location-dot", color: "#a3a3a3" };
	}

	_faction(id) { return this._config().factions.find((f) => f.id === id) ?? null; }
	_clan(id) { return this._config().clans.find((c) => c.id === id) ?? null; }

	/** Colour a territory is drawn in: its own override, else its clan's, else its faction's. */
	territoryColor(t) {
		return t.color || this._clan(t.clan)?.color || this._faction(t.faction)?.color || "#9ca3af";
	}

	/** Is the item hidden from (some) players? GMs see a dashed / faded marker for these. */
	_isSecret(item) {
		return !item.revealed || item.audience === "gm" || item.audience === "users";
	}

	render() {
		if (!this.map?.getSource?.("nc-territories")) return;
		this._applyThreat();
		const p = this.prefs;
		const visible = (item) => this.host.canSee(item) && (this.host.inEra?.(item, this.era) ?? true);

		// Territories (clan areas draw above faction areas)
		const territories = (this.data.territories ?? []).filter(visible).filter((t) =>
			p.territories && p.factions[t.faction] !== false && (!t.clan || p.clans[t.clan] !== false) && t.coords?.length >= 3)
			.filter((t) => this._pinOnOverview({ coords: centroid(t.coords) }));
		this.map.getSource("nc-territories").setData({
			type: "FeatureCollection",
			features: territories.map((t) => ({
				type: "Feature", id: undefined,
				properties: { id: t.id, color: this.territoryColor(t), opacity: Number.isFinite(t.opacity) ? t.opacity : 0.22, clan: !!t.clan, sort: t.clan ? 1 : 0, secret: this.host.isGM && this._isSecret(t) },
				geometry: { type: "Polygon", coordinates: [closeRing(t.coords)] }
			}))
		});
		this.map.getSource("nc-territory-labels").setData({
			type: "FeatureCollection",
			features: p.labels ? territories.map((t) => ({
				type: "Feature",
				properties: { label: t.name || "", color: this.territoryColor(t), clan: !!t.clan },
				geometry: { type: "Point", coordinates: centroid(t.coords) }
			})) : []
		});

		// Routes
		const routes = (this.data.routes ?? []).filter(visible).filter(() => p.routes).filter((r) => r.coords?.length >= 2);
		this.map.getSource("nc-routes").setData({
			type: "FeatureCollection",
			features: routes.map((r) => ({
				type: "Feature",
				properties: { id: r.id, color: r.color || "#facc15", width: Number(r.width) || 4, dashed: !!r.dashed || (this.host.isGM && this._isSecret(r)) },
				geometry: { type: "LineString", coordinates: r.coords }
			}))
		});

		// Overpass marks (GM only)
		this.map.getSource("nc-blocks")?.setData({ type: "FeatureCollection", features: this.host.isGM ? this._blocks().map((c) => ({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: c } })) : [] });

		// Pins
		const pins = p.pins === false ? [] : (this.data.pins ?? []).filter(visible).filter((pin) => p.pinTypes[pin.type] !== false)
			.filter((pin) => !pin.category || p.pinCats?.[pin.category] !== false).filter((pin) => this._pinOnOverview(pin));
		this._pinList = pins;
		this._renderPins();
	}

	/** Zoom below which nearby pins merge into numbered clusters. */
	static CLUSTER_ZOOM = 15.3;

	/** Groups pins that sit within ~54 px of each other on screen (only when zoomed out). */
	_clusterPins(pins) {
		if (!this.map || this.map.getZoom() >= AtlasView.CLUSTER_ZOOM || pins.length < 2 || this.mode !== "none") return { singles: pins, clusters: [] };
		const cell = 54, cells = new Map();
		for (const pin of pins) {
			const pt = this.map.project(pin.coords);
			const key = `${Math.floor(pt.x / cell)}:${Math.floor(pt.y / cell)}`;
			(cells.get(key) ?? cells.set(key, []).get(key)).push(pin);
		}
		const singles = [], clusters = [];
		for (const [key, list] of cells) {
			if (list.length === 1) { singles.push(list[0]); continue; }
			const lng = list.reduce((a, q) => a + q.coords[0], 0) / list.length, lat = list.reduce((a, q) => a + q.coords[1], 0) / list.length;
			const counts = {};
			for (const q of list) counts[q.type] = (counts[q.type] ?? 0) + 1;
			const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
			clusters.push({ key, coords: [lng, lat], pins: list, type: top });
		}
		return { singles, clusters };
	}

	_renderPins() {
		const pins = this._pinList ?? [];
		const { singles, clusters } = this._clusterPins(pins);
		const keep = new Set();
		for (const pin of singles) {
			keep.add(pin.id);
			let marker = this.markers.get(pin.id);
			if (!marker) {
				const el = document.createElement("div");
				el.className = "nc-pin";
				el.innerHTML = `<div class="nc-pin-head"><i></i></div><div class="nc-pin-label"></div>`;
				el.addEventListener("click", (ev) => { ev.stopPropagation(); this._onPinClick(pin.id); });
				marker = new this.ml.Marker({ element: el, anchor: "bottom", draggable: this.host.isGM }).setLngLat(pin.coords).addTo(this.map);
				if (this.host.isGM) {
					marker.on("dragend", () => {
						const ll = marker.getLngLat();
						this.host.movePin(this._findPin(pin.id), [ll.lng, ll.lat]);
					});
				}
				this.markers.set(pin.id, marker);
			}
			const type = this._pinType(pin.type);
			const el = marker.getElement();
			el.style.setProperty("--pin-color", type.color);
			el.querySelector(".nc-pin-head i").className = pin.icon || type.icon;
			el.querySelector(".nc-pin-label").textContent = pin.name || type.name;
			el.classList.toggle("nc-secret", this.host.isGM && this._isSecret(pin));
			el.title = pin.name ? `${pin.name}${pin.category ? ` · ${pin.category}` : ""}` : type.name;
			el.dataset.pinId = pin.id;
			if (!marker.isDragging?.()) marker.setLngLat(pin.coords);
		}
		for (const [id, marker] of this.markers) {
			if (!keep.has(id)) {
				marker.remove();
				this.markers.delete(id);
			}
		}
		// Clusters: a numbered badge in the colour of the commonest pin group; click to zoom in.
		for (const m of this._clusterMarkers ?? []) m.remove();
		this._clusterMarkers = clusters.map((c) => {
			const el = document.createElement("div");
			el.className = "nc-cluster";
			el.style.setProperty("--pin-color", this._pinType(c.type).color);
			el.textContent = c.pins.length;
			el.title = c.pins.slice(0, 8).map((q) => q.name).join("\n") + (c.pins.length > 8 ? `\n+${c.pins.length - 8} more` : "");
			el.addEventListener("click", (ev) => {
				ev.stopPropagation();
				const xs = c.pins.map((q) => q.coords[0]), ys = c.pins.map((q) => q.coords[1]);
				const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
				if (span < 1e-6) return this.map.easeTo({ center: c.coords, zoom: AtlasView.CLUSTER_ZOOM + 0.2 });
				this.map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 80, maxZoom: AtlasView.CLUSTER_ZOOM + 1.5, duration: 600 });
			});
			return new this.ml.Marker({ element: el, anchor: "center" }).setLngLat(c.coords).addTo(this.map);
		});
	}

	_findPin(id) { return (this.data.pins ?? []).find((p) => p.id === id); }
	_findTerritory(id) { return (this.data.territories ?? []).find((t) => t.id === id); }
	_findRoute(id) { return (this.data.routes ?? []).find((r) => r.id === id); }

	/* ------------------------------------------------------------------ toolbar & modes */

	_toolbar(action) {
		switch (action) {
			case "era": {
				const next = this._nextEra();
				this.setEra(next);
				return this.host.setEra?.(next);
			}
			case "layers":
				this.panel.hidden = !this.panel.hidden;
				if (!this.panel.hidden) this._renderPanel();
				break;
			case "measure": return this.mode === "measure" ? this.cancelMode() : this.startMode("measure");
			case "home": {
				const v = this.viewDefaults;
				this._focus = null; this._applyRegions();
				return this.map.flyTo({ center: v.center, zoom: v.zoom, pitch: this.prefs.view3d ? 60 : 0, bearing: this._eraBearing() + (this.prefs.view3d ? -20 : 0) });
			}
			case "tilt": {
				const up = this.map.getPitch() > 5;
				this.prefs.view3d = !up; this._savePrefs();
				return this.map.easeTo({ pitch: up ? 0 : 60, bearing: up ? this._eraBearing() : (Math.abs(this.map.getBearing() - this._eraBearing()) > 0.5 ? this.map.getBearing() : this._eraBearing() - 20), duration: 900 });
			}
			case "pin": return this.mode === "pin" ? this.cancelMode() : this.startMode("pin");
			case "territory": return this.mode === "territory" ? this.cancelMode() : this.startMode("territory");
			case "route": return this.mode === "route" ? this.cancelMode() : this.startMode("route", { follow: this.canRoute });
			case "settings": return this.host.editConfig?.();
		}
	}

	startMode(mode, opts = {}) {
		this.cancelMode(true);
		this.mode = mode;
		this.modeOpts = opts;
		this._measureRoute = null;
		if (["route", "route-pick", "measure"].includes(mode) && this.canRoute) this.router();
		this.draft = opts.start ? [opts.start] : [];
		this.popup?.remove();
		this._closeMenu();
		this.root.dataset.mode = mode;
		for (const b of this.root.querySelectorAll(".nc-toolbar [data-nc]")) b.classList.toggle("active", b.dataset.nc === mode);
		if (["territory", "route", "measure"].includes(mode)) this.map.doubleClickZoom.disable();
		this.map.getCanvas().style.cursor = "crosshair";
		document.addEventListener("keydown", this._onKey, true);
		this._updateDraft();
		this._renderHint();
	}

	cancelMode(silent = false) {
		if (this.mode === "none") return;
		if (this.mode === "edit-shape") this._clearVertexHandles();
		this.mode = "none";
		this.draft = [];
		this.modeOpts = {};
		delete this.root.dataset.mode;
		for (const b of this.root.querySelectorAll(".nc-toolbar [data-nc]")) b.classList.remove("active");
		this.map.doubleClickZoom.enable();
		this.map.getCanvas().style.cursor = "";
		document.removeEventListener("keydown", this._onKey, true);
		this._updateDraft();
		this.hint.hidden = true;
	}

	_renderHint() {
		const m = this.mode;
		const n = this.draft.length;
		const tm = this.modeOpts.follow ? this.modeOpts.travel || this.prefs.travel || "car" : "line";
		const follow = this.canRoute && ["route", "route-pick", "measure"].includes(m)
			? `<span class="nc-travel">${[["car", "fa-car", "Drive"], ["foot", "fa-person-walking", "Walk"], ["line", "fa-slash", "Straight"]]
				.map(([v, icon, label]) => `<button type="button" data-nc-travel="${v}" class="${tm === v ? "active" : ""}" title="${label === "Straight" ? "Straight lines between your clicks" : `Follow the streets (${label.toLowerCase()})`}"><i class="fa-solid ${icon}"></i> ${label}</button>`).join("")}</span>` : "";
		const texts = {
			pin: "Click the map where the pin goes.",
			territory: `Click to outline the territory. Double-click or <b>Finish</b> to close it. (${n} point${n === 1 ? "" : "s"})`,
			route: `Click along the way. Double-click or <b>Finish</b> to end the route. (${n} point${n === 1 ? "" : "s"}) ${follow}`,
			measure: `${this._measureText()} <span class="nc-dim">Click to add points.</span> ${follow}`,
			"edit-shape": "Drag the corner points. Right-click a corner to remove it, click an edge's middle dot to add one.",
			"route-pick": `Click the pin to route to. ${follow}`
		};
		const buttons = {
			territory: ["undo", "finish", "cancel"],
			route: ["undo", "finish", "cancel"],
			measure: ["undo", "clear", "cancel"],
			"edit-shape": ["save", "cancel"],
			pin: ["cancel"],
			"route-pick": ["cancel"]
		}[m] ?? ["cancel"];
		const labels = { undo: "Undo", finish: "Finish", cancel: m === "measure" ? "Close" : "Cancel", clear: "Clear", save: "Save" };
		this.hint.innerHTML = `<span class="nc-hint-text">${texts[m] ?? ""}</span><span class="nc-hint-buttons">${buttons.map((b) => `<button type="button" data-hint="${b}">${labels[b]}</button>`).join("")}</span>`;
		this.hint.hidden = false;
		this.hint.querySelectorAll("[data-hint]").forEach((b) => b.addEventListener("click", () => this._hintAction(b.dataset.hint)));
		this.hint.querySelectorAll("[data-nc-travel]").forEach((b) => b.addEventListener("click", () => {
			const v = b.dataset.ncTravel;
			this.modeOpts.follow = v !== "line";
			if (v !== "line") { this.modeOpts.travel = v; this.prefs.travel = v; this._savePrefs(); }
			if (this.mode === "measure") return this._recalcMeasure();
			this._renderHint();
		}));
	}

	_hintAction(action) {
		if (action === "cancel") return this.cancelMode();
		if (action === "undo") { this.draft.pop(); this._updateDraft(); return this._renderHint(); }
		if (action === "clear") { this.draft = []; this._updateDraft(); return this._renderHint(); }
		if (action === "finish") return this._finishDraw();
		if (action === "save") return this._saveShape();
	}

	_onKey(ev) {
		if (this.mode === "none") return;
		if (ev.target?.closest?.("input, textarea, select")) return;
		if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); this.cancelMode(); }
		else if (ev.key === "Enter" && ["territory", "route"].includes(this.mode)) { ev.preventDefault(); ev.stopPropagation(); this._finishDraw(); }
		else if ((ev.key === "Backspace" || ev.key === "Delete") && ["territory", "route", "measure"].includes(this.mode)) {
			ev.preventDefault(); ev.stopPropagation();
			this.draft.pop(); this._updateDraft(); this._renderHint();
		}
	}

	/* ------------------------------------------------------------------ map events */

	_onMapClick(ev) {
		this._closeMenu();
		const pt = [ev.lngLat.lng, ev.lngLat.lat];
		switch (this.mode) {
			case "pin":
				this.cancelMode();
				return this.host.createPin(pt);
			case "territory":
			case "route":
			case "measure":
				if (this.draft.length && SAME(this.draft.at(-1), pt)) return;
				// Clicking the first point closes a territory
				if (this.mode === "territory" && this.draft.length >= 3 && this._nearScreen(this.draft[0], ev.point, 10)) return this._finishDraw();
				this.draft.push(pt);
				if (this.mode === "measure") return this._recalcMeasure();
				this._updateDraft();
				return this._renderHint();
			case "edit-shape":
			case "route-pick":
				return;
		}
		// Normal mode: transit station, route, territory or district under the cursor?
		const stLayer = `nc-tr-st-${this.era}`;
		if (this.map.getLayer(stLayer) && this._transitOn()) {
			const { x, y } = ev.point;
			const st = this.map.queryRenderedFeatures([[x - 6, y - 6], [x + 6, y + 6]], { layers: [stLayer] })[0];
			if (st) return this._showStation(st);
		}
		const hits = this.map.queryRenderedFeatures(ev.point, { layers: ["nc-route-line", "nc-territory-fill"].filter((l) => this.map.getLayer(l)) });
		const route = hits.find((f) => f.layer.id === "nc-route-line");
		if (route) return this._showRoute(route.properties.id, ev.lngLat);
		const terr = hits.filter((f) => f.layer.id === "nc-territory-fill").sort((a, b) => (b.properties.sort ?? 0) - (a.properties.sort ?? 0))[0];
		if (terr) return this._showTerritory(terr.properties.id, ev.lngLat);
		if (this.prefs.districts && this._hasRegions() && this.map.getZoom() < this._revealZoom()) {
			const reg = this.regionAt(pt);
			if (!reg) { this.popup?.remove(); if (this._focus) this.focusRegion(null); return; }
			if (reg.properties.name !== this._focus) { this.popup?.remove(); return this.focusRegion(reg.properties.name); }
		}
		const district = this.prefs.districts ? this.districtAt(pt) : null;
		if (district) return this._showDistrict(district, ev.lngLat);
		this.popup?.remove();
	}

	_onMapDblClick(ev) {
		if (["territory", "route"].includes(this.mode)) {
			ev.preventDefault();
			this._finishDraw();
		}
	}

	_onMouseMove(ev) {
		if (!["territory", "route", "measure"].includes(this.mode) || !this.draft.length) return;
		this._updateDraft([ev.lngLat.lng, ev.lngLat.lat]);
	}

	_onContextMenu(ev) {
		if (this.mode !== "none") return;
		const pt = [ev.lngLat.lng, ev.lngLat.lat];
		const items = [];
		if (this.host.isGM) {
			items.push(["fa-map-pin", "Add a pin here", () => this.host.createPin(pt)]);
			items.push(["fa-draw-polygon", "Start a territory here", () => this.startMode("territory", { start: pt })]);
			items.push(["fa-route", "Start a route here", () => this.startMode("route", { start: pt, follow: this.canRoute })]);
		}
		items.push(["fa-ruler", "Measure from here", () => this.startMode("measure", { start: pt })]);
		if (this.host.isGM && this.canRoute && this.host.setStreetBlocks) {
			const bi = this._nearBlock(pt);
			if (bi >= 0) items.push(["fa-xmark", "Remove overpass mark", () => this.host.setStreetBlocks(this.era, this._blocks().filter((_, i) => i !== bi))]);
			else items.push(["fa-road-bridge", "Mark an overpass here (no turning)", () => this.host.setStreetBlocks(this.era, [...this._blocks(), [Number(pt[0].toFixed(6)), Number(pt[1].toFixed(6))]])]);
		}
		const district = this.districtAt(pt);
		this._openMenu(ev.point, items, district ? `${district.properties.name} (${this.era})` : `Outside the districts (${this.era})`);
	}

	_openMenu(point, items, header = "") {
		this.menu.innerHTML = (header ? `<div class="nc-menu-head"><i class="fa-solid fa-location-crosshairs"></i> ${esc(header)}</div>` : "") + items.map(([icon, label], i) => `<button type="button" data-i="${i}"><i class="fa-solid ${icon}"></i> ${esc(label)}</button>`).join("");
		this.menu.style.left = `${point.x}px`;
		this.menu.style.top = `${point.y}px`;
		this.menu.hidden = false;
		this.menu.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => { this._closeMenu(); items[Number(b.dataset.i)][2](); }));
	}

	_closeMenu() { this.menu.hidden = true; }

	_nearScreen(lngLat, point, px) {
		const p = this.map.project(lngLat);
		return Math.hypot(p.x - point.x, p.y - point.y) <= px;
	}

	/* ------------------------------------------------------------------ drawing */

	_updateDraft(cursor = null) {
		const src = this.map?.getSource?.("nc-draft");
		const pts = this.map?.getSource?.("nc-draft-points");
		if (!src || !pts) return;
		const routed = this.mode === "measure" && this.modeOpts?.follow && this._measureRoute ? this._measureRoute.coords : null;
		const coords = routed ? (cursor ? [...routed, cursor] : routed.slice()) : cursor ? [...this.draft, cursor] : this.draft.slice();
		const features = [];
		if (this.mode === "territory" && coords.length >= 3) features.push({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [closeRing(coords)] } });
		if (coords.length >= 2) features.push({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: this.mode === "territory" && coords.length >= 3 ? closeRing(coords) : coords } });
		src.setData({ type: "FeatureCollection", features });
		const pointFeatures = this.draft.map((c, i) => ({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: c } }));
		if (this.mode === "measure" && this.draft.length >= 2) {
			pointFeatures.at(-1).properties.label = formatDistance(this._measureRoute && this.modeOpts?.follow ? this._measureRoute.metres : lineLength(this.draft), this.host.units);
		}
		pts.setData({ type: "FeatureCollection", features: this.mode === "edit-shape" ? [] : pointFeatures });
	}

	_measureText() {
		if (this.draft.length < 2) return "<b>Measure:</b> click two or more points.";
		const m = lineLength(this.draft);
		const r = this.modeOpts?.follow ? this._measureRoute : null;
		if (r) return `<b>${formatDistance(r.metres, this.host.units)}</b> by street · ${this._streetTimesText(r, metresBetween(this.draft[0], this.draft.at(-1)))}`;
		return `<b>${formatDistance(m, this.host.units)}</b> · ${this._timesText(m)}`;
	}

	/** "walk 12 min · run 4 min · car 2 min · AV 1 min" (Cyberpunk RED narrative speeds). */
	_timesText(metres) {
		const t = travelTimes(metres, this.host.speeds);
		return [["fa-person-walking", "walk", t.walk], ["fa-person-running", "run", t.run], ["fa-car-side", "car", t.car], ["fa-plane", "AV", t.av]]
			.map(([icon, label, sec]) => `<span class="nc-time" title="${label}"><i class="fa-solid ${icon}"></i> ${formatDuration(sec)}</span>`).join(" ");
	}

	async _finishDraw() {
		const pts = this.draft.filter((p, i, a) => i === 0 || !SAME(p, a[i - 1]));
		if (this.mode === "territory") {
			if (pts.length < 3) return this.host.notify?.("A territory needs at least three points.");
			this.cancelMode();
			return this.host.createTerritory(pts);
		}
		if (this.mode === "route") {
			if (pts.length < 2) return this.host.notify?.("A route needs at least two points.");
			const follow = !!this.modeOpts.follow;
			const travel = this.modeOpts.travel || this.prefs.travel || "car";
			this.cancelMode();
			const r = follow ? await this.routeAlongStreets(pts, travel) : null;
			return this.host.createRoute(r?.coords ?? pts, { waypoints: pts, followStreets: !!r, travel: r ? travel : "", street: r ? this._streetMeta(r) : null });
		}
	}

	/* ------------------------------------------------------------------ street routing (offline, from the data folder) */

	/** True when the shown era has a street graph in the data folder. */
	get canRoute() { return !!this.world.eras[this.era]?.streetsUrl; }

	/** The street router for an era (loaded once, on first use). */
	router(era = this.era) {
		this._routers ??= {};
		const url = this.world.eras[era]?.streetsUrl;
		if (!url) return Promise.resolve(null);
		this._routers[era] ??= fetch(url)
			.then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json(); })
			.then((json) => new StreetRouter(json))
			.catch((err) => { console.warn(`Night City Atlas | Couldn't load the ${era} street map:`, err); delete this._routers[era]; return null; });
		return this._routers[era];
	}

	/** GM-marked overpasses for an era: crossings where roads only carry straight on. */
	_blocks(era = this.era) { return this.data?.config?.streetBlocks?.[era] ?? []; }

	/** The router with this era's overpass marks applied. */
	async _readyRouter() {
		const r = await this.router();
		r?.applyBlocks(this._blocks());
		return r;
	}

	_nearBlock(pt, era = this.era) {
		const z = this.map.getZoom();
		const tol = Math.max(15, 40 * 2 ** (15 - z));
		return this._blocks(era).findIndex((b) => metresBetween(b, pt) <= tol);
	}

	_routeSpeeds() { const s = this.host.speeds ?? {}; return { car: s.car, major: s.major }; }

	/** Street route through these points: { coords, street, major, offroad, metres }, or null (then straight lines). */
	async routeAlongStreets(points, travel = "car") {
		const router = await this._readyRouter();
		const r = router?.route(points, { travel, speeds: this._routeSpeeds() });
		if (!r) this.host.notify?.("Couldn't find a street route there, so the route uses straight lines.");
		return r ?? null;
	}

	/** What a saved route keeps about its streets, so its travel times follow the speed settings. */
	_streetMeta(r) { return { street: Math.round(r.street), major: Math.round(r.major), offroad: Math.round(r.offroad), era: this.era }; }

	/** Times for a routed line (walk/run by distance, car faster on major roads, AV as the crow flies). */
	_streetTimesText(meta, straightMetres) {
		const t = streetTimes(meta, straightMetres, this.host.speeds);
		return [["fa-person-walking", "walk", t.walk], ["fa-person-running", "run", t.run], ["fa-car-side", "car (by street)", t.car], ["fa-plane", "AV (straight line)", t.av]]
			.map(([icon, label, sec]) => `<span class="nc-time" title="${label}"><i class="fa-solid ${icon}"></i> ${formatDuration(sec)}</span>`).join(" ");
	}

	/** Ruler in street mode: route through the clicked points again. */
	async _recalcMeasure() {
		const follow = this.mode === "measure" && this.modeOpts.follow && this.canRoute;
		this._measureRoute = null;
		if (follow && this.draft.length >= 2) {
			const pts = this.draft.slice();
			const router = await this._readyRouter();
			if (this.mode !== "measure" || this.draft.length !== pts.length) return;
			this._measureRoute = router?.route(pts, { travel: this.modeOpts.travel || this.prefs.travel || "car", speeds: this._routeSpeeds() }) ?? null;
		}
		this._updateDraft();
		this._renderHint();
	}

	/* ------------------------------------------------------------------ editing a territory's outline */

	editShape(territoryId) {
		const t = this._findTerritory(territoryId);
		if (!t) return;
		this.startMode("edit-shape", { territoryId });
		this.draft = t.coords.slice();
		this._drawShapeEdit();
	}

	_drawShapeEdit() {
		this._clearVertexHandles();
		this.handles = [];
		const ring = this.draft;
		const src = this.map.getSource("nc-draft");
		src?.setData({ type: "FeatureCollection", features: [
			{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [closeRing(ring)] } },
			{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: closeRing(ring) } }
		] });
		ring.forEach((c, i) => {
			const el = document.createElement("div");
			el.className = "nc-vertex";
			const mk = new this.ml.Marker({ element: el, draggable: true }).setLngLat(c).addTo(this.map);
			mk.on("drag", () => { const ll = mk.getLngLat(); this.draft[i] = [ll.lng, ll.lat]; this._refreshShapeOutline(); });
			mk.on("dragend", () => this._drawShapeEdit());
			el.addEventListener("contextmenu", (ev) => {
				ev.preventDefault(); ev.stopPropagation();
				if (this.draft.length <= 3) return this.host.notify?.("A territory needs at least three points.");
				this.draft.splice(i, 1);
				this._drawShapeEdit();
			});
			this.handles.push(mk);
		});
		// Midpoint handles add a corner
		ring.forEach((c, i) => {
			const n = ring[(i + 1) % ring.length];
			const el = document.createElement("div");
			el.className = "nc-vertex nc-mid";
			el.title = "Add a corner here";
			const mk = new this.ml.Marker({ element: el }).setLngLat([(c[0] + n[0]) / 2, (c[1] + n[1]) / 2]).addTo(this.map);
			el.addEventListener("click", (ev) => { ev.stopPropagation(); this.draft.splice(i + 1, 0, [(c[0] + n[0]) / 2, (c[1] + n[1]) / 2]); this._drawShapeEdit(); });
			this.handles.push(mk);
		});
	}

	_refreshShapeOutline() {
		this.map.getSource("nc-draft")?.setData({ type: "FeatureCollection", features: [
			{ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [closeRing(this.draft)] } },
			{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: closeRing(this.draft) } }
		] });
	}

	_clearVertexHandles() {
		for (const h of this.handles ?? []) h.remove();
		this.handles = [];
	}

	_saveShape() {
		const t = this._findTerritory(this.modeOpts.territoryId);
		const coords = this.draft.slice();
		this.cancelMode();
		if (t) this.host.updateTerritoryShape(t, coords);
	}

	/* ------------------------------------------------------------------ cards (popups) */

	_popup(lngLat, html, wire) {
		this.popup?.remove();
		this.popup = new this.ml.Popup({ closeButton: true, maxWidth: "320px", className: "nc-popup", offset: 14 })
			.setLngLat(lngLat).setHTML(html).addTo(this.map);
		const el = this.popup.getElement();
		el.querySelectorAll("[data-act]").forEach((b) => b.addEventListener("click", (ev) => { ev.stopPropagation(); wire(b.dataset.act); }));
	}

	_audienceText(item) {
		if (!this.host.isGM) return "";
		if (!item.revealed) return `<span class="nc-tag nc-tag-hidden"><i class="fa-solid fa-eye-slash"></i> Hidden from players</span>`;
		if (item.audience === "gm") return `<span class="nc-tag nc-tag-hidden"><i class="fa-solid fa-user-secret"></i> GM only</span>`;
		if (item.audience === "users") return `<span class="nc-tag"><i class="fa-solid fa-user-group"></i> ${esc(this.host.userNames?.(item.users) || "Chosen players")}</span>`;
		return `<span class="nc-tag"><i class="fa-solid fa-eye"></i> Everyone</span>`;
	}

	_linkButton(item) {
		if (!item.link) return "";
		const label = this.host.linkLabel?.(item.link) || "Open";
		return `<button type="button" data-act="open"><i class="fa-solid fa-book-open"></i> ${esc(label)}</button>`;
	}

	_gmButtons(kind, extra = []) {
		if (!this.host.isGM) return "";
		const b = (act, icon, title) => `<button type="button" class="nc-icon-btn" data-act="${act}" title="${title}"><i class="fa-solid ${icon}"></i></button>`;
		return `<div class="nc-card-gm">${[b("edit", "fa-pen", "Edit"), b("reveal", "fa-eye", "Show / hide for players"), ...extra.map((e) => b(...e)), b("delete", "fa-trash", "Delete")].join("")}</div>`;
	}

	_onPinClick(id) {
		const pin = this._findPin(id);
		if (!pin) return;
		if (this.mode === "route-pick") {
			const from = this._findPin(this.modeOpts.fromPin);
			const follow = !!this.modeOpts.follow;
			const travel = this.modeOpts.travel || this.prefs.travel || "car";
			this.cancelMode();
			if (!from || from.id === pin.id) return;
			return (async () => {
				const straight = [from.coords, pin.coords];
				const r = follow ? await this.routeAlongStreets(straight, travel) : null;
				this.host.createRoute(r?.coords ?? straight, { waypoints: straight, followStreets: !!r, travel: r ? travel : "", street: r ? this._streetMeta(r) : null, name: `${from.name || "Start"} → ${pin.name || "End"}` });
			})();
		}
		if (this.mode !== "none") return;
		this.showPin(id);
	}

	showPin(id) {
		const pin = this._findPin(id);
		if (!pin) return;
		const type = this._pinType(pin.type);
		const html = `
			<div class="nc-card" style="--card-color:${esc(type.color)}">
				<div class="nc-card-head"><i class="${esc(pin.icon || type.icon)}"></i><div><div class="nc-card-title">${esc(pin.name || type.name)}</div><div class="nc-card-sub">${esc([pin.categories?.length ? pin.categories.join(", ") : type.name, pin.district].filter(Boolean).join(" · "))}</div></div></div>
				${pin.image ? `<img class="nc-card-img" src="${esc(pin.image)}" alt="">` : ""}
				${pin.description ? `<div class="nc-card-desc nc-card-desc-open">${this._richText(pin.description)}</div>` : ""}
				${pin.note ? `<div class="nc-card-note">${nl2br(pin.note)}</div>` : ""}
				${this._bookButtons(pin.pages)}
				<div class="nc-card-foot">${this._audienceText(pin)}${this._linkButton(pin)}</div>
				${this.host.isGM && this.host.rollCode && pin.codes?.length ? `<div class="nc-card-foot nc-card-foot-start">${pin.codes.map((c, i) => `<button type="button" data-act="roll-pin-${i}"><i class="fa-solid fa-shield-halved"></i> Roll SEC ${esc(c.security)}${pin.codes.length > 1 ? ` (${esc(c.name)})` : ""}</button>`).join("")}</div>` : ""}
				${this._gmButtons("pin", [["route-from", "fa-route", "Route from here to another pin"], ...(this.host.showToPlayers ? [["share", "fa-bullhorn", "Show this to the players"]] : [])])}
			</div>`;
		this._popup(pin.coords, html, (act) => {
			if (act === "open") return this.host.openLink(pin.link);
			if (act.startsWith("book-")) return this.host.openBook?.(Number(act.slice(5)), pin.name);
			if (act.startsWith("roll-pin-")) { const c = pin.codes[Number(act.slice(9))]; return this.host.rollCode({ kind: "security", place: c.name, era: this.era, code: c.security, faction: c.faction, intensity: c.intensity }); }
			if (act === "edit") return this.host.editPin(pin);
			if (act === "reveal") return this.host.toggleRevealed("pins", pin);
			if (act === "delete") return this.host.deletePin(pin);
			if (act === "route-from") { this.popup?.remove(); return this.startMode("route-pick", { fromPin: pin.id, follow: this.canRoute }); }
			if (act === "share") return this.host.showToPlayers({ pin: pin.id });
		});
	}

	/** Companion / book text: escaped, **bold** kept, paragraphs kept. */
	_richText(text) {
		return esc(String(text ?? "")).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>");
	}

	_showTerritory(id, lngLat) {
		const t = this._findTerritory(id);
		if (!t) return;
		const faction = this._faction(t.faction);
		const clan = this._clan(t.clan);
		const color = this.territoryColor(t);
		const sub = [faction?.name, clan?.name].filter(Boolean).join(" · ");
		const html = `
			<div class="nc-card" style="--card-color:${esc(color)}">
				<div class="nc-card-head"><i class="fa-solid fa-flag"></i><div><div class="nc-card-title">${esc(t.name || "Territory")}</div><div class="nc-card-sub">${esc(sub)}</div></div></div>
				${t.note ? `<div class="nc-card-note">${nl2br(t.note)}</div>` : ""}
				${faction && (faction.leader || faction.activities || faction.look) ? `<div class="nc-card-facts">${[["Leader", faction.leader], ["Activities", faction.activities], ["Look", faction.look]].filter(([, v]) => v).map(([k, v]) => `<div><b>${k}:</b> ${esc(v)}</div>`).join("")}</div>` : ""}
				${faction?.description ? `<details class="nc-card-desc"><summary>About ${esc(faction.name)}</summary><div>${this._richText(faction.description)}</div></details>` : ""}
				<div class="nc-card-foot">${this._audienceText(t)}${this._linkButton(t)}</div>
				${this._gmButtons("territory", [["shape", "fa-vector-square", "Edit the outline"], ...(this.host.showToPlayers ? [["share", "fa-bullhorn", "Show this to the players"]] : [])])}
			</div>`;
		this._popup(lngLat, html, (act) => {
			if (act === "open") return this.host.openLink(t.link);
			if (act === "edit") return this.host.editTerritory(t);
			if (act === "reveal") return this.host.toggleRevealed("territories", t);
			if (act === "delete") return this.host.deleteTerritory(t);
			if (act === "shape") { this.popup?.remove(); return this.editShape(t.id); }
			if (act === "share") return this.host.showToPlayers({ territory: t.id });
		});
	}

	_showRoute(id, lngLat) {
		const r = this._findRoute(id);
		if (!r) return;
		const m = lineLength(r.coords);
		const st = r.street && typeof r.street === "object" ? r.street : null;
		const sub = st ? `${formatDistance(m, this.host.units)} by street${r.travel === "foot" ? " (walking route)" : " (driving route)"}` : formatDistance(m, this.host.units);
		const times = st ? this._streetTimesText({ ...st, street: m - (st.major ?? 0) - (st.offroad ?? 0) }, metresBetween(r.coords[0], r.coords.at(-1))) : this._timesText(m);
		const html = `
			<div class="nc-card" style="--card-color:${esc(r.color || "#facc15")}">
				<div class="nc-card-head"><i class="fa-solid fa-route"></i><div><div class="nc-card-title">${esc(r.name || "Route")}</div>
				<div class="nc-card-sub">${sub}</div><div class="nc-card-times">${times}</div></div></div>
				${r.note ? `<div class="nc-card-note">${nl2br(r.note)}</div>` : ""}
				<div class="nc-card-foot">${this._audienceText(r)}${this._linkButton(r)}</div>
				${this._gmButtons("route")}
			</div>`;
		this._popup(lngLat, html, (act) => {
			if (act === "open") return this.host.openLink(r.link);
			if (act === "edit") return this.host.editRoute(r);
			if (act === "reveal") return this.host.toggleRevealed("routes", r);
			if (act === "delete") return this.host.deleteRoute(r);
		});
	}

	/** Centre the map on a pin, territory or route and open its card. */
	focus({ pin, territory, route } = {}) {
		if (pin) {
			const p = this._findPin(pin);
			if (!p || !this.host.canSee(p)) return;
			this.map.flyTo({ center: p.coords, zoom: Math.max(this.map.getZoom(), 15) });
			this.map.once("moveend", () => this.showPin(p.id));
		} else if (territory) {
			const t = this._findTerritory(territory);
			if (!t || !this.host.canSee(t)) return;
			this.map.fitBounds(bbox(t.coords), { padding: 60 });
			this.map.once("moveend", () => this._showTerritory(t.id, centroid(t.coords)));
		} else if (route) {
			const r = this._findRoute(route);
			if (!r || !this.host.canSee(r)) return;
			this.map.fitBounds(bbox(r.coords), { padding: 60 });
		}
	}

	/* ------------------------------------------------------------------ search (local: pins, turf, districts) */

	_searchLocal(text) {
		const words = String(text).toLowerCase().split(/\s+/).filter(Boolean);
		const hit = (name) => { const n = String(name || "").toLowerCase(); return words.length && words.every((w) => n.includes(w)); };
		const ok = (item) => this.host.canSee(item) && (this.host.inEra?.(item, this.era) ?? true);
		const out = [];
		for (const p of this.data.pins ?? []) if (ok(p) && hit(p.name)) out.push({ source: "pin", title: p.name, subtitle: this._pinType(p.type).name, coords: p.coords, pin: p.id, icon: this._pinType(p.type).icon });
		for (const t of this.data.territories ?? []) if (ok(t) && t.coords?.length >= 3 && hit(t.name)) out.push({ source: "territory", title: t.name, subtitle: this._faction(t.faction)?.name ?? "Territory", coords: centroid(t.coords), territory: t.id, icon: "fa-solid fa-flag" });
		for (const f of this.world?.eras?.[this.era]?.transitData?.features ?? []) if (f.properties?.kind === "station" && hit(f.properties.name)) out.push({ source: "station", title: f.properties.name, subtitle: f.properties.lines, coords: f.geometry.coordinates, station: f, icon: "fa-solid fa-train-subway" });
		for (const f of this.world?.eras?.[this.era]?.districts?.features ?? []) if (hit(f.properties?.name)) out.push({ source: "district", title: f.properties.name, subtitle: [f.properties.zone, this._threatLevel(this.threatKey(f.properties.name))?.label].filter(Boolean).join(" · ") || `District (${this.era})`, coords: f.properties.labelPoint, district: f, icon: "fa-solid fa-city" });
		return out.slice(0, 12);
	}

	_setupSearch() {
		const box = this.root.querySelector(".nc-search");
		if (!box) return;
		const input = box.querySelector("input");
		const list = box.querySelector(".nc-search-results");
		let results = [], active = -1;
		const show = (html) => { list.innerHTML = html; list.hidden = !html; };
		const highlight = (i) => {
			active = i;
			list.querySelectorAll("[data-i]").forEach((el) => el.classList.toggle("active", Number(el.dataset.i) === i));
		};
		const run = (text) => {
			results = this._searchLocal(text); active = -1;
			show(results.length ? results.map((r, i) => `
				<button type="button" data-i="${i}"><i class="${esc(r.icon)}"></i><span><b>${esc(r.title)}</b><small>${esc(r.subtitle)}</small></span></button>`).join("")
				: `<div class="nc-search-note">Nothing found in ${esc(this.era)}.</div>`);
		};
		input.addEventListener("input", () => {
			const text = input.value.trim();
			if (text.length < 2) { results = []; show(""); return; }
			run(text);
		});
		input.addEventListener("keydown", (ev) => {
			ev.stopPropagation();
			if (ev.key === "ArrowDown" && results.length) { ev.preventDefault(); highlight((active + 1) % results.length); }
			else if (ev.key === "ArrowUp" && results.length) { ev.preventDefault(); highlight((active - 1 + results.length) % results.length); }
			else if (ev.key === "Enter") { ev.preventDefault(); if (results.length) this._goToResult(results[Math.max(0, active)]); }
			else if (ev.key === "Escape") { input.value = ""; results = []; show(""); input.blur(); }
		});
		input.addEventListener("focus", () => { if (results.length) list.hidden = false; });
		list.addEventListener("mousedown", (ev) => ev.preventDefault());
		list.addEventListener("click", (ev) => {
			const b = ev.target.closest("[data-i]");
			if (b) this._goToResult(results[Number(b.dataset.i)]);
		});
		document.addEventListener("pointerdown", this._onOutsideSearch = (ev) => { if (!box.contains(ev.target)) list.hidden = true; }, true);
	}

	_goToResult(r) {
		if (!r) return;
		const box = this.root.querySelector(".nc-search");
		box.querySelector(".nc-search-results").hidden = true;
		box.querySelector("input").blur();
		if (r.pin) return this.focus({ pin: r.pin });
		if (r.territory) return this.focus({ territory: r.territory });
		if (r.station) {
			this.map.flyTo({ center: r.coords, zoom: Math.max(this.map.getZoom(), (this.viewDefaults.zoom ?? 14) + 1), essential: true });
			return this.map.once("moveend", () => this._showStation(r.station));
		}
		if (r.district) {
			this.map.flyTo({ center: r.coords, zoom: Math.max(this.map.getZoom(), (this.viewDefaults.zoom ?? 14) + 1), essential: true });
			if (r.district?.properties?.region && this._hasRegions()) { this._focus = r.district.properties.region; this._applyRegions(); }
			return this.map.once("moveend", () => this._showDistrict(r.district, { lng: r.coords[0], lat: r.coords[1] }));
		}
	}

	/* ------------------------------------------------------------------ layers panel */

	_applyBuildings() { this._applyEra(); }

	_savePrefs() {
		this.host.setLayerPrefs?.(this.prefs);
	}

	_renderPanel() {
		const c = this._config();
		const p = this.prefs;
		const chk = (group, id, label, color, icon = "") => `
			<label class="nc-check"><input type="checkbox" data-group="${group}" data-id="${esc(id)}" ${p[group]?.[id] === false ? "" : "checked"}>
			<span class="nc-swatch" style="--sw:${esc(color)}">${icon ? `<i class="${esc(icon)}"></i>` : ""}</span>${esc(label)}</label>`;
		const usedClans = new Set((this.data.territories ?? []).filter((t) => this.host.canSee(t)).map((t) => t.clan).filter(Boolean));
		this.panel.innerHTML = `
			<div class="nc-panel-head">Layers <button type="button" class="nc-icon-btn" data-close title="Close"><i class="fa-solid fa-xmark"></i></button></div>
			<section><h4>Era</h4>
				<div class="nc-era-switch">${this.eraKeys.map((k) => `<button type="button" data-era="${esc(k)}" class="${k === this.era ? "active" : ""}" style="--era-color:${esc(this.world.eras[k].color ?? "#1fb5c9")}">${esc(this.world.eras[k].label ?? k)}</button>`).join("")}</div>
			</section>
			<section><h4>Map</h4>
				${this._has3D() ? `<label class="nc-shade">3D building outlines <input type="checkbox" data-edges3d ${(this.prefs.edges3d ?? false) ? "checked" : ""}></label>` : ""}
				${this.world?.eras?.[this.era]?.cleanTilesUrl && this.world.eras[this.era].imageUrl ? `<label class="nc-shade">Base map <select data-base>
					<option value="clean" ${this._baseFor() === "clean" ? "selected" : ""}>${esc(this.world.eras[this.era].clean?.name ?? "Clean")}</option>
					<option value="original" ${this._baseFor() === "original" ? "selected" : ""}>${esc(this.world.eras[this.era].imageName ?? "Original")}</option>
				</select></label>` : ""}
				<label class="nc-check"><input type="checkbox" data-flag="districts" ${p.districts ? "checked" : ""}> District outlines</label>
				<label class="nc-check"><input type="checkbox" data-flag="districtLabels" ${p.districtLabels ? "checked" : ""}> District names</label>
				${this._threatLevels().length || this.world?.eras?.[this.era]?.codes ? `<label class="nc-shade">Colour districts by <select data-shade>
					<option value="none" ${this._shade() === "none" ? "selected" : ""}>Nothing</option>
					${this._threatLevels().length ? `<option value="threat" ${this._shade() === "threat" ? "selected" : ""}>Threat level</option>` : ""}
					${this.world?.eras?.[this.era]?.codes ? `<option value="security" ${this._shade() === "security" ? "selected" : ""}>Security Code</option><option value="utility" ${this._shade() === "utility" ? "selected" : ""}>Utility Code</option>` : ""}
				</select></label>
				${this._shade() === "security" ? `<div class="nc-threat-legend nc-ramp">${AtlasView.SEC_RAMP.map(([n, c]) => `<span><i style="background:${c}"></i>${n}</span>`).join("")}<em>low → high response</em></div>` : ""}
				${this._shade() === "utility" ? `<div class="nc-threat-legend nc-ramp">${AtlasView.UTIL_RAMP.map(([n, c]) => `<span><i style="background:${c}"></i>${n}</span>`).join("")}<em>reliable → frequent outages</em></div>` : ""}
				${this._shade() === "threat" ? `<div class="nc-threat-legend">${this._threatLevels().filter((l) => (this.world.eras[this.era].districts?.features ?? []).some((f) => this.threatKey(f.properties.name) === l.id))
					.map((l) => `<span title="${esc(l.summary)}"><i style="background:${esc(l.color)}"></i>${esc(l.label)}</span>`).join("")}</div>` : ""}` : ""}
				<label class="nc-check"><input type="checkbox" data-flag="labels" ${p.labels ? "checked" : ""}> Territory names</label>
				${this.world?.eras?.[this.era]?.transitData ? `<label class="nc-check"><input type="checkbox" data-overlay="transit" ${this._transitOn() ? "checked" : ""}> ${esc(this.world.eras[this.era].transit?.label ?? "Transit")}</label>` : ""}
				${this._transitOn() && this.world?.eras?.[this.era]?.transitData?.legend?.length ? `<div class="nc-threat-legend">${this.world.eras[this.era].transitData.legend.map((l) => `<span title="${esc((l.stations ?? []).join(" → "))}"><i style="background:${esc(l.color)}"></i>${esc(l.name)}</span>`).join("")}</div>` : ""}
				${(this.world?.eras?.[this.era]?.overlays ?? []).map((o) => `
				<label class="nc-check"><input type="checkbox" data-overlay="${esc(o.id)}" ${this._overlayOn(o) ? "checked" : ""}> ${esc(o.label ?? o.id)}</label>
				${o.legendUrl && this._overlayOn(o) ? `<img class="nc-overlay-legend" src="${esc(o.legendUrl)}" alt="">` : ""}`).join("")}
			</section>
			<section><h4><label class="nc-check"><input type="checkbox" data-flag="pins" ${p.pins !== false ? "checked" : ""}> Pins</label></h4>
				<div class="nc-pin-all"><button type="button" data-pins-all="1">Show all</button><button type="button" data-pins-all="0">Hide all</button></div>
				${(() => {
					const inEra = (this.data.pins ?? []).filter((q) => this.host.canSee(q) && (this.host.inEra?.(q, this.era) ?? true));
					const types = c.pinTypes.filter((t) => inEra.some((q) => q.type === t.id));
					if (!types.length) return '<div class="nc-dim">No pins in this era yet</div>';
					return types.map((t) => {
						const mine = inEra.filter((q) => q.type === t.id);
						const cats = {};
						for (const q of mine) if (q.category) cats[q.category] = (cats[q.category] ?? 0) + 1;
						const keys = Object.keys(cats).sort();
						const icons = Object.fromEntries(mine.filter((q) => q.category && q.icon).map((q) => [q.category, q.icon]));
						return `<div class="nc-pin-group">${chk("pinTypes", t.id, `${t.name} (${mine.length})`, t.color, t.icon).replace('<label class="nc-check">', '<label class="nc-check nc-grow">')}
							${keys.length > 1 ? `<details class="nc-cats"${this._openCats?.has(t.id) ? " open" : ""} data-cats="${esc(t.id)}"><summary>${keys.length} kinds</summary>${keys.map((k) => `
								<label class="nc-check nc-cat"><input type="checkbox" data-group="pinCats" data-id="${esc(k)}" ${p.pinCats?.[k] === false ? "" : "checked"}><i class="${esc(icons[k] || t.icon)}" style="color:${esc(t.color)}"></i>${esc(k)} <em>${cats[k]}</em></label>`).join("")}</details>` : ""}</div>`;
					}).join("");
				})()}</section>
			<section><h4><label class="nc-check"><input type="checkbox" data-flag="territories" ${p.territories ? "checked" : ""}> Territories</label></h4>
				${(() => { const used = new Set((this.data.territories ?? []).filter((t) => this.host.canSee(t) && (this.host.inEra?.(t, this.era) ?? true)).map((t) => t.faction));
					const list = c.factions.filter((f) => used.has(f.id));
					return list.length ? `<div class="nc-fac-all"><button type="button" data-fac-all="1">Show all</button><button type="button" data-fac-all="0">Hide all</button></div>` + list.map((f) => chk("factions", f.id, f.name, f.color)).join("")
						: '<div class="nc-dim">No territories in this era yet</div>'; })()}
				${c.clans.filter((cl) => usedClans.has(cl.id)).length ? `<div class="nc-subhead">Crews / cells</div>${c.clans.filter((cl) => usedClans.has(cl.id)).map((cl) => chk("clans", cl.id, cl.name, cl.color)).join("")}` : ""}
			</section>
			<section><h4><label class="nc-check"><input type="checkbox" data-flag="routes" ${p.routes ? "checked" : ""}> Routes</label></h4></section>
			<section class="nc-credits"><small>${esc(this.world?.eras?.[this.era]?.credits ?? "")}</small></section>`;
		this.panel.querySelector("[data-close]").addEventListener("click", () => { this.panel.hidden = true; });
		this.panel.querySelector("input[data-edges3d]")?.addEventListener("change", (ev) => {
			p.edges3d = ev.target.checked; this._savePrefs();
			for (const l of Object.values(this._layers3d ?? {})) { l.opts.edges = ev.target.checked; l.map?.triggerRepaint(); }
		});
		this.panel.querySelector("select[data-base]")?.addEventListener("change", (ev) => {
			(p.base ??= {})[this.era] = ev.target.value; this._savePrefs(); this._applyEra(); this._renderPanel();
		});
		this.panel.querySelector("select[data-shade]")?.addEventListener("change", (ev) => {
			p.shade = ev.target.value; this._savePrefs(); this._applyEra(); this._applyThreat(); this._renderPanel();
		});
		this.panel.querySelectorAll("[data-fac-all]").forEach((btn) => btn.addEventListener("click", () => {
			const on = btn.dataset.facAll === "1";
			p.factions ??= {};
			this.panel.querySelectorAll('input[data-group="factions"]').forEach((i) => { p.factions[i.dataset.id] = on; });
			this._savePrefs(); this.render(); this._renderPanel();
		}));
		this.panel.querySelectorAll("input[data-overlay]").forEach((i) => i.addEventListener("change", () => {
			(p.overlays ??= {})[i.dataset.overlay] = i.checked;
			this._savePrefs();
			this._applyEra();
			this._renderPanel();
		}));
		this.panel.querySelectorAll("[data-era]").forEach((b) => b.addEventListener("click", () => { this.setEra(b.dataset.era); this.host.setEra?.(b.dataset.era); }));
		this.panel.querySelectorAll("input[data-group]").forEach((i) => i.addEventListener("change", () => {
			(p[i.dataset.group] ??= {})[i.dataset.id] = i.checked;
			this._savePrefs();
			this.render();
		}));
		this.panel.querySelectorAll("details[data-cats]").forEach((d) => d.addEventListener("toggle", () => {
			(this._openCats ??= new Set())[d.open ? "add" : "delete"](d.dataset.cats);
		}));
		this.panel.querySelectorAll("[data-pins-all]").forEach((b) => b.addEventListener("click", () => {
			const on = b.dataset.pinsAll === "1";
			p.pins = true;
			for (const t of c.pinTypes) p.pinTypes[t.id] = on;
			p.pinCats = {};
			if (!on) p.pins = false;
			this._savePrefs(); this._applyEra(); this.render(); this._renderPanel();
		}));
		this.panel.querySelectorAll("input[data-flag]").forEach((i) => i.addEventListener("change", () => {
			p[i.dataset.flag] = i.checked;
			this._savePrefs();
			this._applyEra();
			this.render();
		}));
	}
}
