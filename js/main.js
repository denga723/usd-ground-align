import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { loadScene, skinMesh, mat } from './scene.js';
import { bakePerson, fitGround, solve, cameraInfo, tiltBasis, DEFAULTS, v3, yieldUI } from './fit.js';
import { buildLayer, buildUsdz } from './export.js';

const $ = (id) => document.getElementById(id);
const COLORS = [0x5ab0ff, 0xffb35a, 0xc58cff, 0x7fe0a0, 0xff8fa3, 0xe6d36a];
const css = (c) => '#' + c.toString(16).padStart(6, '0');
const BLUE_MESH = 0x2f8fe6, BLUE_BG = 0x808080, DARK_BG = 0x14161a, BLUE_LIGHT = { hemi: 1.0, head: 2.6 };
const GOOD = new THREE.Color(0x63d188), BAD = new THREE.Color(0xef6b6b), AIR = new THREE.Color(0x7d8594);

const S = {
  items: [],      // { file, scene, name }
  bakes: [],      // bakePerson() results, plus .item .label .color .obj
  ctx: null, fit: null, sol: null,
  times: [], frame: 0, playing: false, before: false, busy: false, viewMode: 'persp', selected: -1, blue: false,
};

// ---------------------------------------------------------------- viewer
const view = $('view');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
view.prepend(renderer.domElement);
const scene3 = new THREE.Scene();
scene3.background = new THREE.Color(0x14161a);
const cam3 = new THREE.PerspectiveCamera(40, 1, 0.02, 500);
cam3.position.set(4, 2, 4);
const hemi = new THREE.HemisphereLight(0xffffff, 0x30343c, 1.6); scene3.add(hemi);
const sun = new THREE.DirectionalLight(0xffffff, 1.4); sun.position.set(3, 6, 4); scene3.add(sun);
// a light that travels with the viewer, used by the blue mesh look so the side you look at is lit
const headLight = new THREE.DirectionalLight(0xffffff, 0); headLight.position.set(0.35, 0.5, 0); headLight.target.position.set(0, 0, -1);
cam3.add(headLight, headLight.target); scene3.add(cam3);
const world = new THREE.Group(); scene3.add(world);   // everything below is in stage units
const ground = new THREE.Group(); world.add(ground);
const shotCam = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0xe6e8ec })); world.add(shotCam);
shotCam.geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(16 * 3), 3));
shotCam.frustumCulled = false; shotCam.visible = false;
let controls = null;

function setRowMatrix(obj, m) { obj.matrixAutoUpdate = false; obj.matrix.fromArray(m); obj.matrixWorldNeedsUpdate = true; }

function resize() {
  const w = view.clientWidth, h = view.clientHeight;
  if (!w || !h || S.recording) return;   // a recording keeps its own picture size
  renderer.setSize(w, h, false);
  renderer.domElement.style.width = w + 'px'; renderer.domElement.style.height = h + 'px';
  cam3.aspect = w / h; cam3.updateProjectionMatrix();
  drawChart();
}
new ResizeObserver(resize).observe(view);

function buildGround(unit, upAxis) {
  ground.clear();
  const size = 14 * unit;
  const grid = new THREE.GridHelper(size, 28, 0x4fd1b5, 0x343a45);
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshBasicMaterial({ color: 0x4fd1b5, transparent: true, opacity: 0.06, side: THREE.DoubleSide, depthWrite: false }));
  if (upAxis === 'Z') grid.rotation.x = Math.PI / 2; else plane.rotation.x = -Math.PI / 2;
  const axes = new THREE.AxesHelper(0.5 * unit);
  ground.add(plane, grid, axes);
}

function buildPersonObjects(bk) {
  const g = new THREE.Group(); world.add(g);
  const o = { group: g };
  const mesh = bk.person.meshes.length ? bk.person.meshes.reduce((a, b) => (b.V > a.V ? b : a)) : null;
  if (mesh && mesh.tris) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(mesh.V * 3), 3));
    geo.setIndex(new THREE.BufferAttribute(mesh.tris, 1));
    o.mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: bk.color, roughness: 0.75, metalness: 0, transparent: true, opacity: 0.88, side: THREE.DoubleSide }));
    o.mesh.frustumCulled = false; o.srcMesh = mesh; g.add(o.mesh);
  }
  const J = bk.person.J, seg = [];
  for (let j = 0; j < J; j++) if (bk.person.parents[j] >= 0) seg.push(bk.person.parents[j], j);
  o.bones = seg;
  const lg = new THREE.BufferGeometry();
  lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(seg.length * 3), 3));
  o.skel = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true, opacity: 0.75 }));
  o.skel.frustumCulled = false; o.skel.renderOrder = 5; g.add(o.skel);
  // contact trail and the current contact marker live in world space
  const tg = new THREE.BufferGeometry();
  tg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(bk.F * 3), 3));
  tg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(bk.F * 3), 3));
  o.trail = new THREE.Points(tg, new THREE.PointsMaterial({ size: 5, sizeAttenuation: false, vertexColors: true, depthTest: false, transparent: true, opacity: 0.9 }));
  o.trail.frustumCulled = false; o.trail.renderOrder = 6; world.add(o.trail);
  o.marker = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false }));
  o.marker.renderOrder = 7; world.add(o.marker);
  o.skin = new Float64Array(J * 16);
  return o;
}

function disposePersonObjects(o) {
  for (const x of [o.mesh, o.skel, o.trail, o.marker]) if (x) { x.geometry.dispose(); x.material.dispose(); x.parent?.remove(x); }
  o.group.parent?.remove(o.group);
}

// matrix that takes stage space to what is shown, for one person at one frame
function personMatrix(i, f) {
  if (S.before || !S.sol) return mat.ident();
  const p = S.sol.people[i];
  if (!p) return mat.ident();   // files are still loading
  let m = mat.mul(p.pre, S.sol.G);
  const mv = S.bakes[i].move; if (mv[0] || mv[1] || mv[2]) m = mat.mul(m, mat.translate(mv[0], mv[1], mv[2]));
  if (p.depth) m = mat.mul(mat.translate(p.depth[f * 3], p.depth[f * 3 + 1], p.depth[f * 3 + 2]), m);
  return m;
}
const sceneMatrix = () => (S.before || !S.sol ? mat.ident() : S.sol.G);
const frameOf = (bk) => Math.min(bk.F - 1, Math.max(0, S.times[S.frame] - bk.item.offset - bk.item.scene.start));
// the file whose camera is shown and exported: the reference person's, if it has one
function camItem() { const r = S.sol ? S.bakes[S.sol.ref]?.item : null; return r && r.scene.cameras.length ? r : S.items.find((x) => x.scene.cameras.length); }

function updateFrame() {
  if (!S.bakes.length) return;
  const unit = S.ctx.unit;
  S.bakes.forEach((bk, i) => {
    const o = bk.obj, f = frameOf(bk), M = personMatrix(i, f);
    setRowMatrix(o.group, M);
    bk.person.skinMatrices(f, o.skin);
    if (o.mesh) {
      o.mesh.visible = S.blue || $('showMesh').checked;
      if (o.mesh.visible) {
        const pos = o.mesh.geometry.attributes.position;
        skinMesh(o.srcMesh, o.skin, pos.array); pos.needsUpdate = true;
        o.mesh.geometry.computeVertexNormals();
      }
    }
    o.skel.visible = S.blue ? !o.mesh : ($('showSkel').checked || !o.mesh);
    if (o.skel.visible) {
      const jw = bk.person._jw, pos = o.skel.geometry.attributes.position, a = pos.array;
      for (let k = 0; k < o.bones.length; k++) { const j = o.bones[k] * 16; a[k * 3] = jw[j + 12]; a[k * 3 + 1] = jw[j + 13]; a[k * 3 + 2] = jw[j + 14]; }
      pos.needsUpdate = true;
    }
    const show = !S.blue && $('showContacts').checked && !!S.sol;
    o.trail.visible = show; o.marker.visible = show;
    if (show) {
      const b = f * bk.V * 3 + bk.arg[f] * 3;
      const p = mat.point(M, bk.P[b], bk.P[b + 1], bk.P[b + 2]);
      o.marker.position.set(p[0], p[1], p[2]); o.marker.scale.setScalar(0.022 * unit);
      o.marker.material.color.copy(statusColor(i, f));
    }
  });
  // shot camera frustum
  const ci = camItem(), sc = ci?.scene, cam = sc?.cameras[0];
  shotCam.visible = !!cam && S.viewMode !== 'camera' && !S.blue;
  ground.visible = !S.blue;
  if (cam) {
    const t = Math.min(sc.end, Math.max(sc.start, S.times[S.frame] - ci.offset));
    const m = mat.mul(cam.world(t), sceneMatrix());
    const hw = cam.horizontalAperture / (2 * cam.focalLength), hh = cam.verticalAperture / (2 * cam.focalLength), d = 0.5 * unit;
    const c = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => mat.point(m, x * d, y * d, -d));
    const e = [m[12], m[13], m[14]], a = shotCam.geometry.attributes.position.array;
    let k = 0; const put = (p) => { a[k++] = p[0]; a[k++] = p[1]; a[k++] = p[2]; };
    for (let q = 0; q < 4; q++) { put(e); put(c[q]); put(c[q]); put(c[(q + 1) % 4]); }
    shotCam.geometry.attributes.position.needsUpdate = true;
    if (S.viewMode === 'camera') applyShotCamera();
  }
  setRowMatrix(ground, S.before && S.sol ? mat.inv(S.sol.G) : mat.ident());
  $('frameLabel').textContent = `frame ${S.times[S.frame]} · ${(S.frame / S.ctx.fps).toFixed(2)} s`;
  $('scrub').value = S.frame;
  updateTracks();
  drawChart();
}

function statusColor(i, f) {
  const p = S.sol.people[i], band = S.ctx.opts.band * S.ctx.unit;
  const h = p.height[f];
  return h < -band ? BAD : h > band ? AIR : GOOD;
}

function updateTrails() {
  S.bakes.forEach((bk, i) => {
    const o = bk.obj, pos = o.trail.geometry.attributes.position.array, col = o.trail.geometry.attributes.color.array;
    for (let f = 0; f < bk.F; f++) {
      const b = f * bk.V * 3 + bk.arg[f] * 3, p = mat.point(personMatrix(i, f), bk.P[b], bk.P[b + 1], bk.P[b + 2]);
      pos[f * 3] = p[0]; pos[f * 3 + 1] = p[1]; pos[f * 3 + 2] = p[2];
      const c = S.sol ? statusColor(i, f) : AIR; col[f * 3] = c.r; col[f * 3 + 1] = c.g; col[f * 3 + 2] = c.b;
    }
    o.trail.geometry.attributes.position.needsUpdate = true; o.trail.geometry.attributes.color.needsUpdate = true;
  });
}

// --- camera views
function sceneCenter() {
  // middle of the root path of the reference person, in shown space (stage units)
  const bk = S.bakes[S.sol ? S.sol.ref : 0];
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let f = 0; f < bk.F; f += Math.max(1, bk.F >> 5)) {
    const p = mat.point(personMatrix(S.bakes.indexOf(bk), f), bk.root[f * 3], bk.root[f * 3 + 1], bk.root[f * 3 + 2]);
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  }
  return { c: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2], r: Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2 };
}
// Horizontal direction (from the scene centre towards the viewer) that shows the most of the body
// over the clip: the view in which the body's outline is largest, never down the length of it.
function bodySideDirection(up, fwd, centre) {
  const right = v3.cross(fwd, up);
  let best = null;
  for (let a = 0; a < 180; a += 10) {
    const c = Math.cos(a * Math.PI / 180), s = Math.sin(a * Math.PI / 180);
    const d = [fwd[0] * c + right[0] * s, fwd[1] * c + right[1] * s, fwd[2] * c + right[2] * s];
    const x = v3.cross(up, d);
    let score = 0;
    S.bakes.forEach((bk, i) => {
      const stepF = Math.max(1, bk.F >> 4), stepV = Math.max(1, Math.floor(bk.V / 300));
      for (let f = 0; f < bk.F; f += stepF) {
        const M = personMatrix(i, f);
        let n = 0, su = 0, sv = 0, suu = 0, svv = 0, suv = 0;
        for (let v = 0; v < bk.V; v += stepV) {
          const o = (f * bk.V + v) * 3, p = mat.point(M, bk.P[o], bk.P[o + 1], bk.P[o + 2]);
          const pu = p[0] * x[0] + p[1] * x[1] + p[2] * x[2], pv = p[0] * up[0] + p[1] * up[1] + p[2] * up[2];
          n++; su += pu; sv += pv; suu += pu * pu; svv += pv * pv; suv += pu * pv;
        }
        const vu = suu / n - (su / n) ** 2, vv = svv / n - (sv / n) ** 2, cuv = suv / n - (su / n) * (sv / n);
        score += Math.sqrt(Math.max(0, vu * vv - cuv * cuv));   // area of the body's outline, roughly
      }
    });
    if (!best || score > best.score) best = { score, d };
  }
  // of the two opposite sides, take the one the shot camera is on
  const ci = camItem();
  if (ci) {
    const m = mat.mul(ci.scene.cameras[0].world(ci.scene.frames[0]), sceneMatrix());
    if ((m[12] - centre[0]) * best.d[0] + (m[13] - centre[1]) * best.d[1] + (m[14] - centre[2]) * best.d[2] < 0) best.d = best.d.map((v) => -v);
  }
  return best.d;
}
function applyShotCamera() {
  const ci = camItem(); if (!ci) return;
  const sc = ci.scene, cam = sc.cameras[0];
  const mpu = 1 / S.ctx.unit;
  const t = Math.min(sc.end, Math.max(sc.start, S.times[S.frame] - ci.offset));
  const m = mat.mul(cam.world(t), sceneMatrix());
  const f = v3.norm(mat.dir(m, 0, 0, -1)), u = v3.norm(mat.dir(m, 0, 1, 0));
  cam3.fov = 2 * Math.atan(cam.verticalAperture / (2 * cam.focalLength)) * 180 / Math.PI;
  cam3.position.set(m[12] * mpu, m[13] * mpu, m[14] * mpu);
  cam3.up.set(u[0], u[1], u[2]);
  const { c } = sceneCenter(), dist = Math.max(0.5, Math.hypot(c[0] - m[12], c[1] - m[13], c[2] - m[14]) * mpu);
  controls.target.set(cam3.position.x + f[0] * dist, cam3.position.y + f[1] * dist, cam3.position.z + f[2] * dist);
  cam3.lookAt(controls.target); cam3.updateProjectionMatrix();
}
function setView(mode) {
  if (!S.bakes.length) return;
  S.viewMode = mode;
  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === mode));
  const mpu = 1 / S.ctx.unit, up = S.ctx.basis.up;
  cam3.up.set(up[0], up[1], up[2]);
  if (mode === 'camera') { controls.enabled = false; applyShotCamera(); updateFrame(); return; }
  controls.enabled = true; cam3.fov = 40; cam3.updateProjectionMatrix();
  // forward = where the shot camera looks, flattened, in shown space
  let fwd = S.ctx.basis.fwd;
  if (S.sol && !S.before) { const d = mat.dir(S.sol.G, ...fwd); fwd = v3.norm(v3.add(d, up, -v3.dot(d, up))); }
  const right = v3.cross(fwd, up);
  const { c, r } = sceneCenter();
  const C = [c[0] * mpu, c[1] * mpu, c[2] * mpu], dist = Math.max(4.5, r * mpu * 2.6 + 3);
  let dir;
  if (mode === 'side') dir = v3.add(right, up, 0.08);
  else if (mode === 'front') dir = v3.add([-fwd[0], -fwd[1], -fwd[2]], up, 0.08);
  else if (mode === 'top') dir = v3.add(up, fwd, -0.001);
  else if (mode === 'body') dir = v3.add(bodySideDirection(up, fwd, c), up, 0.22);
  else dir = v3.add(v3.add([-fwd[0], -fwd[1], -fwd[2]], right, 0.75), up, 0.45);
  dir = v3.norm(dir);
  controls.target.set(C[0], C[1], C[2]);
  cam3.position.set(C[0] + dir[0] * dist, C[1] + dir[1] * dist, C[2] + dir[2] * dist);
  cam3.lookAt(controls.target); controls.update();
  updateFrame();
}

function tick(now) {
  requestAnimationFrame(tick);
  if (S.recording) return;   // the recorder draws the frames itself
  if (S.playing && S.ctx && S.times.length > 1) {
    const dt = (now - (S.lastT || now)) / 1000; S.lastT = now; S.acc = (S.acc || 0) + dt * S.ctx.fps;
    if (S.acc >= 1) { const step = Math.floor(S.acc); S.acc -= step; S.frame = (S.frame + step) % S.times.length; updateFrame(); }
  } else S.lastT = now;
  if (controls && controls.enabled) controls.update();
  updateGizmo();
  renderer.render(scene3, cam3);
}
requestAnimationFrame(tick);

// ---------------------------------------------------------------- charts
function drawChart() {
  const cv = $('chart'), dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = cv.clientWidth, h = cv.clientHeight; if (!w) return;
  if (cv.width !== w * dpr || cv.height !== h * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  if (!S.sol || !S.bakes.length) return;
  const toCm = 100 / S.ctx.unit, band = S.ctx.opts.band * 100;
  const L = 44, R = 8, T = 8, B = 16, n = S.times.length;
  let lo = -8, hi = 20;
  S.sol.people.forEach((p) => { for (const a of (S.hideRaw ? [p.height] : [p.height, p.rawHeight])) for (let f = 0; f < a.length; f++) { const v = a[f] * toCm; if (v < lo) lo = v; if (v > hi) hi = v; } });
  lo = Math.max(lo, -120); hi = Math.min(hi, 120); const pad = (hi - lo) * 0.06; lo -= pad; hi += pad;
  const X = (i) => L + (w - L - R) * (n > 1 ? i / (n - 1) : 0), Y = (v) => T + (h - T - B) * (1 - (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo));
  g.fillStyle = 'rgba(99,209,136,0.10)'; g.fillRect(L, Y(band), w - L - R, Y(-band) - Y(band));
  g.strokeStyle = '#4fd1b5'; g.lineWidth = 1; g.beginPath(); g.moveTo(L, Y(0)); g.lineTo(w - R, Y(0)); g.stroke();
  g.fillStyle = '#9aa1ad'; g.font = '11px system-ui, sans-serif'; g.textAlign = 'right'; g.textBaseline = 'middle';
  const stepY = (hi - lo) > 120 ? 50 : (hi - lo) > 50 ? 20 : 10;
  for (let v = Math.ceil(lo / stepY) * stepY; v <= hi; v += stepY) { g.fillText(v + ' cm', L - 6, Y(v)); if (v) { g.strokeStyle = '#2a2f38'; g.beginPath(); g.moveTo(L, Y(v)); g.lineTo(w - R, Y(v)); g.stroke(); } }
  S.bakes.forEach((bk, i) => {
    const p = S.sol.people[i], off = bk.item.scene.start + bk.item.offset - S.times[0];
    if (!p) return;
    const line = (a, alpha, width) => {
      g.globalAlpha = alpha; g.strokeStyle = css(bk.color); g.lineWidth = width; g.beginPath();
      for (let f = 0; f < bk.F; f++) { const x = X(f + off), y = Y(a[f] * toCm); if (f) g.lineTo(x, y); else g.moveTo(x, y); }
      g.stroke(); g.globalAlpha = 1;
    };
    if (p.depth && !S.hideRaw) line(p.rawHeight, 0.3, 1);   // as tracked
    line(p.height, 1, 1.5);
  });
  g.strokeStyle = '#e6e8ec'; g.lineWidth = 1; g.beginPath(); g.moveTo(X(S.frame), T); g.lineTo(X(S.frame), h - B); g.stroke();
  g.fillStyle = '#9aa1ad'; g.textAlign = 'left'; g.textBaseline = 'alphabetic';
  g.fillText('lowest point of the body above the floor', L + 4, h - 3);
  cv._x = { L, R, w, n };
}
function chartScrub(e) {
  const cv = $('chart'), m = cv._x; if (!m || m.n < 2) return;
  const r = cv.getBoundingClientRect();
  S.frame = Math.round(Math.min(1, Math.max(0, (e.clientX - r.left - m.L) / (m.w - m.L - m.R))) * (m.n - 1));
  updateFrame();
}
$('chart').addEventListener('pointerdown', (e) => { $('chart').setPointerCapture(e.pointerId); chartScrub(e); });
$('chart').addEventListener('pointermove', (e) => { if (e.buttons) chartScrub(e); });

function drawProfile() {
  const cv = $('profile'), dpr = Math.min(window.devicePixelRatio || 1, 2), w = cv.clientWidth, h = cv.clientHeight; if (!w) return;
  cv.width = w * dpr; cv.height = h * dpr;
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  const pr = S.fit?.profile; if (!pr || !pr.length) return;
  const xs = pr.map((p) => -p.pitch), x0 = Math.min(...xs), x1 = Math.max(...xs), top = Math.max(...pr.map((p) => p.score), 1e-6);
  const X = (v) => 4 + (w - 8) * (v - x0) / (x1 - x0 || 1), Y = (s) => h - 14 - (h - 20) * Math.max(0, s) / top;
  g.strokeStyle = '#4fd1b5'; g.lineWidth = 1.5; g.beginPath();
  [...pr].sort((a, b) => b.pitch - a.pitch).forEach((p, i) => { const x = X(-p.pitch), y = Y(p.score); if (i) g.lineTo(x, y); else g.moveTo(x, y); });
  g.stroke();
  const cur = +$('pitch').value;
  g.strokeStyle = '#e6e8ec'; g.lineWidth = 1; g.beginPath(); g.moveTo(X(cur), 2); g.lineTo(X(cur), h - 14); g.stroke();
  g.fillStyle = '#9aa1ad'; g.font = '10px system-ui, sans-serif'; g.textBaseline = 'alphabetic';
  g.textAlign = 'left'; g.fillText(x0 + '°', 4, h - 2); g.textAlign = 'right'; g.fillText(x1 + '°', w - 4, h - 2);
  g.textAlign = 'center'; g.fillText('fit quality by tilt', w / 2, h - 2);
}

// ---------------------------------------------------------------- loading
function setBusy(text) { S.busy = !!text; $('busy').style.display = text ? 'block' : 'none'; $('busy').textContent = text || ''; }
const nextPaint = () => new Promise((r) => { let done = false; const go = () => { if (!done) { done = true; r(); } }; requestAnimationFrame(() => yieldUI().then(go)); setTimeout(go, 120); });
function msg(el, kind, text) { const d = document.createElement('div'); d.className = 'msg ' + kind; d.textContent = text; $(el).appendChild(d); }

async function addFiles(fileList) {
  const files = [...fileList].filter((f) => /\.(usd|usdc|usdz)$/i.test(f.name));
  $('fileMsgs').innerHTML = '';
  if (!files.length) { msg('fileMsgs', 'bad', 'Please choose .usd, .usdc or .usdz files (text .usda is not supported yet).'); return; }
  for (const file of files) {
    if (S.items.some((it) => it.name === file.name)) continue;
    try {
      setBusy(`Reading ${file.name}…`); await nextPaint();
      const scene = loadScene(await file.arrayBuffer(), file.name);
      if (!scene.people.length) { msg('fileMsgs', 'bad', `${file.name}: no skeleton found. This tool needs a UsdSkel skeleton with animation.`); continue; }
      const item = { file, scene, name: file.name, offset: 0 };
      S.items.push(item);
      for (const person of scene.people) {
        const bk = await bakePerson(person, (p) => setBusy(`Sampling the body in ${file.name}… ${Math.round(p * 100)}%`));
        bk.item = item; bk.move = [0, 0, 0];
        bk.label = file.name.replace(/\.[^.]+$/, '').replace(/_scene$/, '') + (scene.people.length > 1 ? ' · ' + person.skelPath.split('/').pop() : '');
        S.bakes.push(bk);
      }
    } catch (err) { console.error(err); msg('fileMsgs', 'bad', `${file.name}: ${err.message}`); }
  }
  await rebuild(true);
}

function removeItem(item) {
  S.items = S.items.filter((x) => x !== item);
  S.bakes.filter((b) => b.item === item).forEach((b) => b.obj && disposePersonObjects(b.obj));
  S.bakes = S.bakes.filter((b) => b.item !== item);
  $('fileMsgs').innerHTML = '';
  rebuild(true);
}

function readOpts() {
  const numv = (id, d) => { const v = parseFloat($(id).value); return isFinite(v) ? v : d; };
  return {
    ...DEFAULTS,
    band: Math.max(0.005, numv('band', 2.5) / 100), maxRoll: Math.max(0, numv('maxRoll', 5)), maxPitch: Math.min(85, Math.max(5, numv('maxPitch', 60))),
    minCamHeight: Math.max(0, numv('minCam', 0.3)), maxCamHeight: Math.max(0, numv('maxCam', 0)), depthFix: $('depthFix').value, depthHold: Math.max(0.05, numv('depthHold', 0.5)), depthBand: Math.max(0, numv('depthBand', 0.5)) / 100, depthSmooth: Math.max(0.01, numv('depthSmooth', 0.08)), heightOffset: numv('offset', 0) / 100,
    reconcile: $('reconcile').value, reference: Math.max(0, +$('reference').value || 0),
    origin: $('origin').value, yawMode: $('yawMode').value, yaw: numv('yaw', 0),
  };
}

async function rebuild(autoFit) {
  setBusy('');
  if (autoFit) { S.sol = null; S.fit = null; }   // the old result no longer matches the loaded files
  const has = S.bakes.length > 0;
  $('empty').style.display = has ? 'none' : 'flex';
  $('legend').style.display = has ? 'block' : 'none';
  for (const id of ['fitCard', 'placeCard', 'resultCard']) $(id).hidden = !has;
  $('peopleCard').hidden = S.bakes.length < 2;
  $('placeTitle').textContent = (S.bakes.length < 2 ? '3' : '4') + ' · Placement';
  $('resultTitle').textContent = (S.bakes.length < 2 ? '4' : '5') + ' · Result';
  $('play').disabled = $('scrub').disabled = $('recVideo').disabled = !has;
  // file list
  const ul = $('fileList'); ul.innerHTML = '';
  S.bakes.forEach((bk, i) => { bk.color = COLORS[i % COLORS.length]; });
  for (const item of S.items) {
    const li = document.createElement('li'), mine = S.bakes.filter((b) => b.item === item);
    const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = css(mine[0]?.color ?? 0x888888);
    const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = item.name; nm.title = item.name;
    const info = document.createElement('small'); info.textContent = `${item.scene.frames.length} f`;
    const x = document.createElement('button'); x.textContent = '×'; x.title = 'Remove'; x.onclick = () => removeItem(item);
    li.append(sw, nm, info, x); ul.appendChild(li);
  }
  if (!has) { S.sol = null; S.fit = null; S.ctx = null; drawChart(); return; }

  const st = S.items[0].scene.stage;
  const camItem = S.items.find((it) => it.scene.cameras.length);
  const cam = camItem ? cameraInfo(camItem.scene) : null;
  S.ctx = { unit: 1 / st.metersPerUnit, fps: st.timeCodesPerSecond, cam, basis: tiltBasis(st.upAxis, cam?.fwd), opts: readOpts() };
  $('pitchLabel').textContent = cam ? 'Camera looks down (°)' : 'Floor tilt, forward (°)';
  $('vCamera').disabled = !cam;
  $('depthFix').disabled = !cam; if (!cam) $('depthFix').value = 'off';
  if (!cam) { for (const opt of $('reconcile').options) if (opt.value === 'scale') opt.disabled = true; if ($('reconcile').value === 'scale') $('reconcile').value = 'lift'; }
  // file-level notes
  for (const it of S.items) {
    if (it.scene.stage.upAxis !== st.upAxis || Math.abs(it.scene.stage.metersPerUnit - st.metersPerUnit) > 1e-9) msg('fileMsgs', 'warn', `${it.name} uses a different up axis or unit than ${S.items[0].name}; the merge will be wrong.`);
    if (it !== camItem && it.scene.cameras.length && cam) {
      const c2 = cameraInfo(it.scene), d = Math.hypot(c2.pos[0] - cam.pos[0], c2.pos[1] - cam.pos[1], c2.pos[2] - cam.pos[2]) / S.ctx.unit;
      const ang = Math.acos(Math.min(1, v3.dot(c2.fwd, cam.fwd))) * 180 / Math.PI;
      if (d > 0.05 || ang > 2) msg('fileMsgs', 'warn', `${it.name}: its camera differs from the one in ${camItem.name} (${(d * 100).toFixed(0)} cm, ${ang.toFixed(1)}°). Merging only makes sense for files tracked from the same shot.`);
    }
  }
  if (S.bakes.some((b) => !b.usesMesh)) msg('fileMsgs', 'warn', 'No skinned mesh found for at least one skeleton, so joints are used instead. Joints sit a few cm above the sole: use "Raise floor" with a negative value to compensate.');
  if (cam && cam.travel / S.ctx.unit > 0.3) msg('fileMsgs', 'warn', 'The camera moves through the scene. The fit still works if the tracking is in one consistent world space, but "Scale about camera" is not meaningful.');

  // timeline
  if (S.items.length < 2) for (const it of S.items) it.offset = 0;
  recomputeTimes();
  buildTracks();

  // 3D objects
  cam3.up.set(...S.ctx.basis.up);
  if (controls) controls.dispose();
  controls = new OrbitControls(cam3, renderer.domElement); controls.enableDamping = true; controls.dampingFactor = 0.12;
  world.scale.setScalar(st.metersPerUnit);
  buildGround(S.ctx.unit, st.upAxis);
  for (const bk of S.bakes) { if (bk.obj) disposePersonObjects(bk.obj); bk.obj = buildPersonObjects(bk); }
  S.selected = -1; orientGizmo(); setBlue(S.blue);
  // people controls
  const ref = $('reference'), keep = ref.value; ref.innerHTML = '';
  S.bakes.forEach((bk, i) => { const o = document.createElement('option'); o.value = i; o.textContent = bk.label; ref.appendChild(o); });
  if (keep && +keep < S.bakes.length) ref.value = keep;
  $('peopleMsgs').innerHTML = '';
  checkDuplicates();

  resize();
  if (autoFit) await runFit(true); else applySolve(true);
}

function checkDuplicates() {
  for (let a = 0; a < S.bakes.length; a++) for (let b = a + 1; b < S.bakes.length; b++) {
    const A = S.bakes[a], B = S.bakes[b];
    if (A.person.J !== B.person.J) continue;
    const n = Math.min(A.F, B.F), J = A.person.J, ja = new Float64Array(J * 16), jb = new Float64Array(J * 16);
    const hips = [], pose = [];
    for (let k = 0; k < 16; k++) {
      const f = Math.floor((k + 0.5) * n / 16);
      A.person.jointWorld(f, ja); B.person.jointWorld(f, jb);
      hips.push(Math.hypot(ja[12] - jb[12], ja[13] - jb[13], ja[14] - jb[14]));
      const d = []; for (let j = 0; j < J; j++) d.push(Math.hypot((ja[j * 16 + 12] - ja[12]) - (jb[j * 16 + 12] - jb[12]), (ja[j * 16 + 13] - ja[13]) - (jb[j * 16 + 13] - jb[13]), (ja[j * 16 + 14] - ja[14]) - (jb[j * 16 + 14] - jb[14])));
      pose.push(d.sort((p, q) => p - q)[J >> 1]);
    }
    const med = (x) => x.sort((p, q) => p - q)[x.length >> 1] / S.ctx.unit;
    const h = med(hips), p = med(pose);
    if (h < 0.05 && p < 0.03) msg('peopleMsgs', 'bad', `"${A.label}" and "${B.label}" are the same motion (hips ${(h * 100).toFixed(0)} cm apart, identical pose). This looks like one person exported twice.`);
    else if (h < 0.45 && p < 0.2) msg('peopleMsgs', 'warn', `"${A.label}" and "${B.label}" overlap for most of the clip: hips are typically ${(h * 100).toFixed(0)} cm apart and the poses differ by only ${(p * 100).toFixed(0)} cm. Two bodies can hardly be that close, so either one dancer was tracked twice or the depth of one track is off. Check the source tracking.`);
  }
}

async function runFit(pickReference) {
  if (!S.bakes.length || S.busy) return;
  S.ctx.opts = readOpts();
  setBusy('Finding the floor…'); await nextPaint();
  try {
    S.fit = await fitGround(S.bakes, S.ctx, (p) => setBusy(`Finding the floor… ${Math.round(p * 100)}%`));
    $('pitch').value = (-S.fit.pitch).toFixed(2); $('roll').value = S.fit.roll.toFixed(2);
  } finally { setBusy(''); }
  if (pickReference === true && S.bakes.length > 1) {
    // start with the person whose floor is the most certain as the reference
    const trial = solve(S.bakes, S.ctx, S.fit.pitch, S.fit.roll);
    let best = 0; trial.people.forEach((p, i) => { if (p.score > trial.people[best].score) best = i; });
    $('reference').value = best;
  }
  applySolve(true);
}

function applySolve(resetView) {
  if (!S.bakes.length) return;
  S.ctx.opts = readOpts();
  const pitch = -(parseFloat($('pitch').value) || 0), roll = parseFloat($('roll').value) || 0;
  S.sol = solve(S.bakes, S.ctx, pitch, roll);
  const sol = S.sol, u = S.ctx.unit;
  // result table
  const tb = $('stats');
  const multi = S.bakes.length > 1;
  tb.innerHTML = `<tr><th>${multi ? 'Person' : 'Clip'}</th><th title="Frames whose lowest point is within the contact tolerance of the floor">on floor</th><th title="Frames that dip below the floor">below</th><th>worst</th>${multi ? '<th>fix</th>' : ''}</tr>`;
  $('resultMsgs').innerHTML = ''; $('fitMsgs').innerHTML = '';
  sol.people.forEach((p, i) => {
    const tr = document.createElement('tr');
    const fix = i === sol.ref ? 'ref' : sol.mode === 'scale' ? `×${p.scale.toFixed(3)}` : sol.mode === 'lift' ? `${(p.shift * 100).toFixed(1)} cm` : '–';
    const cells = [S.bakes[i].label, `${Math.round(p.stats.inBand * 100)}%`, `${Math.round(p.stats.below * 100)}%`, p.stats.worst > 0 ? `${(p.stats.worst * 100).toFixed(1)} cm` : '–'];
    if (multi) cells.push(fix);
    cells.forEach((c, k) => { const td = document.createElement('td'); td.textContent = c; if (k === 0) { td.style.color = css(S.bakes[i].color); td.style.maxWidth = '120px'; td.style.overflow = 'hidden'; td.style.textOverflow = 'ellipsis'; td.style.whiteSpace = 'nowrap'; td.title = c; } tr.appendChild(td); });
    tb.appendChild(tr);
    if (p.depth && p.depthMax > 0.03) msg('resultMsgs', 'good', `${S.bakes[i].label}: planted hands and feet are pinned where their line of sight meets the floor; for that the body was shifted in ${Math.round(p.depthMoved * 100)}% of frames (up to ${p.depthMax.toFixed(2)} m). The pose is unchanged. Dim line in the chart = before.`);
    if (p.stats.below > 0.05) msg('resultMsgs', 'warn', `${S.bakes[i].label}: ${Math.round(p.stats.below * 100)}% of frames dip below the floor, by up to ${(p.stats.worst * 100).toFixed(0)} cm. ` + (p.depth ? `These are not clear planted contacts (spins, steps, quick changes), so they were left as tracked. Lower "Contact must hold" under Drift fix limits to correct more.` : `Turn on "Stop drift" to pin planted hands and feet.`));
    if (multi && i !== sol.ref && sol.mode === 'scale' && Math.abs(p.scale - 1) > 0.05) msg('resultMsgs', 'warn', `${S.bakes[i].label} is scaled by ${((p.scale - 1) * 100).toFixed(1)}% to reach the shared floor. If that looks wrong, try "Move up / down" or another reference person.`);
    if (p.consensus < 0.2) msg('resultMsgs', 'warn', `${S.bakes[i].label}: only ${Math.round(p.consensus * 100)}% of frames agree on a floor level, so this person's floor is uncertain.`);
  });
  // fit confidence
  if (sol.camHeight !== null) msg('fitMsgs', 'good', `Camera is ${sol.camHeight.toFixed(2)} m above the floor.`);
  if (S.fit) {
    const wdt = S.fit.interval[1] - S.fit.interval[0];
    const manual = Math.abs(-S.fit.pitch - parseFloat($('pitch').value)) > 0.13 || Math.abs(S.fit.roll - parseFloat($('roll').value)) > 0.13;
    if (manual) msg('fitMsgs', 'warn', `Tilt set by hand (auto fit suggested ${(-S.fit.pitch).toFixed(2)}° / ${S.fit.roll.toFixed(2)}°).`);
    else if (S.fit.score < 0.2 || wdt > 9) msg('fitMsgs', 'warn', `Low confidence: tilts from ${(-S.fit.interval[1]).toFixed(0)}° to ${(-S.fit.interval[0]).toFixed(0)}° explain the motion almost equally well. Check the side view, or type the tilt from another clip shot with the same camera.`);
    if (!manual && Math.abs(Math.abs(S.fit.roll) - S.ctx.opts.maxRoll) < 0.01 && S.ctx.opts.maxRoll > 0) msg('fitMsgs', 'warn', `Roll stopped at the ±${S.ctx.opts.maxRoll}° limit. Raise "Max roll" if the camera really was tilted sideways.`);
  }
  $('reconcileNote').textContent = sol.mode === 'scale' ? 'Each tracked person has an own depth scale. Scaling about the camera puts everyone on one floor without changing how the shot looks through the camera.'
    : sol.mode === 'lift' ? 'People keep their size and tracked distance; each is moved straight up or down onto the floor.' : 'People stay exactly as tracked. Only the reference person is guaranteed to stand on the floor.';
  $('matrix').value = [0, 1, 2, 3].map((r) => [0, 1, 2, 3].map((c) => (+sol.G[r * 4 + c].toFixed(9))).join(', ')).join('\n');
  drawProfile(); updateTrails();
  if (resetView) setView(S.viewMode === 'camera' ? 'persp' : S.viewMode); else updateFrame();
}

// ---------------------------------------------------------------- time tracks (one bar per file)
function recomputeTimes(keepTime) {
  const start = Math.min(...S.items.map((i) => i.scene.start + i.offset)), end = Math.max(...S.items.map((i) => i.scene.end + i.offset));
  S.times = []; for (let t = start; t <= end; t++) S.times.push(t);
  S.frame = keepTime === undefined ? Math.min(S.frame, S.times.length - 1) : Math.min(S.times.length - 1, Math.max(0, keepTime - start));
  $('scrub').max = S.times.length - 1;
}
// the axis of the tracks is fixed (half a clip of room on both sides), so bars do not jump while dragged
function trackAxis() {
  const lo = Math.min(...S.items.map((i) => i.scene.start)), hi = Math.max(...S.items.map((i) => i.scene.end)), len = Math.max(1, hi - lo);
  return { a0: lo - len * 0.5, a1: hi + len * 0.5 };
}
function setOffset(item, value) {
  const { a0, a1 } = trackAxis(), now = S.times[S.frame];
  item.offset = Math.round(Math.min(a1 - item.scene.end, Math.max(a0 - item.scene.start, value || 0)));
  recomputeTimes(now);
  updateFrame();
}
function buildTracks() {
  const box = $('tracks'); box.innerHTML = '';
  box.style.display = S.items.length > 1 ? 'block' : 'none';
  if (S.items.length < 2) return;
  for (const item of S.items) {
    const color = css(S.bakes.find((b) => b.item === item)?.color ?? 0x888888);
    const row = document.createElement('div'); row.className = 'track';
    const tl = document.createElement('span'); tl.className = 'tl'; tl.textContent = item.name.replace(/\.[^.]+$/, ''); tl.title = item.name; tl.style.color = color;
    const lane = document.createElement('div'); lane.className = 'lane';
    const clip = document.createElement('div'); clip.className = 'clip'; clip.style.background = color;
    const head = document.createElement('div'); head.className = 'head';
    const inp = document.createElement('input'); inp.type = 'number'; inp.step = 1; inp.title = 'Start this person later (+) or earlier (-), in frames';
    const unit = document.createElement('small'); unit.textContent = 'f';
    lane.append(clip, head); row.append(tl, lane, inp, unit); box.appendChild(row);
    item.ui = { clip, head, inp };
    inp.addEventListener('change', () => setOffset(item, parseFloat(inp.value)));
    let base = null;
    clip.addEventListener('pointerdown', (e) => { clip.setPointerCapture(e.pointerId); base = { x: e.clientX, off: item.offset }; e.preventDefault(); });
    clip.addEventListener('pointermove', (e) => { if (!base) return; const { a0, a1 } = trackAxis(); setOffset(item, base.off + (e.clientX - base.x) / lane.clientWidth * (a1 - a0)); });
    const end = () => { base = null; }; clip.addEventListener('pointerup', end); clip.addEventListener('pointercancel', end);
  }
  updateTracks();
}
function updateTracks() {
  if (S.items.length < 2) return;
  const { a0, a1 } = trackAxis(), w = a1 - a0;
  for (const item of S.items) {
    if (!item.ui) continue;
    item.ui.clip.style.left = (100 * (item.scene.start + item.offset - a0) / w) + '%';
    item.ui.clip.style.width = (100 * (item.scene.end - item.scene.start) / w) + '%';
    item.ui.head.style.left = (100 * (S.times[S.frame] - a0) / w) + '%';
    if (document.activeElement !== item.ui.inp) item.ui.inp.value = item.offset;
  }
}

// ---------------------------------------------------------------- move gizmo
// Click a person to select them. A gizmo appears on the floor under their hips, like the move tool
// in Blender: the red arrow moves along X, the green arrow along Y, the white ring moves freely.
const raycaster = new THREE.Raycaster(); raycaster.params.Line = { threshold: 0.06 };
const gizmo = new THREE.Group(); gizmo.visible = false; world.add(gizmo);
const handles = [];
const HOVER = 0xfff06a;
const gizmoMat = (color, opacity = 1) => new THREE.MeshBasicMaterial({ color, depthTest: false, depthWrite: false, transparent: true, opacity, side: THREE.DoubleSide });
function makeArrow(color, name) {
  const g = new THREE.Group();
  const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 0.7, 12), gizmoMat(color)); shaft.position.y = 0.53;
  const head = new THREE.Mesh(new THREE.ConeGeometry(0.06, 0.2, 16), gizmoMat(color)); head.position.y = 0.98;
  const grab = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.92, 8), gizmoMat(color, 0)); grab.position.y = 0.62;   // fat invisible target
  for (const m of [shaft, head, grab]) { m.renderOrder = 20; m.userData.handle = name; }
  g.add(shaft, head, grab); g.userData = { parts: [shaft, head], color, name };
  handles.push(grab);
  return g;
}
const arrowX = makeArrow(0xff4d5a, 'x'), arrowY = makeArrow(0x6fdc5a, 'y');
const ring = new THREE.Mesh(new THREE.RingGeometry(0.1, 0.135, 40), gizmoMat(0xffffff));
const disc = new THREE.Mesh(new THREE.CircleGeometry(0.135, 24), gizmoMat(0xffffff, 0.14));
const center = new THREE.Group(); center.add(disc, ring); center.userData = { parts: [ring], color: 0xffffff, name: 'free' };
for (const m of [ring, disc]) { m.renderOrder = 21; m.userData.handle = 'free'; }
handles.push(disc);
gizmo.add(arrowX, arrowY, center);
// the two floor axes in grounded space: X, and Y (Z-up stages) or Z (Y-up stages)
const floorAxes = () => ({ x: [1, 0, 0], y: S.ctx.basis.upAxis === 'Z' ? [0, 1, 0] : [0, 0, 1] });
function orientGizmo() {
  arrowX.rotation.set(0, 0, -Math.PI / 2);                       // cylinder axis (local Y) onto +X
  if (S.ctx.basis.upAxis === 'Z') arrowY.rotation.set(0, 0, 0); else arrowY.rotation.set(Math.PI / 2, 0, 0);
}
function updateGizmo() {
  const i = S.selected, bk = S.bakes[i];
  if (i === undefined || i < 0 || !bk || !S.sol || S.before) { gizmo.visible = false; return; }
  const f = frameOf(bk), up = S.ctx.basis.up;
  const p = mat.point(personMatrix(i, f), bk.root[f * 3], bk.root[f * 3 + 1], bk.root[f * 3 + 2]);
  const h = p[0] * up[0] + p[1] * up[1] + p[2] * up[2];
  gizmo.position.set(p[0] - h * up[0], p[1] - h * up[1], p[2] - h * up[2]);      // on the floor, under the hips
  const mpu = 1 / S.ctx.unit;
  const d = Math.hypot(cam3.position.x - gizmo.position.x * mpu, cam3.position.y - gizmo.position.y * mpu, cam3.position.z - gizmo.position.z * mpu);
  gizmo.scale.setScalar(d * 0.13 * Math.tan(cam3.fov * Math.PI / 360) / Math.tan(20 * Math.PI / 180) / cam3.zoom * S.ctx.unit);   // constant size on screen
  center.quaternion.copy(cam3.quaternion);                                         // the ring faces the viewer
  gizmo.visible = true;
}
// Blue mesh mode: a plain preview look. Grey background, every mesh in the same opaque blue,
// and nothing else in the picture (no grid, skeleton, contact points or camera outline).
function setBlue(on) {
  S.blue = !!on;
  $('blueMode').classList.toggle('on', S.blue);
  scene3.background.set(S.blue ? BLUE_BG : DARK_BG);
  hemi.intensity = S.blue ? BLUE_LIGHT.hemi : 1.6; sun.intensity = S.blue ? 0 : 1.4; headLight.intensity = S.blue ? BLUE_LIGHT.head : 0;
  for (const bk of S.bakes) {
    const m = bk.obj && bk.obj.mesh; if (!m) continue;
    m.material.color.set(S.blue ? BLUE_MESH : bk.color);
    m.material.transparent = !S.blue; m.material.opacity = S.blue ? 1 : 0.88; m.material.roughness = S.blue ? 0.85 : 0.75;
    m.material.needsUpdate = true;
  }
  $('legend').style.display = S.blue || !S.bakes.length ? 'none' : 'block';
  if (S.blue && S.selected >= 0) select(-1);
  if (S.bakes.length && S.ctx) updateFrame();
}
function select(i) {
  S.selected = i;
  S.bakes.forEach((bk, k) => bk.obj && bk.obj.skel.material.color.set(k === i ? HOVER : 0xffffff));
  updateGizmo();
}
let dragging = null, downAt = null, hovered = null;
function pointerRay(e) {
  const r = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), cam3);
}
function pickHandle(e) {
  if (!gizmo.visible) return null;
  pointerRay(e); gizmo.updateMatrixWorld(true);
  const hit = raycaster.intersectObjects(handles, false)[0];
  return hit ? hit.object.userData.handle : null;
}
function pickPerson(e) {
  pointerRay(e);
  const targets = [];
  S.bakes.forEach((bk, i) => { const o = bk.obj.mesh && bk.obj.mesh.visible ? bk.obj.mesh : bk.obj.skel; o.geometry.computeBoundingSphere(); o.userData.person = i; targets.push(o); });
  const hit = raycaster.intersectObjects(targets, false)[0];
  return hit ? hit.object.userData.person : -1;
}
function setHover(name) {
  if (hovered === name) return;
  hovered = name;
  for (const g of [arrowX, arrowY, center]) for (const m of g.userData.parts) m.material.color.set(g.userData.name === name ? HOVER : g.userData.color);
  if (!dragging) renderer.domElement.style.cursor = name ? 'grab' : '';
}
function showMoves() {
  const u = S.ctx ? S.ctx.unit : 1, parts = [];
  S.bakes.forEach((bk) => { const m = bk.move; if (m[0] || m[1] || m[2]) parts.push(bk.label + ': ' + m.filter((_, k) => S.ctx.basis.up[k] === 0).map((v) => (v / u >= 0 ? '+' : '') + (v / u).toFixed(2)).join(', ') + ' m'); });
  $('moveInfo').textContent = parts.length ? 'Moved on the floor — ' + parts.join(' · ') : 'Click a person, then drag the red (X) or green (Y) arrow, or the white ring, to move them on the floor.';
}
// registered before the orbit controls exist, so it runs first and can switch them off for a gizmo drag
renderer.domElement.addEventListener('pointerdown', (e) => {
  if (!S.sol || S.before || e.button !== 0 || !S.bakes.length) return;
  downAt = [e.clientX, e.clientY];
  const handle = pickHandle(e);
  if (handle) {
    const up = new THREE.Vector3(...S.ctx.basis.up), at = gizmo.getWorldPosition(new THREE.Vector3());
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(up, at);
    const start = raycaster.ray.intersectPlane(plane, new THREE.Vector3());
    if (!start) return;
    dragging = { i: S.selected, mode: handle, plane, start, base: [...S.bakes[S.selected].move] };
    if (controls) controls.enabled = false;
    renderer.domElement.setPointerCapture(e.pointerId);
    renderer.domElement.style.cursor = 'grabbing';
    return;
  }
  const person = pickPerson(e);
  if (person >= 0) { select(person); downAt = null; }
});
renderer.domElement.addEventListener('pointermove', (e) => {
  if (!dragging) { if (!e.buttons && S.sol && !S.before) setHover(pickHandle(e)); return; }
  pointerRay(e);
  const p = raycaster.ray.intersectPlane(dragging.plane, new THREE.Vector3());
  if (!p) return;
  const u = S.ctx.unit, up = S.ctx.basis.up;
  let d = [(p.x - dragging.start.x) * u, (p.y - dragging.start.y) * u, (p.z - dragging.start.z) * u];
  const along = d[0] * up[0] + d[1] * up[1] + d[2] * up[2];
  d = [d[0] - along * up[0], d[1] - along * up[1], d[2] - along * up[2]];          // stay on the floor
  if (dragging.mode !== 'free') {                                                   // keep only the part along the arrow
    const a = floorAxes()[dragging.mode], t = d[0] * a[0] + d[1] * a[1] + d[2] * a[2];
    d = [a[0] * t, a[1] * t, a[2] * t];
  }
  S.bakes[dragging.i].move = [dragging.base[0] + d[0], dragging.base[1] + d[1], dragging.base[2] + d[2]];
  updateTrails(); updateFrame(); showMoves();
});
const endDrag = (e) => {
  if (dragging) { dragging = null; renderer.domElement.style.cursor = hovered ? 'grab' : ''; if (controls) controls.enabled = S.viewMode !== 'camera'; return; }
  // a plain click on empty space clears the selection
  if (downAt && e && Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) < 4 && S.selected >= 0 && pickPerson(e) < 0) select(-1);
  downAt = null;
};
renderer.domElement.addEventListener('pointerup', endDrag);
renderer.domElement.addEventListener('pointercancel', () => endDrag(null));
window.addEventListener('keydown', (e) => { if (e.code === 'Escape' && S.selected >= 0) select(-1); });
$('resetMoves').onclick = () => { for (const bk of S.bakes) bk.move = [0, 0, 0]; if (S.sol) { updateTrails(); updateFrame(); } showMoves(); };

// ---------------------------------------------------------------- export
function outputBase() {
  const names = S.items.map((i) => i.name.replace(/\.[^.]+$/, ''));
  if (names.length === 1) return names[0] + '_grounded';
  let p = names[0]; for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
  p = p.replace(/[_\-. ]+$/, '');
  return (p.length >= 2 ? p : names[0]) + '_merged_grounded';
}
function layerText() {
  const items = S.items.map((it) => ({ scene: it.scene, fileName: it.name, offset: it.offset, people: S.bakes.map((b, i) => ({ person: b.person, sol: S.sol.people[i], move: b.move, b })).filter((x) => x.b.item === it) }));
  // the reference person's file goes first so its camera is the one that is kept
  const refItem = S.bakes[S.sol.ref].item; items.sort((a, b) => (b.scene === refItem.scene) - (a.scene === refItem.scene));
  return buildLayer(items, S.sol, { up: S.ctx.basis.up });
}
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
// ---------------------------------------------------------------- video export
// Records the whole clip from the current view, frame by frame (never in real time, so no frame is
// dropped), and returns it as a video file. H.264 in an .mp4 where the browser can encode it,
// otherwise the browser's own recorder.
const MUXER_URL = 'https://cdn.jsdelivr.net/npm/mp4-muxer@5.2.2/build/mp4-muxer.mjs';
async function renderVideo() {
  const fps = S.ctx.fps, n = S.times.length, state = S.recording = { cancel: false };
  // 1280 wide; the shot camera keeps its own shape, other views keep the shape of the viewport
  const ci = camItem();
  let aspect = view.clientWidth / Math.max(1, view.clientHeight);
  if (S.viewMode === 'camera' && ci) { const c = ci.scene.cameras[0]; aspect = c.horizontalAperture / c.verticalAperture; }
  const W = 1280, H = Math.max(2, Math.round(W / aspect / 2) * 2);
  const wasPlaying = S.playing, frame0 = S.frame, pr = renderer.getPixelRatio();
  S.playing = false; select(-1);
  let blob = null, ext = 'mp4';
  try {
    renderer.domElement.style.objectFit = 'contain';   // keeps the picture's shape on screen while it records
    renderer.setPixelRatio(1); renderer.setSize(W, H, false); cam3.aspect = W / H; cam3.updateProjectionMatrix();
    const draw = (i) => { S.frame = i; updateFrame(); updateGizmo(); renderer.render(scene3, cam3); };
    const config = { codec: 'avc1.640028', width: W, height: H, bitrate: 10e6, framerate: fps };
    let mux = null, direct = typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
    if (direct) { try { direct = (await VideoEncoder.isConfigSupported(config)).supported; } catch { direct = false; } }
    if (direct) { try { mux = await import(MUXER_URL); } catch { direct = false; } }
    if (direct) {
      const muxer = new mux.Muxer({ target: new mux.ArrayBufferTarget(), video: { codec: 'avc', width: W, height: H, frameRate: fps }, fastStart: 'in-memory' });
      let failed = null;
      const enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => { failed = e; } });
      enc.configure(config);
      for (let i = 0; i < n && !state.cancel && !failed; i++) {
        draw(i);
        const frame = new VideoFrame(renderer.domElement, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) });
        enc.encode(frame, { keyFrame: i % Math.max(1, Math.round(fps * 2)) === 0 }); frame.close();
        if (i % 4 === 0 || enc.encodeQueueSize > 6) { setBusy(`Recording video… ${Math.round(100 * i / n)}%`); await yieldUI(); while (enc.encodeQueueSize > 6 && !failed) await yieldUI(); }
      }
      if (failed) throw failed;
      if (!state.cancel) { await enc.flush(); muxer.finalize(); blob = new Blob([muxer.target.buffer], { type: 'video/mp4' }); }
      enc.close();
    } else {
      const type = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm'].find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t));
      if (!type) throw new Error('this browser cannot record video');
      ext = type.startsWith('video/mp4') ? 'mp4' : 'webm';
      const stream = renderer.domElement.captureStream(0), track = stream.getVideoTracks()[0], parts = [];
      const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 10e6 });
      rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
      const stopped = new Promise((r) => { rec.onstop = r; });
      rec.start();
      const t0 = performance.now();   // this recorder stamps frames by the clock, so each frame waits for its own time
      for (let i = 0; i < n && !state.cancel; i++) { draw(i); track.requestFrame(); setBusy(`Recording video… ${Math.round(100 * i / n)}%`); await new Promise((r) => setTimeout(r, Math.max(0, t0 + (i + 1) * 1000 / fps - performance.now()))); }
      rec.stop(); await stopped; track.stop();
      if (!state.cancel) blob = new Blob(parts, { type });
    }
  } finally {
    renderer.setPixelRatio(pr); S.recording = null; resize();
    S.frame = Math.min(frame0, S.times.length - 1); updateFrame(); S.playing = wasPlaying; setBusy('');
  }
  return blob ? { blob, ext, width: W, height: H, frames: n, fps } : null;
}
$('recVideo').onclick = async () => {
  if (S.recording) { S.recording.cancel = true; return; }   // second click stops
  if (!S.bakes.length || S.busy) return;
  const btn = $('recVideo'); btn.textContent = 'Stop'; btn.classList.add('on');
  try {
    const v = await renderVideo();
    if (v) download(v.blob, outputBase().replace(/_grounded$/, '') + (S.blue ? '_blue_mesh.' : '_preview.') + v.ext);
  } catch (err) { console.error(err); msg('resultMsgs', 'bad', 'Video export failed: ' + err.message); }
  finally { btn.textContent = 'Export video'; btn.classList.remove('on'); }
};

$('saveUsda').onclick = () => {
  if (!S.sol) return;
  const { text, warnings } = layerText();
  warnings.forEach((w) => msg('resultMsgs', 'warn', w));
  download(new Blob([text], { type: 'text/plain' }), outputBase() + '.usda');
};
$('saveUsdz').onclick = async () => {
  if (!S.sol || S.busy) return;
  if (S.items.some((i) => /\.usdz$/i.test(i.name))) { msg('resultMsgs', 'bad', 'A .usdz cannot be packed inside another .usdz. Use the .usda layer instead.'); return; }
  try {
    const { text, warnings } = layerText();
    warnings.forEach((w) => msg('resultMsgs', 'warn', w));
    const base = outputBase();
    const files = [{ name: base + '.usda', blob: new Blob([text]) }, ...S.items.map((i) => ({ name: i.name, blob: i.file }))];
    const blob = await buildUsdz(files, (p) => setBusy(`Packing .usdz… ${Math.round(p * 100)}%`));
    download(blob, base + '.usdz');
  } catch (err) { console.error(err); msg('resultMsgs', 'bad', err.message); } finally { setBusy(''); }
};
$('copyMatrix').onclick = () => navigator.clipboard?.writeText($('matrix').value);

// ---------------------------------------------------------------- wiring
const drop = $('drop');
drop.onclick = () => $('fileInput').click();
$('fileInput').onchange = (e) => { addFiles(e.target.files); e.target.value = ''; };
for (const ev of ['dragenter', 'dragover']) window.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); });
for (const ev of ['dragleave', 'drop']) window.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); });
window.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files); });

$('autoFit').onclick = () => runFit(false);
for (const id of ['pitch', 'roll', 'offset', 'band', 'depthFix', 'depthHold', 'depthBand', 'depthSmooth', 'reconcile', 'reference', 'origin', 'yawMode', 'yaw']) $(id).addEventListener('change', () => applySolve(id === 'origin' || id === 'yawMode' || id === 'yaw'));
for (const id of ['maxRoll', 'maxPitch', 'minCam', 'maxCam']) $(id).addEventListener('change', () => runFit(false));
for (const id of ['showMesh', 'showSkel', 'showContacts']) $(id).addEventListener('change', updateFrame);
document.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => setView(b.dataset.view)));
const setBefore = (v) => { S.before = v; $('vBefore').classList.toggle('on', v); $('vAfter').classList.toggle('on', !v); if (S.sol) { updateTrails(); setView(S.viewMode); } };
$('vBefore').onclick = () => setBefore(true); $('vAfter').onclick = () => setBefore(false);
$('blueMode').onclick = () => setBlue(!S.blue);
$('play').onclick = () => { S.playing = !S.playing; $('play').textContent = S.playing ? 'Pause' : 'Play'; };
$('scrub').oninput = (e) => { S.frame = +e.target.value; updateFrame(); };
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA' || !S.times.length) return;
  if (e.code === 'Space') { e.preventDefault(); $('play').click(); }
  if (e.code === 'ArrowRight') { S.frame = Math.min(S.times.length - 1, S.frame + 1); updateFrame(); }
  if (e.code === 'ArrowLeft') { S.frame = Math.max(0, S.frame - 1); updateFrame(); }
});

// ?files=a.usd,b.usd loads files by URL (same origin or CORS-enabled), handy for demos and testing
const q = new URLSearchParams(location.search).get('files');
if (q) (async () => {
  const files = [];
  for (const url of q.split(',')) {
    try { setBusy(`Downloading ${url}…`); const r = await fetch(url); if (!r.ok) throw new Error(r.status); files.push(new File([await r.blob()], url.split('/').pop())); }
    catch (err) { msg('fileMsgs', 'bad', `Could not load ${url}: ${err.message}`); }
  }
  setBusy(''); if (files.length) addFiles(files);
})();

// link to the repository when served from GitHub Pages
{
  const host = location.hostname.match(/^(.+)\.github\.io$/), link = $('repoLink');
  if (host) link.href = `https://github.com/${host[1]}/${location.pathname.split('/')[1] || ''}`; else link.hidden = true;
}

resize();
S.api = { updateFrame, updateTrails, setView, applySolve, setBefore, drawChart, resize, renderer, scene3, cam3, setOffset, select, gizmo, setBlue, renderVideo, lights: { hemi, sun, headLight } };
window.__app = S; // for debugging in the console
