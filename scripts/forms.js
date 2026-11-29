/** Edit forms (Foundry DialogV2) for pins, territories, routes and the Atlas settings. */
import { formatDistance, lineLength } from "./geo.js";

const esc = (s) => foundry.utils.escapeHTML(String(s ?? ""));
const { DialogV2 } = foundry.applications.api;

function players() {
	return game.users.filter((u) => !u.isGM);
}

/** Visibility block shared by every form. */
function visibilityFields(item) {
	const audience = item.audience ?? "all";
	const chosen = new Set(item.users ?? []);
	return `
		<fieldset>
			<legend>Who can see this</legend>
			<div class="form-group">
				<label>Visible to</label>
				<select name="audience">
					<option value="all" ${audience === "all" ? "selected" : ""}>Everyone</option>
					<option value="users" ${audience === "users" ? "selected" : ""}>Chosen players</option>
					<option value="gm" ${audience === "gm" ? "selected" : ""}>GM only</option>
				</select>
			</div>
			<div class="form-group nc-users-row" ${audience === "users" ? "" : "hidden"}>
				<label>Players</label>
				<div class="nc-users">${players().map((u) => `<label><input type="checkbox" name="user-${u.id}" ${chosen.has(u.id) ? "checked" : ""}> ${esc(u.name)}</label>`).join("") || "<em>No players yet</em>"}</div>
			</div>
			<div class="form-group">
				<label>Shown on the map</label>
				<input type="checkbox" name="revealed" ${item.revealed === false ? "" : "checked"}>
				<p class="hint">Untick to hide it from players for now (you still see it, dashed).</p>
			</div>
		</fieldset>`;
}

/** Which era an item belongs to: both, or only 2045 / 2077. */
function eraField(item, currentEra) {
	const era = item.era ?? (item.id ? "both" : currentEra ?? "both");
	return `
		<div class="form-group">
			<label>Era</label>
			<select name="era">
				<option value="both" ${era === "both" ? "selected" : ""}>Both eras</option>
				<option value="2045" ${era === "2045" ? "selected" : ""}>2045 (Cyberpunk RED) only</option>
				<option value="2077" ${era === "2077" ? "selected" : ""}>2077 only</option>
			</select>
		</div>`;
}

function linkField(uuid) {
	const doc = uuid ? fromUuidSync(uuid, { strict: false }) : null;
	return `
		<div class="form-group">
			<label>Linked to</label>
			<div class="nc-link-drop" data-link-drop>
				<i class="fa-solid fa-link"></i>
				<span class="nc-link-name">${doc ? esc(doc.name) : uuid ? esc(uuid) : "Drop a journal, actor or scene here"}</span>
				<button type="button" class="nc-icon-btn" data-link-clear title="Remove link" ${uuid ? "" : "hidden"}><i class="fa-solid fa-xmark"></i></button>
				<input type="hidden" name="link" value="${esc(uuid ?? "")}">
			</div>
		</div>`;
}

/** Wire the parts of a form that need scripts: link drop zone, image picker, audience toggle. */
function wireForm(root) {
	const drop = root.querySelector("[data-link-drop]");
	if (drop) {
		const input = drop.querySelector("input[name=link]");
		const name = drop.querySelector(".nc-link-name");
		const clear = drop.querySelector("[data-link-clear]");
		drop.addEventListener("dragover", (ev) => { ev.preventDefault(); drop.classList.add("nc-over"); });
		drop.addEventListener("dragleave", () => drop.classList.remove("nc-over"));
		drop.addEventListener("drop", async (ev) => {
			ev.preventDefault();
			drop.classList.remove("nc-over");
			let data;
			try { data = JSON.parse(ev.dataTransfer.getData("text/plain")); } catch { return; }
			const uuid = data?.uuid;
			if (!uuid) return ui.notifications.warn("Drop a journal entry, page, actor, item or scene.");
			const doc = await fromUuid(uuid);
			if (!doc) return;
			input.value = uuid;
			name.textContent = doc.name;
			clear.hidden = false;
		});
		clear?.addEventListener("click", () => { input.value = ""; name.textContent = "Drop a journal, actor or scene here"; clear.hidden = true; });
	}
	root.querySelectorAll("[data-pick-image]").forEach((btn) => btn.addEventListener("click", () => {
		const input = root.querySelector(`input[name="${btn.dataset.pickImage}"]`);
		const FP = foundry.applications.apps?.FilePicker?.implementation ?? globalThis.FilePicker;
		new FP({ type: "image", current: input.value, callback: (path) => { input.value = path; } }).browse();
	}));
	const audience = root.querySelector("select[name=audience]");
	audience?.addEventListener("change", () => {
		root.querySelector(".nc-users-row").hidden = audience.value !== "users";
	});
	const custom = root.querySelector("input[name=useCustomColor]");
	custom?.addEventListener("change", () => { root.querySelector("input[name=color]").disabled = !custom.checked; });
}

function readVisibility(form) {
	const audience = form.elements.audience.value;
	const users = audience === "users" ? players().filter((u) => form.elements[`user-${u.id}`]?.checked).map((u) => u.id) : [];
	return { audience, users, revealed: form.elements.revealed.checked, link: form.elements.link?.value || "", era: form.elements.era?.value || "both" };
}

async function openForm({ title, icon, content, read }) {
	return DialogV2.wait({
		window: { title, icon },
		classes: ["night-city-cpr-dialog"],
		position: { width: 460 },
		content: `<div class="nc-form">${content}</div>`,
		render: (event, dialog) => wireForm((dialog ?? event?.target)?.element ?? document),
		buttons: [
			{ action: "save", label: "Save", icon: "fa-solid fa-check", default: true, callback: (event, button) => read(button.form) },
			{ action: "cancel", label: "Cancel", icon: "fa-solid fa-xmark", callback: () => null }
		],
		rejectClose: false
	});
}

export function pinForm(pin, config, currentEra) {
	const types = config.pinTypes;
	return openForm({
		title: pin.id ? `Edit pin: ${pin.name || "Pin"}` : "New pin",
		icon: "fa-solid fa-map-pin",
		content: `
			<div class="form-group"><label>Name</label><input type="text" name="name" value="${esc(pin.name)}" autofocus></div>
			<div class="form-group"><label>Type</label><select name="type">${types.map((t) => `<option value="${esc(t.id)}" ${t.id === pin.type ? "selected" : ""}>${esc(t.name)}</option>`).join("")}</select></div>
			<div class="form-group stacked"><label>Note</label><textarea name="note">${esc(pin.note)}</textarea></div>
			<div class="form-group"><label>Image</label><div class="form-fields"><input type="text" name="image" value="${esc(pin.image)}" placeholder="optional"><button type="button" class="nc-icon-btn" data-pick-image="image" title="Browse"><i class="fa-solid fa-file-image"></i></button></div></div>
			${eraField(pin, currentEra)}
			${linkField(pin.link)}
			${visibilityFields(pin)}`,
		read: (form) => ({
			name: form.elements.name.value.trim(),
			type: form.elements.type.value,
			note: form.elements.note.value,
			image: form.elements.image.value.trim(),
			...readVisibility(form)
		})
	});
}

export function territoryForm(t, config, currentEra) {
	const custom = !!t.color;
	const fallback = config.clans.find((c) => c.id === t.clan)?.color || config.factions.find((f) => f.id === t.faction)?.color || "#9ca3af";
	return openForm({
		title: t.id ? `Edit territory: ${t.name || "Territory"}` : "New territory",
		icon: "fa-solid fa-draw-polygon",
		content: `
			<div class="form-group"><label>Name</label><input type="text" name="name" value="${esc(t.name)}" autofocus></div>
			<div class="form-group"><label>Faction</label><select name="faction"><option value="">—</option>${config.factions.map((f) => `<option value="${esc(f.id)}" ${f.id === t.faction ? "selected" : ""}>${esc(f.name)}</option>`).join("")}</select></div>
			<div class="form-group"><label>Crew / cell</label><select name="clan"><option value="">— whole faction —</option>${config.clans.map((c) => `<option value="${esc(c.id)}" ${c.id === t.clan ? "selected" : ""}>${esc(c.name)}</option>`).join("")}</select></div>
			<div class="form-group"><label>Colour</label><div class="form-fields">
				<label class="checkbox"><input type="checkbox" name="useCustomColor" ${custom ? "checked" : ""}> Custom</label>
				<input type="color" name="color" value="${esc(t.color || fallback)}" ${custom ? "" : "disabled"}></div>
				<p class="hint">Otherwise it uses the crew's colour, or the faction's if there's no crew.</p></div>
			<div class="form-group"><label>Fill strength</label><input type="range" name="opacity" min="0.05" max="0.7" step="0.05" value="${Number.isFinite(t.opacity) ? t.opacity : 0.22}"></div>
			<div class="form-group stacked"><label>Note</label><textarea name="note">${esc(t.note)}</textarea></div>
			${eraField(t, currentEra)}
			${linkField(t.link)}
			${visibilityFields(t)}`,
		read: (form) => ({
			name: form.elements.name.value.trim(),
			faction: form.elements.faction.value,
			clan: form.elements.clan.value,
			color: form.elements.useCustomColor.checked ? form.elements.color.value : "",
			opacity: Number(form.elements.opacity.value),
			note: form.elements.note.value,
			...readVisibility(form)
		})
	});
}

export function routeForm(r, units, currentEra) {
	const dist = r.coords?.length >= 2 ? formatDistance(lineLength(r.coords), units) : "";
	return openForm({
		title: r.id ? `Edit route: ${r.name || "Route"}` : "New route",
		icon: "fa-solid fa-route",
		content: `
			<div class="form-group"><label>Name</label><input type="text" name="name" value="${esc(r.name)}" autofocus></div>
			${dist ? `<div class="form-group"><label>Length</label><span>${esc(dist)}${r.followStreets ? (r.travel === "foot" ? " (walking route)" : " (driving route)") : ""}</span></div>` : ""}
			<div class="form-group"><label>Colour</label><input type="color" name="color" value="${esc(r.color || "#facc15")}"></div>
			<div class="form-group"><label>Thickness</label><input type="range" name="width" min="2" max="10" step="1" value="${Number(r.width) || 4}"></div>
			<div class="form-group"><label>Dashed line</label><input type="checkbox" name="dashed" ${r.dashed ? "checked" : ""}></div>
			<div class="form-group stacked"><label>Note</label><textarea name="note">${esc(r.note)}</textarea></div>
			${eraField(r, currentEra)}
			${linkField(r.link)}
			${visibilityFields(r)}`,
		read: (form) => ({
			name: form.elements.name.value.trim(),
			color: form.elements.color.value,
			width: Number(form.elements.width.value),
			dashed: form.elements.dashed.checked,
			note: form.elements.note.value,
			...readVisibility(form)
		})
	});
}

/* ---------------------------------------------------------------- settings: pin types, factions, clans */

const slug = (s) => String(s || "item").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "item";

function rows(kind, list) {
	return list.map((x) => row(kind, x)).join("");
}

function row(kind, x = {}) {
	const icon = kind === "pinTypes";
	return `<tr data-row="${kind}">
		<td><input type="hidden" name="id" value="${esc(x.id ?? "")}"><input type="text" name="name" value="${esc(x.name ?? "")}" placeholder="Name"></td>
		${icon ? `<td><input type="text" name="icon" value="${esc(x.icon ?? "fa-solid fa-location-dot")}" placeholder="fa-solid fa-…"></td><td class="nc-icon-cell"><i class="${esc(x.icon ?? "fa-solid fa-location-dot")}" data-preview></i></td>` : ""}
		<td><input type="color" name="color" value="${esc(x.color ?? "#9ca3af")}"></td>
		<td><button type="button" class="nc-icon-btn" data-remove title="Remove"><i class="fa-solid fa-trash"></i></button></td>
	</tr>`;
}

export async function configForm(config) {
	const table = (kind, title, head, list) => `
		<h3>${title}</h3>
		<table data-table="${kind}"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}<th></th></tr></thead><tbody>${rows(kind, list)}</tbody></table>
		<button type="button" class="nc-add" data-add="${kind}"><i class="fa-solid fa-plus"></i> Add</button>`;
	return DialogV2.wait({
		window: { title: "Night City Atlas: pin types, gangs & corps, crews", icon: "fa-solid fa-gear" },
		classes: ["night-city-cpr-dialog"],
		position: { width: 560, height: 680 },
		content: `<div class="nc-config">
			<p class="hint">Icons use Font Awesome class names, e.g. <code>fa-solid fa-skull</code> (see fontawesome.com/icons).</p>
			${table("pinTypes", "Pin types", ["Name", "Icon", "", "Colour"], config.pinTypes)}
			${table("factions", "Gangs & corps", ["Name", "Colour"], config.factions)}
			${table("clans", "Crews / cells (optional sub-groups inside a faction's turf)", ["Name", "Colour"], config.clans)}
		</div>`,
		render: (event, dialog) => {
			const root = (dialog ?? event?.target)?.element ?? document;
			root.querySelector(".nc-config")?.closest(".window-content")?.style.setProperty("overflow-y", "auto");
			root.addEventListener("click", (ev) => {
				const add = ev.target.closest("[data-add]");
				if (add) root.querySelector(`table[data-table="${add.dataset.add}"] tbody`).insertAdjacentHTML("beforeend", row(add.dataset.add));
				const rm = ev.target.closest("[data-remove]");
				if (rm) rm.closest("tr").remove();
			});
			root.addEventListener("input", (ev) => {
				if (ev.target.name === "icon") ev.target.closest("tr").querySelector("[data-preview]").className = ev.target.value;
			});
		},
		buttons: [
			{
				action: "save", label: "Save", icon: "fa-solid fa-check", default: true,
				callback: (event, button) => {
					const root = button.form;
					const read = (kind) => {
						const used = new Set();
						return [...root.querySelectorAll(`tr[data-row="${kind}"]`)].map((tr) => {
							const get = (n) => tr.querySelector(`[name="${n}"]`)?.value?.trim() ?? "";
							const name = get("name");
							if (!name) return null;
							let id = get("id") || slug(name);
							while (used.has(id)) id = `${id}-${foundry.utils.randomID(4).toLowerCase()}`;
							used.add(id);
							const out = { id, name, color: get("color") || "#9ca3af" };
							if (kind === "pinTypes") out.icon = get("icon") || "fa-solid fa-location-dot";
							return out;
						}).filter(Boolean);
					};
					return { pinTypes: read("pinTypes"), factions: read("factions"), clans: read("clans") };
				}
			},
			{ action: "cancel", label: "Cancel", icon: "fa-solid fa-xmark", callback: () => null }
		],
		rejectClose: false
	});
}
