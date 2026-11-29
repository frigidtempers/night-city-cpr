/**
 * 3D Night City for MapLibre: every building box, raised roads, the NCART track and a few landmarks,
 * drawn with plain WebGL in a custom layer (no extra libraries).
 *
 * Data (from the era's "3d" folder in the data folder, see export notes in README):
 *   buildings.bin  "NCB1", n, x0, y0, xyRes, zRes, hRes, zOffset, then n × 16-byte boxes
 *   *.bin meshes   "NCM1", nVerts, nTris, float32 xyz (metres; z above ground), uint32 indices
 * Coordinates are game metres; the map's mercator is 0.5 + x / C, 0.5 − y / C (C = earth circumference).
 */

const C = 40075016.686;

const BOX_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;      // unit cube corner (-1..1)
layout(location=1) in vec3 aNormal;
layout(location=2) in vec3 iCenter;   // metres relative to origin
layout(location=3) in vec4 iQuat;
layout(location=4) in vec3 iHalf;
uniform mat4 uMatrix;
uniform float uScaleZ;
out vec3 vNormal;
out vec3 vLocal;
flat out vec3 vHalf;
vec3 rot(vec4 q, vec3 v) { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
void main() {
	vec3 local = aPos * iHalf;
	vec3 p = iCenter + rot(iQuat, local);
	p.z *= uScaleZ;
	vNormal = rot(iQuat, aNormal);
	vLocal = local;
	vHalf = iHalf;
	gl_Position = uMatrix * vec4(p, 1.0);
}`;

const BOX_FS = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec3 vLocal;
flat in vec3 vHalf;
uniform vec3 uColor;
uniform vec3 uEdge;
uniform float uOpacity;
uniform float uEdgeOn;
out vec4 frag;
void main() {
	// Lambert lighting with two lights, like Atlasforge's scene (one from the south, one from the north)
	vec3 n = normalize(vNormal);
	float l = 0.38 + 0.42 * max(dot(n, normalize(vec3(0.0, -0.57, 0.82))), 0.0) + 0.30 * max(dot(n, normalize(vec3(0.0, 0.57, 0.82))), 0.0);
	vec3 c = uColor * l;
	// thin, antialiased edges along each box's outline (the game map's crisp look)
	if (uEdgeOn > 0.5) {
		vec3 d = vHalf - abs(vLocal);              // distance (m) to each pair of faces
		vec3 w = fwidth(vLocal) * 1.1;
		vec3 e = 1.0 - smoothstep(vec3(0.0), w, d);
		// on a face one component is ~1; an edge is where a second one is too
		float s = e.x + e.y + e.z - max(e.x, max(e.y, e.z));
		c = mix(c, uEdge, clamp(s, 0.0, 1.0) * 0.55);
	}
	frag = vec4(c, uOpacity);
}`;

const MESH_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
uniform mat4 uMatrix;
uniform float uScaleZ;
uniform vec3 uOffset;
out float vZ;
void main() {
	vec3 p = aPos - uOffset;
	vZ = aPos.z;
	p.z *= uScaleZ;
	gl_Position = uMatrix * vec4(p, 1.0);
}`;

const MESH_FS = `#version 300 es
precision highp float;
in float vZ;
uniform vec4 uColor;
uniform float uMinZ;
out vec4 frag;
void main() {
	float a = uColor.a * smoothstep(uMinZ - 2.0, uMinZ + 2.0, vZ);
	if (a < 0.01) discard;
	frag = vec4(uColor.rgb, a);
}`;

// unit cube: 6 faces × 4 corners with normals
function cubeGeometry() {
	const faces = [
		[[0, 0, 1], [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]],
		[[0, 0, -1], [[-1, 1, -1], [1, 1, -1], [1, -1, -1], [-1, -1, -1]]],
		[[1, 0, 0], [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]]],
		[[-1, 0, 0], [[-1, 1, -1], [-1, -1, -1], [-1, -1, 1], [-1, 1, 1]]],
		[[0, 1, 0], [[1, 1, -1], [-1, 1, -1], [-1, 1, 1], [1, 1, 1]]],
		[[0, -1, 0], [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]]]
	];
	const v = [], idx = [];
	faces.forEach(([n, corners], f) => {
		for (const c of corners) v.push(...c, ...n);
		const b = f * 4;
		idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
	});
	return { verts: new Float32Array(v), idx: new Uint16Array(idx) };
}

function compile(gl, vs, fs) {
	const sh = (type, src) => {
		const s = gl.createShader(type);
		gl.shaderSource(s, src);
		gl.compileShader(s);
		if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
		return s;
	};
	const p = gl.createProgram();
	gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
	gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
	gl.linkProgram(p);
	if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
	const u = {};
	for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
		const name = gl.getActiveUniform(p, i).name;
		u[name] = gl.getUniformLocation(p, name);
	}
	return { p, u };
}

const hex = (h) => { const n = parseInt(String(h).replace("#", ""), 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };

function parseBuildings(buf, origin) {
	const dv = new DataView(buf);
	if (String.fromCharCode(...new Uint8Array(buf, 0, 4)) === "NCB2") {
		const n = dv.getUint32(4, true);
		const centre = new Float32Array(n * 3), quat = new Float32Array(n * 4), half = new Float32Array(n * 3);
		for (let i = 0; i < n; i++) {
			const o = 8 + i * 32;
			centre[3 * i] = dv.getFloat32(o, true) - origin[0];
			centre[3 * i + 1] = dv.getFloat32(o + 4, true) - origin[1];
			centre[3 * i + 2] = dv.getFloat32(o + 8, true);
			let q = [0, 1, 2, 3].map((k) => dv.getInt16(o + 12 + 2 * k, true) / 32767);
			const L = Math.hypot(...q) || 1;
			quat.set(q.map((v) => v / L), 4 * i);
			for (let k = 0; k < 3; k++) half[3 * i + k] = dv.getFloat32(o + 20 + 4 * k, true);
		}
		return { n, centre, quat, half };
	}
	if (String.fromCharCode(...new Uint8Array(buf, 0, 4)) !== "NCB1") throw new Error("not a buildings file");
	const n = dv.getUint32(4, true);
	const [x0, y0, xr, zr, hr, zoff] = [0, 1, 2, 3, 4, 5].map((i) => dv.getFloat32(8 + i * 4, true));
	const base = 32;
	const centre = new Float32Array(n * 3), quat = new Float32Array(n * 4), half = new Float32Array(n * 3);
	for (let i = 0; i < n; i++) {
		const o = base + i * 16;
		centre[3 * i] = x0 + dv.getUint16(o, true) * xr - origin[0];
		centre[3 * i + 1] = y0 + dv.getUint16(o + 2, true) * xr - origin[1];
		centre[3 * i + 2] = dv.getUint16(o + 4, true) * zr - zoff;
		let q = [dv.getInt8(o + 6), dv.getInt8(o + 7), dv.getInt8(o + 8), dv.getInt8(o + 9)];
		const L = Math.hypot(...q) || 1;
		q = q.map((v) => v / L);
		quat.set(q, 4 * i);
		half[3 * i] = dv.getUint16(o + 10, true) * hr;
		half[3 * i + 1] = dv.getUint16(o + 12, true) * hr;
		half[3 * i + 2] = dv.getUint16(o + 14, true) * hr;
	}
	return { n, centre, quat, half };
}

function parseMesh(buf) {
	const dv = new DataView(buf);
	if (String.fromCharCode(...new Uint8Array(buf, 0, 4)) !== "NCM1") throw new Error("not a mesh file");
	const nv = dv.getUint32(4, true), nt = dv.getUint32(8, true);
	return { verts: new Float32Array(buf.slice(12, 12 + nv * 12)), idx: new Uint32Array(buf.slice(12 + nv * 12, 12 + nv * 12 + nt * 12)) };
}

/**
 * @param {object} opts
 *   baseUrl  folder with the .bin files
 *   meshes   [{ file, color, opacity, minZ }]  (minZ: only draw parts at least this high above ground)
 *   colors   { building, buildingTop }
 */
export class City3DLayer {
	constructor(id, opts) {
		this.id = id;
		this.type = "custom";
		this.renderingMode = "3d";
		this.opts = opts;
		this.origin = opts.origin ?? [-1300, 300];
		this.ready = false;
		this.scaleZ = 1;
		this.opacity = 0;
		this.target = 1;
	}

	async onAdd(map, gl) {
		this.map = map;
		this.gl = gl;
		if (!(gl instanceof WebGL2RenderingContext)) { console.warn("Night City Atlas | 3D needs WebGL 2."); return; }
		this.box = compile(gl, BOX_VS, BOX_FS);
		this.mesh = compile(gl, MESH_VS, MESH_FS);
		const get = (f) => fetch(`${this.opts.baseUrl}/${f}`).then((r) => { if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`); return r.arrayBuffer(); });
		try {
			const b = parseBuildings(await get("buildings.bin"), this.origin);
			this._setupBoxes(b);
			this.meshes = [];
			for (const m of this.opts.meshes ?? []) {
				try { this.meshes.push({ ...m, ...this._setupMesh(parseMesh(await get(m.file))) }); }
				catch (err) { console.warn(`Night City Atlas | 3D: ${m.file}`, err); }
			}
			this.ready = true;
			map.triggerRepaint();
		} catch (err) {
			console.warn("Night City Atlas | Couldn't load the 3D city:", err);
		}
	}

	_setupBoxes(b) {
		const gl = this.gl, cube = cubeGeometry();
		this.boxVao = gl.createVertexArray();
		gl.bindVertexArray(this.boxVao);
		const buf = (data, target = gl.ARRAY_BUFFER) => { const x = gl.createBuffer(); gl.bindBuffer(target, x); gl.bufferData(target, data, gl.STATIC_DRAW); return x; };
		buf(cube.verts);
		gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
		gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
		const inst = (loc, data, size) => { buf(data); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0); gl.vertexAttribDivisor(loc, 1); };
		inst(2, b.centre, 3); inst(3, b.quat, 4); inst(4, b.half, 3);
		buf(cube.idx, gl.ELEMENT_ARRAY_BUFFER);
		gl.bindVertexArray(null);
		this.boxCount = b.n;
		this.boxIdx = cube.idx.length;
	}

	_setupMesh(m) {
		const gl = this.gl;
		const vao = gl.createVertexArray();
		gl.bindVertexArray(vao);
		const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, m.verts, gl.STATIC_DRAW);
		gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
		const ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, m.idx, gl.STATIC_DRAW);
		gl.bindVertexArray(null);
		return { vao, count: m.idx.length };
	}

	/** Fade the city in or out (0..1); it also grows out of the ground. */
	setVisible(on) {
		this.target = on ? 1 : 0;
		this.map?.triggerRepaint();
	}

	render(gl, args) {
		if (!this.ready) return;
		// ease opacity / height
		const step = 0.08;
		if (Math.abs(this.opacity - this.target) > 0.001) {
			this.opacity += Math.sign(this.target - this.opacity) * Math.min(step, Math.abs(this.target - this.opacity));
			this.map.triggerRepaint();
		}
		if (this.opacity <= 0.001) return;
		const pitch = this.map.getPitch();
		if (pitch < 4) return;                        // looking straight down: the flat map already shows the buildings
		const grow = Math.min(1, pitch / 35);          // flat when looking straight down
		this.scaleZ = Math.max(0.02, grow) * this.opacity;
		const proj = args?.defaultProjectionData?.mainMatrix ?? args;
		// world (game metres from origin) -> mercator -> clip; built in float64 then handed over
		const s = 1 / C;
		const ox = 0.5 + this.origin[0] * s, oy = 0.5 - this.origin[1] * s;
		const M = new Float64Array(16);
		const P = proj;
		// model = translate(ox, oy, 0) * scale(s, -s, s)
		for (let r = 0; r < 4; r++) {
			M[r] = P[r] * s;                     // col 0
			M[4 + r] = -P[4 + r] * s;            // col 1
			M[8 + r] = P[8 + r] * s;             // col 2
			M[12 + r] = P[r] * ox + P[4 + r] * oy + P[12 + r];
		}
		const mat = new Float32Array(M);
		const colors = this.opts.colors ?? {};
		gl.enable(gl.DEPTH_TEST);
		gl.depthFunc(gl.LEQUAL);
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
		gl.enable(gl.CULL_FACE);
		gl.cullFace(gl.BACK);

		// raised roads and track first, then buildings
		gl.useProgram(this.mesh.p);
		gl.uniformMatrix4fv(this.mesh.u.uMatrix, false, mat);
		gl.uniform1f(this.mesh.u.uScaleZ, this.scaleZ);
		gl.uniform3f(this.mesh.u.uOffset, this.origin[0], this.origin[1], 0);
		gl.disable(gl.CULL_FACE);
		gl.depthMask(false);
		for (const m of this.meshes) {
			gl.uniform4f(this.mesh.u.uColor, ...hex(m.color), (m.opacity ?? 0.6) * this.opacity);
			gl.uniform1f(this.mesh.u.uMinZ, m.minZ ?? -1e9);
			gl.bindVertexArray(m.vao);
			gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0);
		}
		gl.depthMask(true);
		gl.enable(gl.CULL_FACE);

		gl.useProgram(this.box.p);
		gl.uniformMatrix4fv(this.box.u.uMatrix, false, mat);
		gl.uniform1f(this.box.u.uScaleZ, this.scaleZ);
		gl.uniform3f(this.box.u.uColor, ...hex(colors.building ?? "#ba1c1f"));
		gl.uniform3f(this.box.u.uEdge, ...hex(colors.edge ?? "#ff6b5e"));
		gl.uniform1f(this.box.u.uEdgeOn, this.opts.edges ? 1 : 0);
		gl.uniform1f(this.box.u.uOpacity, (this.opts.opacity ?? 0.95) * this.opacity);
		gl.bindVertexArray(this.boxVao);
		gl.drawElementsInstanced(gl.TRIANGLES, this.boxIdx, gl.UNSIGNED_SHORT, 0, this.boxCount);
		gl.bindVertexArray(null);
		gl.disable(gl.CULL_FACE);
	}

	onRemove() {
		this.ready = false;
	}
}
