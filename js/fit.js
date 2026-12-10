// Ground fitting.
//
// Idea: the floor is the plane the body rests on. For a candidate "up" direction we look at the
// lowest point of the body in every frame. On the true floor those lowest points line up at one
// height whenever the body is in contact, no matter which body part is touching (feet, hands,
// back...). Frames in the air sit above it; frames with a bad depth estimate scatter.
// We search the tilt that makes the most frames agree, trusting frames more when the touching
// point is not moving (a planted foot) and when several body parts touch at once (flat soles).

import { mat, skinMesh } from './scene.js';

const DEG = Math.PI / 180;
// Let the page breathe during long loops. A message channel is used because timers are
// slowed to one per second when the tab is in the background.
export const yieldUI = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });

export const v3 = {
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]],
  norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
  add: (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s],
};

// Rotation by `angle` about unit axis k, as a row-vector 4x4.
export function axisAngle(k, angle) {
  const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c, m = mat.ident();
  const K = [[0, -k[2], k[1]], [k[2], 0, -k[0]], [-k[1], k[0], 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i * 4 + j] = (i === j ? c : 0) - s * K[i][j] + t * k[i] * k[j];
  return m;
}
// Smallest rotation taking direction a onto direction b (row-vector 4x4).
export function rotFromTo(a, b) {
  const x = v3.cross(a, b), l = Math.hypot(x[0], x[1], x[2]);
  if (l < 1e-12) return mat.ident();
  return axisAngle([x[0] / l, x[1] / l, x[2] / l], Math.atan2(l, v3.dot(a, b)));
}

// Sample the body of one person over the whole clip: a few thousand skinned points per frame,
// in stage space, grouped by the joint that drives them.
export async function bakePerson(person, tick) {
  const { F, J } = person;
  const mesh = person.meshes.length ? person.meshes.reduce((a, b) => (b.V > a.V ? b : a)) : null;
  let V, seg, stride = 1;
  if (mesh) {
    const budget = Math.max(2500, Math.min(9000, Math.floor(14e6 / F)));
    stride = Math.max(1, Math.ceil(mesh.V / budget));
    V = Math.ceil(mesh.V / stride);
    seg = new Uint16Array(V);
    for (let i = 0, v = 0; v < mesh.V; v += stride, i++) seg[i] = mesh.idx[v * 4];
  } else {
    V = J; seg = new Uint16Array(V); for (let j = 0; j < J; j++) seg[j] = j;
  }
  // order points by segment so each segment is a contiguous run
  const order = Array.from({ length: V }, (_, i) => i).sort((a, b) => seg[a] - seg[b] || a - b);
  const segStart = [0];
  for (let i = 1; i < V; i++) if (seg[order[i]] !== seg[order[i - 1]]) segStart.push(i);
  segStart.push(V);
  const P = new Float32Array(F * V * 3);
  const skin = new Float64Array(J * 16), tmp = new Float32Array(V * 3);
  const root = new Float32Array(F * 3);
  for (let f = 0; f < F; f++) {
    if (mesh) { person.skinMatrices(f, skin); skinMesh(mesh, skin, tmp, stride); const jw = person._jw; root[f * 3] = jw[12]; root[f * 3 + 1] = jw[13]; root[f * 3 + 2] = jw[14]; }
    else { person.jointWorld(f, skin); for (let j = 0; j < J; j++) { tmp[j * 3] = skin[j * 16 + 12]; tmp[j * 3 + 1] = skin[j * 16 + 13]; tmp[j * 3 + 2] = skin[j * 16 + 14]; } root[f * 3] = skin[12]; root[f * 3 + 1] = skin[13]; root[f * 3 + 2] = skin[14]; }
    const base = f * V * 3;
    for (let i = 0; i < V; i++) { const s = order[i] * 3; P[base + i * 3] = tmp[s]; P[base + i * 3 + 1] = tmp[s + 1]; P[base + i * 3 + 2] = tmp[s + 2]; }
    if (tick && f % 24 === 0) { tick(f / F); await yieldUI(); }
  }
  const nSeg = segStart.length - 1;
  return { person, P, F, V, segStart, nSeg, root, usesMesh: !!mesh, m: new Float32Array(F), w: new Float32Array(F), arg: new Int32Array(F), H: new Float32Array(F * nSeg) };
}

// For direction n: lowest point per frame (m), how still that point is (w), and the lowest
// point of every body segment (H). Only every `fs`-th frame is visited.
function evalDir(bk, n, fs, v0) {
  const { P, F, V, segStart, nSeg, m, w, arg, H } = bk;
  const nx = n[0], ny = n[1], nz = n[2];
  for (let f = 0; f < F; f += fs) {
    const base = f * V * 3;
    let min = Infinity, am = 0;
    for (let s = 0; s < nSeg; s++) {
      let smin = Infinity;
      for (let i = segStart[s], e = segStart[s + 1]; i < e; i++) {
        const b = base + i * 3, h = nx * P[b] + ny * P[b + 1] + nz * P[b + 2];
        if (h < smin) { smin = h; if (h < min) { min = h; am = i; } }
      }
      H[f * nSeg + s] = smin;
    }
    m[f] = min; arg[f] = am;
    if (v0 > 0) {
      const f0 = Math.max(0, f - 1), f1 = Math.min(F - 1, f + 1);
      if (f1 > f0) {
        const a = f0 * V * 3 + am * 3, b = f1 * V * 3 + am * 3;
        const sp = Math.hypot(P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]) / (f1 - f0); // units per frame
        w[f] = Math.exp(-(sp / v0) * (sp / v0));
      } else w[f] = 1;
    } else w[f] = 1;
  }
}

// Best floor level along the current direction for one person, and how good it is.
function bestLevel(bk, fs, sigma, flatSigma, dMax) {
  const { F, nSeg, m, w, H } = bk;
  let lo = Infinity, hi = -Infinity, count = 0;
  for (let f = 0; f < F; f += fs) { if (m[f] < lo) lo = m[f]; if (m[f] > hi) hi = m[f]; count++; }
  const step = sigma / 4;
  lo -= 3 * sigma; hi += 3 * sigma;
  const nb = Math.min(20000, Math.ceil((hi - lo) / step) + 1);
  const acc = new Float32Array(nb);
  const reach = 12; // 3 sigma
  for (let f = 0; f < F; f += fs) {
    const c = (m[f] - lo) / step, c0 = Math.max(0, Math.floor(c) - reach), c1 = Math.min(nb - 1, Math.ceil(c) + reach);
    for (let b = c0; b <= c1; b++) { const x = (b - c) * 0.25; acc[b] += w[f] * Math.exp(-0.5 * x * x); }
  }
  let best = -1, bi = -1;
  for (let b = 0; b < nb; b++) { if (lo + b * step > dMax) break; if (acc[b] > best) { best = acc[b]; bi = b; } }
  if (bi < 0) return { d: dMax, consensus: 0, score: -1 };
  const d = lo + bi * step;
  // reward several body parts touching the plane at once
  let s = 0;
  for (let f = 0; f < F; f += fs) {
    const x = (m[f] - d) / sigma, k = w[f] * Math.exp(-0.5 * x * x);
    if (k < 1e-4) continue;
    let touching = 0;
    for (let g = 0, o = f * nSeg; g < nSeg; g++) { const y = (H[o + g] - d) / flatSigma; if (y < 4 && y > -4) touching += Math.exp(-0.5 * y * y); }
    s += k * (1 + Math.min(1, touching / 4)) / 2;
  }
  return { d, consensus: best / count, score: s / count };
}

// Build the tilt basis: up, forward (camera view direction flattened, or a default axis), right.
export function tiltBasis(upAxis, camForward) {
  const up = upAxis === 'Z' ? [0, 0, 1] : [0, 1, 0];
  let fwd = upAxis === 'Z' ? [0, 1, 0] : [0, 0, -1];
  if (camForward) {
    const d = v3.dot(camForward, up), flat = v3.add(camForward, up, -d);
    if (Math.hypot(flat[0], flat[1], flat[2]) > 0.2) fwd = v3.norm(flat);
  }
  return { up, fwd, right: v3.cross(fwd, up), upAxis };
}
export function normalFromTilt(basis, pitchDeg, rollDeg) {
  const tp = Math.tan(pitchDeg * DEG), tr = Math.tan(rollDeg * DEG);
  return v3.norm([basis.up[0] + tp * basis.fwd[0] + tr * basis.right[0], basis.up[1] + tp * basis.fwd[1] + tr * basis.right[1], basis.up[2] + tp * basis.fwd[2] + tr * basis.right[2]]);
}

// Score one tilt for all people. Each person keeps an own floor level (monocular trackers give
// every person an own depth scale), the direction is shared.
function scoreTilt(bakes, ctx, n, fs) {
  const u = ctx.unit;
  let total = 0, frames = 0;
  const levels = [];
  for (const bk of bakes) {
    evalDir(bk, n, fs, ctx.opts.stillSpeed * u / ctx.fps);
    const dMax = ctx.cam ? v3.dot(n, ctx.cam.pos) - ctx.opts.minCamHeight * u : Infinity;
    const r = bestLevel(bk, fs, ctx.opts.band * u / 2, 0.008 * u, dMax);
    levels.push(r);
    const cnt = Math.ceil(bk.F / fs);
    total += Math.max(r.score, 0) * cnt; frames += cnt;
    if (r.score < 0) return { score: -1, levels };
  }
  return { score: total / frames, levels };
}

// Automatic search over tilt. Returns pitch/roll in degrees plus diagnostics.
export async function fitGround(bakes, ctx, tick) {
  const o = ctx.opts;
  const maxF = Math.max(...bakes.map((b) => b.F));
  const fs = Math.max(1, Math.ceil(maxF / 300));
  let best = { score: -Infinity, pitch: 0, roll: 0 };
  const profile = new Map();
  const tryTilt = (p, r, coarse) => {
    const s = scoreTilt(bakes, ctx, normalFromTilt(ctx.basis, p, r), fs).score;
    if (coarse) profile.set(p, Math.max(profile.get(p) ?? -1, s));
    if (s > best.score) best = { score: s, pitch: p, roll: r };
  };
  const rollStep = o.maxRoll > 0 ? Math.max(1.25, o.maxRoll / 2) : 1;
  const rolls = []; for (let r = -o.maxRoll; r <= o.maxRoll + 1e-9; r += rollStep) rolls.push(r);
  const pitches = []; for (let p = -o.maxPitch; p <= o.maxPitch + 1e-9; p += 3) pitches.push(p);
  let done = 0; const totalSteps = pitches.length;
  for (const p of pitches) { for (const r of rolls) tryTilt(p, r, true); if (tick) { tick(++done / (totalSteps + 6)); await yieldUI(); } }
  for (const [step, span] of [[1, 3], [0.25, 1]]) {
    const c = { ...best };
    for (let p = c.pitch - span; p <= c.pitch + span + 1e-9; p += step) {
      for (let r = c.roll - span; r <= c.roll + span + 1e-9; r += step) {
        if (Math.abs(r) > o.maxRoll + 1e-9 || Math.abs(p) > o.maxPitch + 1e-9) continue;
        tryTilt(p, r, false);
      }
    }
    if (tick) { tick(1); await yieldUI(); }
  }
  // how wide is the range of pitches that score nearly as well
  const prof = [...profile.entries()].sort((a, b) => a[0] - b[0]).map(([pitch, score]) => ({ pitch, score }));
  const near = prof.filter((x) => x.score >= 0.9 * best.score).map((x) => x.pitch);
  const interval = near.length ? [Math.min(...near, best.pitch), Math.max(...near, best.pitch)] : [best.pitch, best.pitch];
  return { pitch: best.pitch, roll: best.roll, score: best.score, profile: prof, interval };
}

// Given a tilt, work out everything else: floor level per person, how each person is brought
// onto the shared floor, the ground transform, heights over time and the optional lift.
export function solve(bakes, ctx, pitch, roll) {
  const o = ctx.opts, u = ctx.unit;
  const n = normalFromTilt(ctx.basis, pitch, roll);
  const { levels } = scoreTilt(bakes, ctx, n, 1); // full frame rate; leaves m[] per person
  const ref = Math.min(Math.max(0, o.reference ?? 0), bakes.length - 1);
  const camH = (d) => (ctx.cam ? v3.dot(n, ctx.cam.pos) - d : null);
  let mode = bakes.length > 1 ? o.reconcile : 'none';
  if (mode === 'scale' && !ctx.cam) mode = 'lift';
  const dRef = levels[ref].d + o.heightOffset * u;
  const people = bakes.map((bk, i) => {
    const d = i === ref ? dRef : levels[i].d + o.heightOffset * u;
    let pre = mat.ident(), scale = 1, shift = 0;
    if (i !== ref && mode === 'scale') {
      const C = ctx.cam.pos, Hi = v3.dot(n, C) - d, Hr = v3.dot(n, C) - dRef;
      scale = Hi > 1e-6 ? Hr / Hi : 1;
      pre = mat.mul(mat.mul(mat.translate(-C[0], -C[1], -C[2]), mat.scale(scale, scale, scale)), mat.translate(C[0], C[1], C[2]));
    } else if (i !== ref && mode === 'lift') {
      shift = dRef - d;
      pre = mat.translate(n[0] * shift, n[1] * shift, n[2] * shift);
    }
    // lowest point of the body above the shared floor, per frame
    const height = new Float32Array(bk.F);
    const nC = ctx.cam ? v3.dot(n, ctx.cam.pos) : 0;
    for (let f = 0; f < bk.F; f++) {
      if (mode === 'scale' && i !== ref) height[f] = scale * bk.m[f] + (1 - scale) * nC - dRef;
      else if (mode === 'lift' && i !== ref) height[f] = bk.m[f] + shift - dRef;
      else height[f] = bk.m[f] - dRef;
    }
    let lift = null;
    if (o.keepAbove) {
      // smooth the needed lift, but never lift less than needed
      const raw = new Float32Array(bk.F);
      lift = new Float32Array(bk.F);
      for (let f = 0; f < bk.F; f++) raw[f] = Math.max(0, -height[f]);
      for (let f = 0; f < bk.F; f++) { let s = 0, ws = 0; for (let k = -6; k <= 6; k++) { const g = Math.min(bk.F - 1, Math.max(0, f + k)); const wk = Math.exp(-0.5 * (k / 2) * (k / 2)); s += wk * raw[g]; ws += wk; } lift[f] = Math.max(raw[f], s / ws); }
      for (let f = 0; f < bk.F; f++) if (lift[f] < 1e-5 * u) lift[f] = 0;
    }
    // statistics in metres
    const band = o.band * u;
    let inBand = 0, below = 0, above = 0, worst = 0;
    for (let f = 0; f < bk.F; f++) { const h = height[f]; if (h < -band) { below++; if (-h > worst) worst = -h; } else if (h > band) above++; else inBand++; }
    return {
      d, scale, shift: shift / u, pre, height, lift, consensus: levels[i].consensus, score: levels[i].score,
      camHeight: camH(levels[i].d) === null ? null : camH(levels[i].d) / u,
      stats: { inBand: inBand / bk.F, below: below / bk.F, above: above / bk.F, worst: worst / u },
    };
  });

  // ground transform: move the anchor to the origin, rotate the floor normal onto the up axis
  const up = ctx.basis.up;
  const onPlane = (p) => v3.add(p, n, -(v3.dot(n, p) - dRef));
  let anchor;
  if (o.origin === 'camera' && ctx.cam) anchor = onPlane(ctx.cam.pos);
  else if (o.origin === 'keep') anchor = onPlane([0, 0, 0]);
  else { const r = bakes[ref].root; anchor = onPlane(mat.point(people[ref].pre, r[0], r[1], r[2])); }
  let R = rotFromTo(n, up);
  let yaw = (o.yaw || 0) * DEG;
  if (o.yawMode === 'camera' && ctx.cam) {
    const f = mat.dir(R, ...ctx.cam.fwd), target = ctx.basis.upAxis === 'Z' ? [0, 1, 0] : [0, 0, -1];
    const flat = v3.add(f, up, -v3.dot(f, up));
    if (Math.hypot(...flat) > 1e-3) { const a = v3.norm(flat); yaw += Math.atan2(v3.dot(v3.cross(a, target), up), v3.dot(a, target)); }
  }
  if (yaw) R = mat.mul(R, axisAngle(up, yaw));
  const G = mat.mul(mat.translate(-anchor[0], -anchor[1], -anchor[2]), R);
  return { n, pitch, roll, dRef, mode, ref, people, G, camHeight: ctx.cam ? (v3.dot(n, ctx.cam.pos) - dRef) / u : null };
}

// Camera summary for a scene: average position and view direction in stage space.
export function cameraInfo(scene) {
  const cam = scene.cameras[0];
  if (!cam) return null;
  const fr = scene.frames, picks = [fr[0], fr[fr.length >> 1], fr[fr.length - 1]];
  let pos = [0, 0, 0], fwd = [0, 0, 0], lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const t of picks) {
    const m = cam.world(t), d = mat.dir(m, 0, 0, -1);
    for (let k = 0; k < 3; k++) { pos[k] += m[12 + k] / picks.length; fwd[k] += d[k] / picks.length; lo[k] = Math.min(lo[k], m[12 + k]); hi[k] = Math.max(hi[k], m[12 + k]); }
  }
  return { pos, fwd: v3.norm(fwd), travel: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]), path: cam.path };
}

export const DEFAULTS = {
  band: 0.025,        // m, contact tolerance
  stillSpeed: 0.35,   // m/s, a touching point slower than this counts as planted
  maxPitch: 60,       // deg
  maxRoll: 5,         // deg (cameras on a tripod are nearly level)
  minCamHeight: 0.3,  // m
  heightOffset: 0,    // m, raise (+) or lower (-) the floor
  reconcile: 'scale', // 'scale' | 'lift' | 'none'
  reference: 0,
  keepAbove: false,
  origin: 'character', // 'character' | 'camera' | 'keep'
  yawMode: 'keep',     // 'keep' | 'camera'
  yaw: 0,
};
