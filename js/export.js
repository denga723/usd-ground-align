// Writes the result as a small text layer (.usda) that sits on top of the untouched source
// files, and optionally packs layer + sources into one .usdz.

import { mat } from './scene.js';

const num = (x) => { if (!isFinite(x)) return '0'; const r = Math.abs(x) < 1e-12 ? 0 : x; return String(+r.toPrecision(15)); };
const matrixText = (m) => '( ' + [0, 1, 2, 3].map((r) => '(' + [0, 1, 2, 3].map((c) => num(m[r * 4 + c])).join(', ') + ')').join(', ') + ' )';
const quote = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
const tokenArray = (a) => '[' + a.map(quote).join(', ') + ']';
export const identifier = (s) => { let r = s.replace(/[^A-Za-z0-9_]/g, '_'); if (!/^[A-Za-z_]/.test(r)) r = '_' + r; return r || '_'; };

export const GROUND_OP = 'xformOp:transform:groundAlign';
const SCALE_OP = 'xformOp:transform:sharedFloor';
const DEPTH_OP = 'xformOp:translate:depthFix';
const MOVE_OP = 'xformOp:translate:placement';

// A tiny tree of "over" prims that prints itself as usda.
class Node {
  constructor(name, head = 'over') { this.name = name; this.head = head; this.meta = []; this.lines = []; this.kids = new Map(); }
  child(name) { if (!this.kids.has(name)) this.kids.set(name, new Node(name)); return this.kids.get(name); }
  at(parts) { let n = this; for (const p of parts) n = n.child(p); return n; }
  empty() { return !this.meta.length && !this.lines.length && [...this.kids.values()].every((k) => k.empty()); }
  print(ind = '') {
    let s = `${ind}${this.head} ${quote(this.name)}`;
    if (this.meta.length) s += ' (\n' + this.meta.map((l) => `${ind}    ${l}\n`).join('') + `${ind})`;
    s += `\n${ind}{\n`;
    s += this.lines.map((l) => l.split('\n').map((x) => `${ind}    ${x}`).join('\n') + '\n').join('');
    const kids = [...this.kids.values()].filter((k) => !k.empty());
    if (this.lines.length && kids.length) s += '\n';
    s += kids.map((k) => k.print(ind + '    ')).join('\n');
    return s + `${ind}}\n`;
  }
}

const NOT_XFORMABLE = new Set(['', 'Scope', 'Material', 'Shader', 'NodeGraph', 'SkelAnimation', 'BlendShape', 'GeomSubset']);

// items: [{ scene, fileName, offset, people: [{ person, sol, move }] }]   (sol = entry of solve().people)
// offset: time shift of that file in frames (merge only); move: shift on the floor, in grounded space
// result: output of solve()
export function buildLayer(items, result, opts = {}) {
  const first = items[0].scene.stage;
  const merge = items.length > 1;
  const off = (i) => (merge ? Math.round(i.offset || 0) : 0);
  const start = Math.min(...items.map((i) => i.scene.start + off(i))), end = Math.max(...items.map((i) => i.scene.end + off(i)));
  const G = result.G;
  const warnings = [];
  const roots = [];
  let defaultPrim;

  // ops for one person, placed on that person's SkelRoot prim
  const personOps = (node, stage, person, sol, frames, move, shift = 0) => {
    const path = person.skelRoot;
    const existing = stage.xformOps(path);
    const order = [];
    // transform of the SkelRoot's parent into stage space (before the ground transform)
    const parent = stage.parentOf(path);
    const P = parent === '/' ? mat.ident() : stage.world(parent, frames[0]);
    const isId = sol.pre.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-12);
    if (move && (move[0] || move[1] || move[2])) {
      // a shift on the floor, given in grounded space; express it in the SkelRoot's parent space
      const d = mat.dir(mat.inv(mat.mul(P, G)), move[0], move[1], move[2]);
      node.lines.push(`double3 ${MOVE_OP} = (${num(d[0])}, ${num(d[1])}, ${num(d[2])})`);
      order.push(MOVE_OP);
    }
    if (!isId) {
      const local = mat.mul(mat.mul(P, sol.pre), mat.inv(P));
      node.lines.push(`matrix4d ${SCALE_OP} = ${matrixText(local)}`);
      order.push(SCALE_OP);
    }
    if (sol.depth && sol.depth.some((v) => Math.abs(v) > 1e-7)) {
      // per-frame move along the camera's line of sight, given in stage space; express it in the SkelRoot's parent space
      const Pi = mat.inv(P), rows = [];
      for (let f = 0; f < frames.length; f++) { const d = mat.dir(Pi, sol.depth[f * 3] || 0, sol.depth[f * 3 + 1] || 0, sol.depth[f * 3 + 2] || 0); rows.push(`    ${frames[f] + shift}: (${num(+d[0].toFixed(6))}, ${num(+d[1].toFixed(6))}, ${num(+d[2].toFixed(6))}),`); }
      node.lines.push(`double3 ${DEPTH_OP}.timeSamples = {\n${rows.join('\n')}\n}`);
      order.push(DEPTH_OP);
    }
    if (order.length) {
      if (existing.includes('!resetXformStack!')) warnings.push(`${path} resets its transform stack; the per-person correction may not apply.`);
      return order.concat(existing);
    }
    return null;
  };

  if (!merge) {
    const { scene, fileName, people } = items[0];
    const stage = scene.stage;
    defaultPrim = stage.defaultPrim;
    const tree = new Map();
    for (const rp of scene.rootPrims) {
      if (NOT_XFORMABLE.has(rp.typeName)) { if (rp.typeName === 'Scope') warnings.push(`/${rp.name} is a Scope and cannot carry a transform; geometry under it is left where it was.`); continue; }
      const n = new Node(rp.name); tree.set(rp.name, n);
      if (rp.blenderGenerated && rp.children.length) {
        // Blender drops this wrapper prim on import, so the transform goes on its children instead
        const P = stage.local(rp.path, scene.frames[0]);
        const local = mat.mul(mat.mul(P, G), mat.inv(P));
        for (const ch of rp.children) {
          if (NOT_XFORMABLE.has(ch.typeName)) continue;
          const cn = n.child(ch.name);
          cn._order = [GROUND_OP].concat(ch.xformOpOrder);
          cn.lines.push(`matrix4d ${GROUND_OP} = ${matrixText(local)}`);
        }
        continue;
      }
      n._order = [GROUND_OP].concat(rp.xformOpOrder);
      n.lines.push(`matrix4d ${GROUND_OP} = ${matrixText(G)}`);
    }
    for (const { person, sol, move } of people) {
      const parts = person.skelRoot.split('/').filter(Boolean);
      if (!tree.has(parts[0])) tree.set(parts[0], new Node(parts[0]));
      const node = tree.get(parts[0]).at(parts.slice(1));
      const order = personOps(node, stage, person, sol, scene.frames, move);
      if (order) node._order = node._order ? [GROUND_OP, ...order] : order;
    }
    const finish = (n) => { if (n._order) n.lines.push(`uniform token[] xformOpOrder = ${tokenArray([...new Set(n._order)])}`); n.kids.forEach(finish); };
    tree.forEach(finish);
    roots.push(...tree.values());
  } else {
    const world = new Node('World', 'def Xform');
    world.lines.push(`matrix4d ${GROUND_OP} = ${matrixText(G)}`);
    world.lines.push(`uniform token[] xformOpOrder = ${tokenArray([GROUND_OP])}`);
    defaultPrim = 'World';
    const used = new Set();
    items.forEach((item, fi) => {
      const { scene, fileName, people } = item, shift = off(item);
      const stage = scene.stage;
      const base = identifier(fileName.replace(/\.[^.]+$/, ''));
      const xformRoots = scene.rootPrims.filter((rp) => !NOT_XFORMABLE.has(rp.typeName) || scene.rootPrims.length === 1);
      if (xformRoots.length < scene.rootPrims.length) warnings.push(`${fileName}: only ${xformRoots.map((r) => '/' + r.name).join(', ')} is brought into the merged file.`);
      const nodes = new Map();
      for (const rp of xformRoots) {
        let name = xformRoots.length === 1 ? base : `${base}_${rp.name}`;
        while (used.has(name)) name += '_'; used.add(name);
        const n = world.child(name); n.head = 'def';
        // a layer offset moves this file's whole animation in time
        n.meta.push(`prepend references = @./${fileName}@</${rp.name}>` + (shift ? ` (offset = ${shift})` : ''));
        nodes.set(rp.name, n);
      }
      for (const { person, sol, move } of people) {
        const parts = person.skelRoot.split('/').filter(Boolean);
        const rootNode = nodes.get(parts[0]);
        if (!rootNode) { warnings.push(`${fileName}: ${person.skelRoot} is outside the referenced prims.`); continue; }
        const node = rootNode.at(parts.slice(1));
        const order = personOps(node, stage, person, sol, scene.frames, move, shift);
        if (order) node.lines.push(`uniform token[] xformOpOrder = ${tokenArray(order)}`);
      }
      // keep the camera of the first file only
      if (fi > 0 && opts.oneCamera !== false) {
        for (const cam of scene.cameras) {
          let target = cam.path;
          const parent = stage.parentOf(target);
          if (parent !== '/' && stage.crate.children(parent).length === 1 && stage.crate.typeName(parent) === 'Xform' && parent.split('/').length > 2) target = parent;
          const parts = target.split('/').filter(Boolean);
          const rootNode = nodes.get(parts[0]);
          if (rootNode && parts.length > 1) rootNode.at(parts.slice(1)).meta.push('active = false');
        }
      }
    });
    roots.push(world);
  }

  const head = ['#usda 1.0', '('];
  head.push(`    doc = "Ground-aligned with usd-ground-align. This layer only adds transforms; the source files are not changed."`);
  if (defaultPrim) head.push(`    defaultPrim = ${quote(defaultPrim)}`);
  head.push(`    startTimeCode = ${num(start)}`, `    endTimeCode = ${num(end)}`);
  head.push(`    timeCodesPerSecond = ${num(first.timeCodesPerSecond)}`, `    framesPerSecond = ${num(first.framesPerSecond)}`);
  head.push(`    metersPerUnit = ${num(first.metersPerUnit)}`, `    upAxis = ${quote(first.upAxis)}`);
  if (!merge) head.push('    subLayers = [', `        @./${items[0].fileName}@`, '    ]');
  head.push(')', '');
  return { text: head.join('\n') + '\n' + roots.map((r) => r.print()).join('\n'), warnings };
}

// --- usdz (zip, stored, 64-byte aligned) -------------------------------------
let crcTable = null;
function crcUpdate(crc, bytes) {
  if (!crcTable) { crcTable = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; } }
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return crc;
}
async function crcOfBlob(blob, tick) {
  let crc = 0xFFFFFFFF;
  const CH = 16 << 20;
  for (let o = 0; o < blob.size; o += CH) {
    crc = crcUpdate(crc, new Uint8Array(await blob.slice(o, o + CH).arrayBuffer()));
    if (tick) tick(Math.min(1, (o + CH) / blob.size));
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// files: [{ name, blob }]; the first one must be the root layer. Returns a Blob.
export async function buildUsdz(files, tick) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let offset = 0;
  const total = files.reduce((s, f) => s + f.blob.size, 0);
  if (total > 0xFFFFFF00) throw new Error('The package would be larger than 4 GB, which this writer does not support. Use the .usda layer instead.');
  let doneBytes = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = await crcOfBlob(f.blob, tick ? (p) => tick((doneBytes + p * f.blob.size) / total) : null);
    doneBytes += f.blob.size;
    let extra = 0;
    const dataStart = offset + 30 + name.length;
    if (dataStart % 64) { extra = 64 - (dataStart % 64); if (extra < 4) extra += 64; }
    const h = new DataView(new ArrayBuffer(30 + name.length + extra));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 10, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, 0, true); h.setUint16(12, 0x21, true);
    h.setUint32(14, crc, true); h.setUint32(18, f.blob.size, true); h.setUint32(22, f.blob.size, true);
    h.setUint16(26, name.length, true); h.setUint16(28, extra, true);
    new Uint8Array(h.buffer).set(name, 30);
    if (extra) { h.setUint16(30 + name.length, 0x1986, true); h.setUint16(32 + name.length, extra - 4, true); }
    parts.push(h.buffer, f.blob);
    const c = new DataView(new ArrayBuffer(46 + name.length));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 10, true); c.setUint16(6, 10, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
    c.setUint16(12, 0, true); c.setUint16(14, 0x21, true);
    c.setUint32(16, crc, true); c.setUint32(20, f.blob.size, true); c.setUint32(24, f.blob.size, true);
    c.setUint16(28, name.length, true); c.setUint32(42, offset, true);
    new Uint8Array(c.buffer).set(name, 46);
    central.push(c.buffer);
    offset += h.buffer.byteLength + f.blob.size;
  }
  const cdSize = central.reduce((s, b) => s + b.byteLength, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
  return new Blob([...parts, ...central, e.buffer], { type: 'model/vnd.usdz+zip' });
}
