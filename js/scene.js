// Pulls what the tool needs out of a parsed crate file: stage settings, transforms,
// skeletons with their animation, skinned meshes and cameras.
//
// Matrices are Float64Array(16), row-major, row-vector convention like USD:
//   p' = p * M, translation lives in elements 12..14, and mul(a, b) means "a first, then b".

import { CrateFile, readUsdzEntries, SPEC_TYPE } from './usdc.js';

export const mat = {
  ident() { const m = new Float64Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m; },
  mul(a, b, out = new Float64Array(16)) {
    const r = out === a || out === b ? new Float64Array(16) : out;
    for (let i = 0; i < 4; i++) {
      const a0 = a[i * 4], a1 = a[i * 4 + 1], a2 = a[i * 4 + 2], a3 = a[i * 4 + 3];
      r[i * 4] = a0 * b[0] + a1 * b[4] + a2 * b[8] + a3 * b[12];
      r[i * 4 + 1] = a0 * b[1] + a1 * b[5] + a2 * b[9] + a3 * b[13];
      r[i * 4 + 2] = a0 * b[2] + a1 * b[6] + a2 * b[10] + a3 * b[14];
      r[i * 4 + 3] = a0 * b[3] + a1 * b[7] + a2 * b[11] + a3 * b[15];
    }
    if (r !== out) out.set(r);
    return out;
  },
  inv(m) {
    const o = new Float64Array(16);
    const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3], a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
    const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11], a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
    const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
    const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
    const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
    const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if (!det) return mat.ident();
    det = 1 / det;
    o[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det; o[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
    o[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det; o[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
    o[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det; o[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
    o[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det; o[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
    o[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det; o[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
    o[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det; o[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
    o[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det; o[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
    o[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det; o[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
    return o;
  },
  translate(x, y, z) { const m = mat.ident(); m[12] = x; m[13] = y; m[14] = z; return m; },
  scale(x, y, z) { const m = mat.ident(); m[0] = x; m[5] = y; m[10] = z; return m; },
  // rotation about a principal axis (0 = X, 1 = Y, 2 = Z), degrees
  rotAxis(axis, deg) {
    const m = mat.ident(), a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    const i = (axis + 1) % 3, j = (axis + 2) % 3;
    m[i * 4 + i] = c; m[i * 4 + j] = s; m[j * 4 + i] = -s; m[j * 4 + j] = c;
    return m;
  },
  // quaternion given as x, y, z, w
  fromQuat(x, y, z, w, out = mat.ident()) {
    const n = Math.hypot(x, y, z, w) || 1; x /= n; y /= n; z /= n; w /= n;
    out[0] = 1 - 2 * (y * y + z * z); out[1] = 2 * (x * y + w * z); out[2] = 2 * (x * z - w * y); out[3] = 0;
    out[4] = 2 * (x * y - w * z); out[5] = 1 - 2 * (x * x + z * z); out[6] = 2 * (y * z + w * x); out[7] = 0;
    out[8] = 2 * (x * z + w * y); out[9] = 2 * (y * z - w * x); out[10] = 1 - 2 * (x * x + y * y); out[11] = 0;
    out[12] = out[13] = out[14] = 0; out[15] = 1;
    return out;
  },
  point(m, x, y, z) {
    return [x * m[0] + y * m[4] + z * m[8] + m[12], x * m[1] + y * m[5] + z * m[9] + m[13], x * m[2] + y * m[6] + z * m[10] + m[14]];
  },
  dir(m, x, y, z) {
    return [x * m[0] + y * m[4] + z * m[8], x * m[1] + y * m[5] + z * m[9], x * m[2] + y * m[6] + z * m[10]];
  },
};

const ROT_ORDERS = { rotateXYZ: [0, 1, 2], rotateXZY: [0, 2, 1], rotateYXZ: [1, 0, 2], rotateYZX: [1, 2, 0], rotateZXY: [2, 0, 1], rotateZYX: [2, 1, 0] };

class Stage {
  constructor(crate, name) {
    this.crate = crate; this.name = name;
    this._samples = new Map();
    this._static = new Map();
    const c = crate;
    this.upAxis = c.field('/', 'upAxis') || 'Y';
    this.metersPerUnit = c.field('/', 'metersPerUnit') ?? 0.01;
    this.timeCodesPerSecond = c.field('/', 'timeCodesPerSecond') ?? c.field('/', 'framesPerSecond') ?? 24;
    this.framesPerSecond = c.field('/', 'framesPerSecond') ?? this.timeCodesPerSecond;
    this.startTimeCode = c.field('/', 'startTimeCode');
    this.endTimeCode = c.field('/', 'endTimeCode');
    this.defaultPrim = c.field('/', 'defaultPrim') || null;
  }

  // Attribute value at a time (linear between samples, held outside). Returns undefined if not authored.
  value(prim, name, time) {
    const key = prim + '.' + name;
    let s = this._samples.get(key);
    if (s === undefined) {
      const ts = this.crate.field(key, 'timeSamples');
      s = ts && ts.count ? { times: ts.times, ts, cache: new Array(ts.count) } : null;
      this._samples.set(key, s);
    }
    if (!s) return this.crate.field(key, 'default');
    const t = s.times, n = t.length;
    const at = (i) => s.cache[i] ?? (s.cache[i] = s.ts.get(i));
    if (time <= t[0]) return at(0);
    if (time >= t[n - 1]) return at(n - 1);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (t[mid] <= time) lo = mid; else hi = mid; }
    const a = at(lo), b = at(hi);
    if (t[lo] === time || typeof a !== 'object' || !a || !b || a.length !== b.length) return a;
    const u = (time - t[lo]) / (t[hi] - t[lo]);
    const out = new Float64Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = a[i] + (b[i] - a[i]) * u;
    return out;
  }
  isAnimated(prim, name) { this.value(prim, name, 0); return !!this._samples.get(prim + '.' + name); }
  sampleTimes(prim, name) { this.value(prim, name, 0); const s = this._samples.get(prim + '.' + name); return s ? s.times : null; }

  xformOps(prim) { return this.crate.attr(prim, 'xformOpOrder') || []; }

  localAnimated(prim) {
    for (const op of this.xformOps(prim)) {
      const n = op.startsWith('!invert!') ? op.slice(8) : op;
      if (n !== '!resetXformStack!' && this.isAnimated(prim, n)) return true;
    }
    return false;
  }

  // Local transform of a prim at a time.
  local(prim, time) {
    const anim = this.localAnimated(prim);
    if (!anim && this._static.has(prim)) return this._static.get(prim);
    let m = mat.ident();
    const ops = this.xformOps(prim);
    for (let i = ops.length - 1; i >= 0; i--) { // last op acts on the point first
      let name = ops[i], invert = false;
      if (name === '!resetXformStack!') continue;
      if (name.startsWith('!invert!')) { invert = true; name = name.slice(8); }
      const v = this.value(prim, name, time);
      if (v === undefined || v === null) continue;
      const kind = name.split(':')[1];
      let o;
      if (kind === 'translate') o = mat.translate(v[0], v[1], v[2]);
      else if (kind === 'scale') o = mat.scale(v[0], v[1], v[2]);
      else if (kind === 'rotateX') o = mat.rotAxis(0, v);
      else if (kind === 'rotateY') o = mat.rotAxis(1, v);
      else if (kind === 'rotateZ') o = mat.rotAxis(2, v);
      else if (ROT_ORDERS[kind]) { const r = ROT_ORDERS[kind]; o = mat.mul(mat.mul(mat.rotAxis(r[0], v[r[0]]), mat.rotAxis(r[1], v[r[1]])), mat.rotAxis(r[2], v[r[2]])); }
      else if (kind === 'orient') o = mat.fromQuat(v[0], v[1], v[2], v[3]);
      else if (kind === 'transform') o = Float64Array.from(v);
      else continue;
      if (invert) o = mat.inv(o);
      m = mat.mul(m, o);
    }
    if (!anim) this._static.set(prim, m);
    return m;
  }

  parentOf(prim) { const i = prim.lastIndexOf('/'); return i <= 0 ? '/' : prim.slice(0, i); }

  // Local-to-world transform of a prim at a time.
  world(prim, time) {
    let m = this.local(prim, time);
    for (let p = this.parentOf(prim); p !== '/'; p = this.parentOf(p)) m = mat.mul(m, this.local(p, time));
    return m;
  }
  worldAnimated(prim) {
    for (let p = prim; p !== '/'; p = this.parentOf(p)) if (this.localAnimated(p)) return true;
    return false;
  }

  *walk(prim = '/') {
    for (const name of this.crate.children(prim)) {
      const p = this.crate.childPath(prim, name);
      if (this.crate.field(p, 'active') === false) continue;
      yield p;
      yield* this.walk(p);
    }
  }
}

function nearestSample(times, t) {
  // index of the sample at or just before t (first one if t is earlier than all)
  let lo = 0, hi = times.length - 1;
  if (t <= times[0]) return 0;
  if (t >= times[hi]) return hi;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (times[mid] <= t) lo = mid; else hi = mid; }
  return lo;
}

function buildMesh(stage, path, skelJoints) {
  const c = stage.crate;
  const points = c.attr(path, 'points');
  const ji = c.attr(path, 'primvars:skel:jointIndices'), jw = c.attr(path, 'primvars:skel:jointWeights');
  if (!points || !points.length || !ji || !jw || !ji.length) return null;
  const V = points.length / 3;
  const constant = c.field(path + '.primvars:skel:jointIndices', 'interpolation') === 'constant';
  const K = c.field(path + '.primvars:skel:jointIndices', 'elementSize') || (constant ? ji.length : Math.round(ji.length / V)) || 1;
  // joint indices may refer to a mesh-local joint order
  const local = c.attr(path, 'skel:joints');
  let remap = null;
  if (local && local.length) { const idx = new Map(skelJoints.map((j, i) => [j, i])); remap = local.map((j) => idx.get(j) ?? 0); }
  const MAXI = 4;
  const idx = new Uint16Array(V * MAXI), wts = new Float32Array(V * MAXI);
  for (let v = 0; v < V; v++) {
    const base = constant ? 0 : v * K;
    let w0 = 0, w1 = 0, w2 = 0, w3 = 0, i0 = 0, i1 = 0, i2 = 0, i3 = 0;
    for (let k = 0; k < K; k++) {
      const w = jw[base + k];
      if (w <= w3) continue;
      const j = ji[base + k];
      if (w > w0) { w3 = w2; i3 = i2; w2 = w1; i2 = i1; w1 = w0; i1 = i0; w0 = w; i0 = j; }
      else if (w > w1) { w3 = w2; i3 = i2; w2 = w1; i2 = i1; w1 = w; i1 = j; }
      else if (w > w2) { w3 = w2; i3 = i2; w2 = w; i2 = j; }
      else { w3 = w; i3 = j; }
    }
    const sum = w0 + w1 + w2 + w3 || 1;
    const o = v * MAXI;
    if (remap) { i0 = remap[i0]; i1 = remap[i1]; i2 = remap[i2]; i3 = remap[i3]; }
    idx[o] = i0; idx[o + 1] = i1; idx[o + 2] = i2; idx[o + 3] = i3;
    wts[o] = w0 / sum; wts[o + 1] = w1 / sum; wts[o + 2] = w2 / sum; wts[o + 3] = w3 / sum;
    if (sum === 1 && w0 === 0) wts[o] = 1;
  }
  // bake the geom bind transform into the rest points
  const gb = c.attr(path, 'primvars:skel:geomBindTransform');
  const rest = new Float32Array(points.length);
  if (gb && gb.length === 16) {
    for (let v = 0; v < V; v++) { const p = mat.point(gb, points[v * 3], points[v * 3 + 1], points[v * 3 + 2]); rest[v * 3] = p[0]; rest[v * 3 + 1] = p[1]; rest[v * 3 + 2] = p[2]; }
  } else rest.set(points);
  // triangles
  const counts = c.attr(path, 'faceVertexCounts'), fvi = c.attr(path, 'faceVertexIndices');
  let tris = null;
  if (counts && fvi && counts.length) {
    let nt = 0; for (let i = 0; i < counts.length; i++) nt += Math.max(0, counts[i] - 2);
    tris = new Uint32Array(nt * 3);
    let o = 0, t = 0;
    for (let i = 0; i < counts.length; i++) {
      const n = counts[i];
      for (let k = 1; k + 1 < n; k++) { tris[t++] = fvi[o]; tris[t++] = fvi[o + k]; tris[t++] = fvi[o + k + 1]; }
      o += n;
    }
  }
  return { path, V, rest, idx, wts, tris };
}

function buildPerson(stage, skelPath, frames) {
  const c = stage.crate;
  const joints = c.attr(skelPath, 'joints');
  if (!joints || !joints.length) return null;
  const J = joints.length;
  const index = new Map(joints.map((j, i) => [j, i]));
  const parents = new Int32Array(J);
  for (let i = 0; i < J; i++) { const k = joints[i].lastIndexOf('/'); parents[i] = k < 0 ? -1 : (index.get(joints[i].slice(0, k)) ?? -1); }
  const names = joints.map((j) => j.slice(j.lastIndexOf('/') + 1));
  const rest = c.attr(skelPath, 'restTransforms');
  const bind = c.attr(skelPath, 'bindTransforms');
  const invBind = new Float64Array(J * 16);
  for (let i = 0; i < J; i++) invBind.set(bind && bind.length === J * 16 ? mat.inv(bind.subarray(i * 16, i * 16 + 16)) : mat.ident(), i * 16);

  // the skel root is the nearest SkelRoot ancestor (or the skeleton's parent)
  let skelRoot = stage.parentOf(skelPath);
  for (let p = skelRoot; p !== '/'; p = stage.parentOf(p)) if (c.typeName(p) === 'SkelRoot') { skelRoot = p; break; }
  if (skelRoot === '/') skelRoot = skelPath;

  // animation source: on the skeleton, on an ancestor, or simply a SkelAnimation child
  let animPath = null;
  for (let p = skelPath; p !== '/' && !animPath; p = stage.parentOf(p)) { const t = c.targets(p, 'skel:animationSource'); if (t.length && c.has(t[0])) animPath = t[0]; }
  if (!animPath) for (const p of stage.walk(skelRoot)) if (c.typeName(p) === 'SkelAnimation') { animPath = p; break; }

  const F = frames.length;
  const T = new Float32Array(F * J * 3), R = new Float32Array(F * J * 4), S = new Float32Array(F * J * 3).fill(1);
  // start from the rest pose
  const restT = new Float32Array(J * 3), restR = new Float32Array(J * 4);
  for (let j = 0; j < J; j++) {
    const m = rest && rest.length === J * 16 ? rest.subarray(j * 16, j * 16 + 16) : mat.ident();
    restT[j * 3] = m[12]; restT[j * 3 + 1] = m[13]; restT[j * 3 + 2] = m[14];
    const q = quatFromMatrix(m); restR.set(q, j * 4);
  }
  for (let f = 0; f < F; f++) { T.set(restT, f * J * 3); R.set(restR, f * J * 4); }
  let animated = false;
  if (animPath) {
    const aj = c.attr(animPath, 'joints') || [];
    const map = aj.map((j) => index.get(j) ?? -1);
    const fill = (attr, dst, comps) => {
      const times = stage.sampleTimes(animPath, attr);
      const def = times ? null : c.attr(animPath, attr);
      if (!times && !(def && def.length === aj.length * comps)) return;
      if (times && times.length > 1) animated = true;
      const cache = new Map();
      for (let f = 0; f < F; f++) {
        let v = def;
        if (times) { const si = nearestSample(times, frames[f]); v = cache.get(si); if (!v) { v = c.samples(animPath, attr).get(si); cache.set(si, v); } }
        if (!v || v.length !== aj.length * comps) continue;
        const base = f * J * comps;
        for (let a = 0; a < aj.length; a++) { const j = map[a]; if (j < 0) continue; for (let k = 0; k < comps; k++) dst[base + j * comps + k] = v[a * comps + k]; }
      }
    };
    fill('translations', T, 3); fill('rotations', R, 4); fill('scales', S, 3);
  }

  // skinned meshes under the same skel root
  const meshes = [];
  for (const p of stage.walk(skelRoot)) {
    if (c.typeName(p) !== 'Mesh') continue;
    const tgt = c.targets(p, 'skel:skeleton');
    if (tgt.length && tgt[0] !== skelPath) continue;
    const m = buildMesh(stage, p, joints);
    if (m) meshes.push(m);
  }
  const skelAnimated = stage.worldAnimated(skelPath);
  const person = {
    stage, file: stage.name, skelPath, skelRoot, animPath, joints, names, parents, J, F, frames, invBind, T, R, S, meshes, animated,
    // skeleton space -> stage space
    skelToWorld(f) { return skelAnimated ? stage.world(skelPath, frames[f]) : (this._s2w ?? (this._s2w = stage.world(skelPath, frames[0]))); },
    // joint transforms in stage space for frame f, written to out (J * 16)
    jointWorld(f, out) {
      const loc = new Float64Array(16), s2w = this.skelToWorld(f);
      const skel = this._skelBuf ?? (this._skelBuf = new Float64Array(J * 16));
      for (let j = 0; j < J; j++) {
        const r = (f * J + j) * 4, t = (f * J + j) * 3;
        mat.fromQuat(R[r], R[r + 1], R[r + 2], R[r + 3], loc);
        const sx = S[t], sy = S[t + 1], sz = S[t + 2];
        if (sx !== 1 || sy !== 1 || sz !== 1) { for (let k = 0; k < 3; k++) { loc[k] *= sx; loc[4 + k] *= sy; loc[8 + k] *= sz; } }
        loc[12] = T[t]; loc[13] = T[t + 1]; loc[14] = T[t + 2];
        const o = skel.subarray(j * 16, j * 16 + 16);
        if (parents[j] < 0) o.set(loc); else mat.mul(loc, skel.subarray(parents[j] * 16, parents[j] * 16 + 16), o);
      }
      for (let j = 0; j < J; j++) mat.mul(skel.subarray(j * 16, j * 16 + 16), s2w, out.subarray(j * 16, j * 16 + 16));
      return out;
    },
    // skinning matrices (inverse bind * joint world) for frame f
    skinMatrices(f, out) {
      const jw = this._jw ?? (this._jw = new Float64Array(J * 16));
      this.jointWorld(f, jw);
      for (let j = 0; j < J; j++) mat.mul(invBind.subarray(j * 16, j * 16 + 16), jw.subarray(j * 16, j * 16 + 16), out.subarray(j * 16, j * 16 + 16));
      return out;
    },
  };
  return person;
}

function quatFromMatrix(m) {
  // rotation part of a row-major, row-vector matrix -> x, y, z, w (scale removed)
  const sx = Math.hypot(m[0], m[1], m[2]) || 1, sy = Math.hypot(m[4], m[5], m[6]) || 1, sz = Math.hypot(m[8], m[9], m[10]) || 1;
  const r00 = m[0] / sx, r01 = m[4] / sy, r02 = m[8] / sz, r10 = m[1] / sx, r11 = m[5] / sy, r12 = m[9] / sz, r20 = m[2] / sx, r21 = m[6] / sy, r22 = m[10] / sz;
  const tr = r00 + r11 + r22;
  let x, y, z, w;
  if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; w = s / 4; x = (r21 - r12) / s; y = (r02 - r20) / s; z = (r10 - r01) / s; }
  else if (r00 > r11 && r00 > r22) { const s = Math.sqrt(1 + r00 - r11 - r22) * 2; w = (r21 - r12) / s; x = s / 4; y = (r01 + r10) / s; z = (r02 + r20) / s; }
  else if (r11 > r22) { const s = Math.sqrt(1 + r11 - r00 - r22) * 2; w = (r02 - r20) / s; x = (r01 + r10) / s; y = s / 4; z = (r12 + r21) / s; }
  else { const s = Math.sqrt(1 + r22 - r00 - r11) * 2; w = (r10 - r01) / s; x = (r02 + r20) / s; y = (r12 + r21) / s; z = s / 4; }
  return [x, y, z, w];
}

// Skin a mesh for one frame into `out` (V * 3, stage space). `skin` is the J * 16 skinning matrices.
export function skinMesh(mesh, skin, out, stride = 1) {
  const { rest, idx, wts, V } = mesh;
  let o = 0;
  for (let v = 0; v < V; v += stride) {
    const x = rest[v * 3], y = rest[v * 3 + 1], z = rest[v * 3 + 2];
    let px = 0, py = 0, pz = 0;
    for (let k = 0; k < 4; k++) {
      const w = wts[v * 4 + k];
      if (w === 0) break;
      const m = idx[v * 4 + k] * 16;
      px += w * (x * skin[m] + y * skin[m + 4] + z * skin[m + 8] + skin[m + 12]);
      py += w * (x * skin[m + 1] + y * skin[m + 5] + z * skin[m + 9] + skin[m + 13]);
      pz += w * (x * skin[m + 2] + y * skin[m + 6] + z * skin[m + 10] + skin[m + 14]);
    }
    out[o++] = px; out[o++] = py; out[o++] = pz;
  }
  return out;
}

// Parse one dropped file (binary .usd / .usdc, or .usdz) into a scene description.
export function loadScene(arrayBuffer, fileName) {
  let crate;
  if (/\.usdz$/i.test(fileName)) {
    const entries = readUsdzEntries(arrayBuffer);
    const e = entries.find((x) => /\.usdc?$/i.test(x.name) && x.method === 0);
    if (!e) throw new Error('No binary USD layer found inside this .usdz.');
    crate = new CrateFile(arrayBuffer, e.offset, e.size);
  } else crate = new CrateFile(arrayBuffer);
  const stage = new Stage(crate, fileName);
  const c = crate;

  const skelPaths = [], cameraPaths = [];
  for (const p of stage.walk()) {
    const t = c.typeName(p);
    if (t === 'Skeleton') skelPaths.push(p); else if (t === 'Camera') cameraPaths.push(p);
  }

  // frame list: stage range if authored, else the range of the animation samples
  let start = stage.startTimeCode, end = stage.endTimeCode;
  if (start === undefined || end === undefined || !(end >= start)) {
    let lo = Infinity, hi = -Infinity;
    for (const p of stage.walk()) if (c.typeName(p) === 'SkelAnimation') {
      for (const a of ['translations', 'rotations']) { const t = stage.sampleTimes(p, a); if (t && t.length) { lo = Math.min(lo, t[0]); hi = Math.max(hi, t[t.length - 1]); } }
    }
    start = isFinite(lo) ? lo : 0; end = isFinite(hi) ? hi : start;
  }
  start = Math.round(start); end = Math.round(end);
  const frames = []; for (let t = start; t <= end; t++) frames.push(t);

  const people = skelPaths.map((p) => buildPerson(stage, p, frames)).filter(Boolean);
  const cameras = cameraPaths.map((p) => ({
    path: p,
    focalLength: c.attr(p, 'focalLength') ?? 50, horizontalAperture: c.attr(p, 'horizontalAperture') ?? 20.955, verticalAperture: c.attr(p, 'verticalAperture') ?? 15.2908,
    world: (time) => stage.world(p, time),
  }));
  const rootPrims = c.children('/').map((name) => { const p = '/' + name; return {
      name, path: p, typeName: c.typeName(p), specifier: c.field(p, 'specifier') || 'def', xformOpOrder: stage.xformOps(p),
      // Blender marks the wrapper prim it adds on export, and skips that prim again on import
      blenderGenerated: !!c.field(p, 'customData')?.Blender?.generated,
      children: c.children(p).map((n) => ({ name: n, typeName: c.typeName(p + '/' + n), xformOpOrder: stage.xformOps(p + '/' + n) })),
    };
  });
  return { name: fileName, stage, frames, start, end, people, cameras, rootPrims };
}
