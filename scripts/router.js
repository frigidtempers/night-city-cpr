/**
 * Offline street routing for the Night City Atlas.
 *
 * The data folder can ship a street graph per era (`streets.json`):
 *   { format: "night-city-cpr-streets", version: 1, classes: ["street", "major", "side"],
 *     nodes: [lng, lat, lng, lat, ...],
 *     edges: [[a, b, metres, classIndex, [lng, lat, ...between a and b]], ...] }
 *
 * StreetRouter snaps points to the nearest street, runs A* between them and returns the line to draw,
 * plus how many metres of it run on ordinary streets and on major roads, so car times can use a
 * faster speed on major roads. Walking and running use distance only. NCART is not a travel option.
 */

const DEG = 1 / 111320; // degrees per metre (the map is flat around 0,0)
/** A point snaps to a through street instead of a side piece unless the side piece is this many metres closer. */
const SIDE_SLACK = 30;
const metres = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) / DEG;

class Heap {
	constructor() { this.k = []; this.v = []; }
	get size() { return this.k.length; }
	push(key, val) {
		const k = this.k, v = this.v;
		let i = k.length;
		k.push(key); v.push(val);
		while (i > 0) {
			const p = (i - 1) >> 1;
			if (k[p] <= key) break;
			k[i] = k[p]; v[i] = v[p]; i = p;
		}
		k[i] = key; v[i] = val;
	}
	pop() {
		const k = this.k, v = this.v;
		const top = v[0], lastK = k.pop(), lastV = v.pop();
		const n = k.length;
		if (n) {
			let i = 0;
			while (true) {
				let c = 2 * i + 1;
				if (c >= n) break;
				if (c + 1 < n && k[c + 1] < k[c]) c++;
				if (k[c] >= lastK) break;
				k[i] = k[c]; v[i] = v[c]; i = c;
			}
			k[i] = lastK; v[i] = lastV;
		}
		return top;
	}
}

export class StreetRouter {
	constructor(json) {
		if (json?.format !== "night-city-cpr-streets") throw new Error("not a street graph");
		this.nodes = Float64Array.from(json.nodes);
		this.edges = json.edges.map(([a, b, len, cls, mid]) => {
			const line = [[this.nodes[2 * a], this.nodes[2 * a + 1]]];
			for (let i = 0; i < (mid?.length ?? 0); i += 2) line.push([mid[i], mid[i + 1]]);
			line.push([this.nodes[2 * b], this.nodes[2 * b + 1]]);
			// cumulative metres along the line, scaled so the end matches the stored length
			const cum = [0];
			for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + metres(line[i - 1], line[i]));
			const k = cum.at(-1) > 0 ? len / cum.at(-1) : 1;
			return { a, b, len, cls: cls | 0, line, cum: cum.map((c) => c * k) };
		});
		this.baseNodes = this.nodes;
		this.baseEnds = this.edges.map((e) => [e.a, e.b]);
		this._blockKey = "";
		this._buildAdj();
		// grid of segments for snapping
		this.cell = 120 * DEG;
		this.grid = new Map();
		this.edges.forEach((e, ei) => {
			for (let s = 0; s < e.line.length - 1; s++) {
				const [p, q] = [e.line[s], e.line[s + 1]];
				const x0 = Math.floor(Math.min(p[0], q[0]) / this.cell), x1 = Math.floor(Math.max(p[0], q[0]) / this.cell);
				const y0 = Math.floor(Math.min(p[1], q[1]) / this.cell), y1 = Math.floor(Math.max(p[1], q[1]) / this.cell);
				for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
					const key = `${x},${y}`;
					if (!this.grid.has(key)) this.grid.set(key, []);
					this.grid.get(key).push(ei, s);
				}
			}
		});
	}

	_buildAdj() {
		this.nodeCount = this.nodes.length / 2;
		this.adj = Array.from({ length: this.nodeCount }, () => []);
		this.edges.forEach((e, i) => { this.adj[e.a].push(i); if (e.b !== e.a) this.adj[e.b].push(i); });
	}

	/**
	 * Overpasses: at each marked crossing, roads only carry straight on (no turning onto the road
	 * underneath). The junction is split into one junction per straight-through pair of roads.
	 * @param {Array<[number,number]>} points  marked crossings (lng, lat)
	 */
	applyBlocks(points = [], radius = 25) {
		const key = JSON.stringify(points);
		if (key === this._blockKey) return;
		this._blockKey = key;
		this.nodes = this.baseNodes;
		this.edges.forEach((e, i) => { [e.a, e.b] = this.baseEnds[i]; });
		this._buildAdj();
		if (!points.length) return;
		const extra = [];
		let next = this.nodeCount;
		const node = (n) => [this.baseNodes[2 * n], this.baseNodes[2 * n + 1]];
		// direction leaving the junction along a road, about 35 m out (following the straightest way past short pieces)
		const dirOut = (e, end) => {
			const pts = end === "a" ? [...e.line] : [...e.line].reverse();
			let far = end === "a" ? e.b : e.a, cur = e, len = e.len;
			for (let k = 0; k < 4 && len < 35; k++) {
				const last = pts.at(-1), prev = pts.at(-2);
				const v0 = [last[0] - prev[0], last[1] - prev[1]];
				let best = null;
				for (const ei of this.adj[far]) {
					const f = this.edges[ei];
					if (f === cur) continue;
					const line = f.a === far ? f.line : [...f.line].reverse();
					const v1 = [line[1][0] - line[0][0], line[1][1] - line[0][1]];
					const c = (v0[0] * v1[0] + v0[1] * v1[1]) / ((Math.hypot(...v0) * Math.hypot(...v1)) || 1);
					if (!best || c > best.c) best = { c, f, line, far: f.a === far ? f.b : f.a };
				}
				if (!best || best.c < 0.5) break;
				pts.push(...best.line.slice(1)); len += best.f.len; cur = best.f; far = best.far;
			}
			let d = 0, i = 1;
			while (i < pts.length - 1 && d + metres(pts[i - 1], pts[i]) < 35) { d += metres(pts[i - 1], pts[i]); i++; }
			const v = [pts[i][0] - pts[0][0], pts[i][1] - pts[0][1]];
			const L = Math.hypot(v[0], v[1]) || 1;
			return [v[0] / L, v[1] / L];
		};
		const done = new Set();
		for (const pt of points) {
			// the crossing may be drawn as a few junctions close together: treat them as one
			const cluster = new Set();
			for (let n = 0; n < this.nodeCount; n++) if (!done.has(n) && metres(node(n), pt) <= radius) cluster.add(n);
			if (!cluster.size) continue;
			const ends = [], inner = [];
			for (const n of cluster) for (const ei of this.adj[n]) {
				const e = this.edges[ei];
				if (cluster.has(e.a) && cluster.has(e.b)) { if (!inner.includes(ei)) inner.push(ei); continue; }
				// short dead-end stubs are drawing noise at the crossing: leave them out
				const far = e.a === n ? e.b : e.a;
				if (e.len < 35 && this.adj[far].length === 1) { if (!inner.includes(ei)) inner.push(ei); continue; }
				if (e.a === n) ends.push({ ei, end: "a", d: dirOut(e, "a"), n });
				if (e.b === n) ends.push({ ei, end: "b", d: dirOut(e, "b"), n });
			}
			if (ends.length < 3) continue;
			cluster.forEach((n) => done.add(n));
			// pair the most opposite directions first
			const pairs = [];
			for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) pairs.push([ends[i].d[0] * ends[j].d[0] + ends[i].d[1] * ends[j].d[1], i, j]);
			pairs.sort((x, y) => x[0] - y[0]);

			const used = new Set();
			const groups = [];
			for (const [c, i, j] of pairs) {
				if (c > -0.75 || used.has(i) || used.has(j)) continue;
				used.add(i); used.add(j); groups.push([ends[i], ends[j]]);
			}
			ends.forEach((e, i) => { if (!used.has(i)) groups.push([e]); });
			for (const g of groups) {
				const id = next++;
				extra.push(...node(g[0].n));
				for (const { ei, end } of g) this.edges[ei][end] = id;
			}
			// little links inside the crossing are no longer used
			for (const ei of inner) { const id = next++; extra.push(...node(this.edges[ei].a)); this.edges[ei].a = id; this.edges[ei].b = id; }
		}
		if (extra.length) {
			const all = new Float64Array(this.baseNodes.length + extra.length);
			all.set(this.baseNodes); all.set(extra, this.baseNodes.length);
			this.nodes = all;
		}
		this._buildAdj();
	}

	/** Nearest point on any street: { edge, seg, along (metres from the edge's start), point, dist (metres) }. */
	snap(pt, maxMetres = 2500) {
		const cx = Math.floor(pt[0] / this.cell), cy = Math.floor(pt[1] / this.cell);
		let best = null, main = null;
		const maxR = Math.ceil((maxMetres * DEG) / this.cell);
		for (let r = 0; r <= maxR; r++) {
			for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) {
				if (r && Math.abs(x - cx) !== r && Math.abs(y - cy) !== r) continue;
				const list = this.grid.get(`${x},${y}`);
				if (!list) continue;
				for (let i = 0; i < list.length; i += 2) {
					const e = this.edges[list[i]], s = list[i + 1];
					const p = e.line[s], q = e.line[s + 1];
					const dx = q[0] - p[0], dy = q[1] - p[1], L2 = dx * dx + dy * dy;
					const t = L2 ? Math.max(0, Math.min(1, ((pt[0] - p[0]) * dx + (pt[1] - p[1]) * dy) / L2)) : 0;
					const proj = [p[0] + t * dx, p[1] + t * dy];
					const d = metres(pt, proj);
					const hit = { edge: list[i], seg: s, t, point: proj, dist: d, along: e.cum[s] + t * (e.cum[s + 1] - e.cum[s]) };
					if (!best || d < best.dist) best = hit;
					if (e.cls !== 2 && (!main || d < main.dist)) main = hit;
				}
			}
			// anything in a further ring is at least (r * cell) away
			const want = main ?? (best ? { dist: best.dist + SIDE_SLACK } : null);
			if (want && want.dist < r * this.cell / DEG) break;
		}
		// Side pieces (parking loops, short dead ends) only win when they're clearly closer
		return main && best && main.dist <= best.dist + SIDE_SLACK ? main : best;
	}

	/** Part of an edge's line between two distances along it (either order). */
	_slice(e, from, to) {
		const rev = from > to;
		const [lo, hi] = rev ? [to, from] : [from, to];
		const at = (d) => {
			let s = 0;
			while (s < e.cum.length - 2 && e.cum[s + 1] < d) s++;
			const span = e.cum[s + 1] - e.cum[s];
			const t = span > 0 ? Math.max(0, Math.min(1, (d - e.cum[s]) / span)) : 0;
			const p = e.line[s], q = e.line[s + 1];
			return { s, pt: [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])] };
		};
		const A = at(lo), B = at(hi);
		const out = [A.pt];
		for (let i = A.s + 1; i <= B.s; i++) out.push(e.line[i]);
		out.push(B.pt);
		return rev ? out.reverse() : out;
	}

	/**
	 * Route through the given points along the streets.
	 * @param {Array<[number,number]>} points  waypoints (lng, lat)
	 * @param {object} opts  { travel: "car" | "foot", speeds: { car, major } (km/h) }
	 * @returns {{coords, metres, street, major, offroad, legs}|null}
	 */
	route(points, { travel = "car", speeds = {} } = {}) {
		if (!points || points.length < 2) return null;
		const car = Math.max(1, Number(speeds.car) || 40);
		const major = Math.max(car, Number(speeds.major) || car * 1.75);
		// cost per metre: time for cars (major roads faster), distance on foot
		const costOf = travel === "car" ? (cls) => (cls === 1 ? 1 / major : 1 / car) : () => 1;
		const res = { coords: [], metres: 0, street: 0, major: 0, offroad: 0, legs: [] };
		for (let i = 0; i < points.length - 1; i++) {
			const leg = this._leg(points[i], points[i + 1], costOf);
			if (!leg) return null;
			res.coords.push(...(res.coords.length ? leg.coords.slice(1) : leg.coords));
			for (const k of ["metres", "street", "major", "offroad"]) res[k] += leg[k];
			res.legs.push(leg);
		}
		return res;
	}

	_leg(p, q, costOf) {
		const S = this.snap(p), T = this.snap(q);
		if (!S || !T) return null;
		const es = this.edges[S.edge], et = this.edges[T.edge];
		const N = this.nodeCount, START = N, GOAL = N + 1;
		const dist = new Map(), prev = new Map();
		const heap = new Heap();
		const goalPt = T.point;
		// admissible heuristic: straight line at the cheapest cost per metre
		const minCost = Math.min(costOf(0), costOf(1));
		const h = (n) => n === GOAL ? 0 : metres([this.nodes[2 * n], this.nodes[2 * n + 1]], goalPt) * minCost;
		const relax = (n, d, from) => {
			if (d < (dist.get(n) ?? Infinity)) { dist.set(n, d); prev.set(n, from); heap.push(d + h(n), n); }
		};
		// leave the start edge towards either end
		relax(es.a, S.along * costOf(es.cls), { node: START, edge: S.edge, kind: "start" });
		relax(es.b, (es.len - S.along) * costOf(es.cls), { node: START, edge: S.edge, kind: "start" });
		// both points on the same edge: go straight along it
		if (S.edge === T.edge) relax(GOAL, Math.abs(S.along - T.along) * costOf(es.cls), { node: START, edge: S.edge, kind: "direct" });
		const done = new Set();
		while (heap.size) {
			const u = heap.pop();
			if (done.has(u)) continue;
			done.add(u);
			if (u === GOAL) break;
			const du = dist.get(u);
			if (u === et.a) relax(GOAL, du + T.along * costOf(et.cls), { node: u, edge: T.edge, kind: "end" });
			if (u === et.b) relax(GOAL, du + (et.len - T.along) * costOf(et.cls), { node: u, edge: T.edge, kind: "end" });
			for (const ei of this.adj[u]) {
				const e = this.edges[ei];
				const v = e.a === u ? e.b : e.a;
				if (done.has(v)) continue;
				relax(v, du + e.len * costOf(e.cls), { node: u, edge: ei, kind: "edge" });
			}
		}
		if (!prev.has(GOAL)) return null;
		// walk back
		const steps = [];
		for (let n = GOAL; n !== START;) { const st = prev.get(n); steps.push({ ...st, to: n }); n = st.node; }
		steps.reverse();
		const line = [p];
		let street = 0, major = 0;
		const add = (pts, m, cls) => { line.push(...pts); if (cls === 1) major += m; else street += m; };
		for (const st of steps) {
			const e = this.edges[st.edge];
			if (st.kind === "direct") add(this._slice(e, S.along, T.along), Math.abs(S.along - T.along), e.cls);
			else if (st.kind === "start") { const end = st.to === e.a ? 0 : e.len; add(this._slice(e, S.along, end), Math.abs(S.along - end), e.cls); }
			else if (st.kind === "end") { const from = st.node === e.a ? 0 : e.len; add(this._slice(e, from, T.along), Math.abs(T.along - from), e.cls); }
			else { const fwd = st.node === e.a; add(fwd ? e.line : [...e.line].reverse(), e.len, e.cls); }
		}
		line.push(q);
		// drop repeated points
		const coords = line.filter((c, i) => i === 0 || metres(c, line[i - 1]) > 0.3);
		const offroad = S.dist + T.dist;
		return { coords, street, major, offroad, metres: street + major + offroad, snapStart: S.dist, snapEnd: T.dist };
	}
}

/** Travel times (seconds) for a street route: walk/run by distance, car with faster major roads, AV straight. */
export function streetTimes({ street = 0, major = 0, offroad = 0 }, straightMetres, speeds = {}) {
	const t = (m, kmh) => (kmh > 0 ? (m / (kmh * 1000)) * 3600 : Infinity);
	const total = street + major + offroad;
	const car = Number(speeds.car) || 40;
	const maj = Math.max(car, Number(speeds.major) || car * 1.75);
	return {
		walk: t(total, speeds.walk || 4),
		run: t(total, speeds.run || 11),
		car: t(street + offroad, car) + t(major, maj),
		av: t(straightMetres, speeds.av || 320)
	};
}
