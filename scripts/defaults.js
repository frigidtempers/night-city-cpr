/** Starting lists for a new world. Everything here is editable in the Atlas settings. */

export const ERAS = ["2045", "2077"];

export const DEFAULT_PIN_TYPES = [
	{ id: "fixer", name: "Fixer", icon: "fa-solid fa-handshake", color: "#facc15" },
	{ id: "ripperdoc", name: "Ripperdoc / Clinic", icon: "fa-solid fa-syringe", color: "#22d3ee" },
	{ id: "club", name: "Bar / Club", icon: "fa-solid fa-martini-glass-citrus", color: "#ec4899" },
	{ id: "market", name: "Night Market / Shop", icon: "fa-solid fa-store", color: "#a3e635" },
	{ id: "safehouse", name: "Safehouse / Crib", icon: "fa-solid fa-house-lock", color: "#60a5fa" },
	{ id: "corp", name: "Corp site", icon: "fa-solid fa-building", color: "#94a3b8" },
	{ id: "gang", name: "Gang hangout", icon: "fa-solid fa-users-viewfinder", color: "#f97316" },
	{ id: "gig", name: "Gig / Job", icon: "fa-solid fa-crosshairs", color: "#ef4444" },
	{ id: "danger", name: "Danger", icon: "fa-solid fa-skull-crossbones", color: "#dc2626" },
	{ id: "net", name: "NET access point", icon: "fa-solid fa-network-wired", color: "#c084fc" },
	{ id: "transit", name: "Transit", icon: "fa-solid fa-train-subway", color: "#0ea5e9" },
	{ id: "megabuilding", name: "Megabuilding", icon: "fa-solid fa-building-columns", color: "#d4a017" },
	{ id: "hotel", name: "Hotel / Motel / Camp", icon: "fa-solid fa-bed", color: "#ea6c1a" },
	{ id: "casino", name: "Brothel / Casino", icon: "fa-solid fa-dice", color: "#d946ef" },
	{ id: "housing", name: "Housing / Lodging", icon: "fa-solid fa-bed", color: "#fb923c" },
	{ id: "landmark", name: "Landmark", icon: "fa-solid fa-landmark", color: "#b832d1" },
	{ id: "poi", name: "Point of interest", icon: "fa-solid fa-location-dot", color: "#a3a3a3" }
];

/** Gangs and corps from both eras (rename, recolour or delete any of them in the settings). */
export const DEFAULT_FACTIONS = [
	{ id: "arasaka", name: "Arasaka", color: "#dc2626" },
	{ id: "militech", name: "Militech", color: "#65a30d" },
	{ id: "biotechnica", name: "Biotechnica", color: "#16a34a" },
	{ id: "kangtao", name: "Kang Tao", color: "#eab308" },
	{ id: "petrochem", name: "Petrochem", color: "#0891b2" },
	{ id: "netwatch", name: "NetWatch", color: "#2563eb" },
	{ id: "traumateam", name: "Trauma Team", color: "#f8fafc" },
	{ id: "ncpd", name: "NCPD / MAX-TAC", color: "#1d4ed8" },
	{ id: "maelstrom", name: "Maelstrom", color: "#b91c1c" },
	{ id: "tygerclaws", name: "Tyger Claws", color: "#10b981" },
	{ id: "valentinos", name: "Valentinos", color: "#f59e0b" },
	{ id: "sixthstreet", name: "6th Street", color: "#93c5fd" },
	{ id: "voodooboys", name: "Voodoo Boys", color: "#a855f7" },
	{ id: "animals", name: "Animals", color: "#78350f" },
	{ id: "mox", name: "The Mox", color: "#f472b6" },
	{ id: "bozos", name: "Bozos", color: "#fb7185" },
	{ id: "inquisitors", name: "Inquisitors", color: "#e5e7eb" },
	{ id: "ironsights", name: "Iron Sights", color: "#71717a" },
	{ id: "vampyres", name: "Philharmonic Vampyres", color: "#7f1d1d" },
	{ id: "piranhas", name: "Piranhas", color: "#06b6d4" },
	{ id: "primetime", name: "Prime-Time Players", color: "#d946ef" },
	{ id: "redchrome", name: "Red Chrome Legion", color: "#ef4444" },
	{ id: "nomads", name: "Nomads", color: "#ca8a04" },
	{ id: "barghest", name: "Barghest", color: "#a16207" },
	{ id: "aldecaldos", name: "Aldecaldos", color: "#eab308" },
	{ id: "wraiths", name: "Wraiths", color: "#64748b" },
	{ id: "contested", name: "Contested", color: "#6b7280" }
];

/** Optional sub-groups inside a faction's turf: crews, cells, divisions. Start empty. */
export const DEFAULT_CLANS = [];

/** Used until the data folder's manifest loads (or if it can't). */
export const FALLBACK_VIEW = {
	center: [0, 0],
	zoom: 14,
	pitch: 50,
	bearing: -15,
	bounds: [[-0.06, -0.05], [0.06, 0.05]]
};

/** Cyberpunk RED narrative speeds (core rules: walking and running); vehicles from the settings. */
export const DEFAULT_SPEEDS = { walk: 4, run: 11, car: 40, major: 70, av: 320 };

export function emptyData() {
	return {
		version: 1,
		pins: [],
		territories: [],
		routes: [],
		config: {
			pinTypes: structuredClone(DEFAULT_PIN_TYPES),
			factions: structuredClone(DEFAULT_FACTIONS),
			clans: structuredClone(DEFAULT_CLANS)
		}
	};
}

/** Does an item belong on the map in this era? Items with no era (or "both") show in every era. */
export function inEra(item, era) {
	return !item?.era || item.era === "both" || item.era === era;
}
