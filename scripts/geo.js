/** Small geometry helpers (no dependencies). Coordinates are [lng, lat]. */

const R = 6371008.8; // mean Earth radius, metres
const rad = (d) => (d * Math.PI) / 180;

/** Great-circle distance between two points, in metres. */
export function haversine(a, b) {
	const dLat = rad(b[1] - a[1]);
	const dLng = rad(b[0] - a[0]);
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
	return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Total length of a line, in metres. */
export function lineLength(coords) {
	let total = 0;
	for (let i = 1; i < coords.length; i++) total += haversine(coords[i - 1], coords[i]);
	return total;
}

/** Visual centre of a polygon ring (area-weighted centroid; falls back to the average). */
export function centroid(ring) {
	const pts = ring.length > 1 && ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1] ? ring.slice(0, -1) : ring;
	let a = 0, x = 0, y = 0;
	for (let i = 0; i < pts.length; i++) {
		const [x1, y1] = pts[i];
		const [x2, y2] = pts[(i + 1) % pts.length];
		const f = x1 * y2 - x2 * y1;
		a += f;
		x += (x1 + x2) * f;
		y += (y1 + y2) * f;
	}
	if (Math.abs(a) < 1e-12) {
		const n = pts.length || 1;
		return [pts.reduce((s, p) => s + p[0], 0) / n, pts.reduce((s, p) => s + p[1], 0) / n];
	}
	return [x / (3 * a), y / (3 * a)];
}

/** Close a ring (first point repeated at the end), as GeoJSON polygons require. */
export function closeRing(points) {
	if (!points.length) return [];
	const first = points[0];
	const last = points.at(-1);
	return first[0] === last[0] && first[1] === last[1] ? points.slice() : [...points, first];
}

/** "1.4 mi" / "2.3 km" / "350 ft" / "120 m" */
export function formatDistance(metres, units = "imperial") {
	if (units === "metric") return metres < 1000 ? `${Math.round(metres)} m` : `${(metres / 1000).toFixed(metres < 10000 ? 2 : 1)} km`;
	const feet = metres * 3.28084;
	return feet < 1000 ? `${Math.round(feet)} ft` : `${(metres / 1609.344).toFixed(metres < 16093 ? 2 : 1)} mi`;
}

/** "12 min" / "1 h 05 min" */
export function formatDuration(seconds) {
	if (!Number.isFinite(seconds)) return "—";
	if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
	const mins = Math.max(1, Math.round(seconds / 60));
	if (mins < 60) return `${mins} min`;
	return `${Math.floor(mins / 60)} h ${String(mins % 60).padStart(2, "0")} min`;
}

/**
 * Travel times (seconds) for a distance, from speeds in km/h.
 * Defaults follow Cyberpunk RED's narrative movement: walking 4 km/h, running 11 km/h;
 * car (city traffic) and AV speeds come from the module settings.
 */
export function travelTimes(metres, speeds = { walk: 4, run: 11, car: 40, av: 320 }) {
	const t = (kmh) => (kmh > 0 ? (metres / (kmh * 1000)) * 3600 : Infinity);
	return { walk: t(speeds.walk), run: t(speeds.run), car: t(speeds.car), av: t(speeds.av), drive: t(speeds.car) };
}

/** Point in a GeoJSON Polygon / MultiPolygon (even-odd rule, holes respected). */
export function pointInGeometry(pt, geom) {
	const inRing = (ring) => {
		let inside = false;
		for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
			const [xi, yi] = ring[i], [xj, yj] = ring[j];
			if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
		}
		return inside;
	};
	const inPoly = (poly) => inRing(poly[0]) && !poly.slice(1).some(inRing);
	if (!geom) return false;
	if (geom.type === "Polygon") return inPoly(geom.coordinates);
	if (geom.type === "MultiPolygon") return geom.coordinates.some(inPoly);
	return false;
}

/** Bounding box [[minLng, minLat], [maxLng, maxLat]] of a list of points. */
export function bbox(coords) {
	let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
	for (const [x, y] of coords) {
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
	}
	return [[minX, minY], [maxX, maxY]];
}
