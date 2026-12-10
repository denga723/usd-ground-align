// Minimal reader for Pixar USD "crate" files (binary .usd / .usdc), written for the browser.
// It reads the file structure (tokens, paths, specs, fields) up front and decodes values
// only when asked, so a 100 MB file with a heavy mesh costs almost nothing until you touch it.
//
// Not a full USD implementation: one layer, no composition (references, payloads, variants).

const T = {
  BOOL: 1, UCHAR: 2, INT: 3, UINT: 4, INT64: 5, UINT64: 6, HALF: 7, FLOAT: 8, DOUBLE: 9,
  STRING: 10, TOKEN: 11, ASSET: 12, MATRIX2D: 13, MATRIX3D: 14, MATRIX4D: 15,
  QUATD: 16, QUATF: 17, QUATH: 18, VEC2D: 19, VEC2F: 20, VEC2H: 21, VEC2I: 22,
  VEC3D: 23, VEC3F: 24, VEC3H: 25, VEC3I: 26, VEC4D: 27, VEC4F: 28, VEC4H: 29, VEC4I: 30,
  DICTIONARY: 31, TOKEN_LIST_OP: 32, STRING_LIST_OP: 33, PATH_LIST_OP: 34, REFERENCE_LIST_OP: 35,
  PATH_VECTOR: 40, TOKEN_VECTOR: 41, SPECIFIER: 42, PERMISSION: 43, VARIABILITY: 44,
  TIME_SAMPLES: 46, DOUBLE_VECTOR: 48, STRING_VECTOR: 50, VALUE_BLOCK: 51, TIMECODE: 56,
};

// [components, element kind] for the numeric types
const NUMERIC = {
  [T.BOOL]: [1, 'u8'], [T.UCHAR]: [1, 'u8'], [T.INT]: [1, 'i32'], [T.UINT]: [1, 'u32'],
  [T.INT64]: [1, 'i64'], [T.UINT64]: [1, 'u64'], [T.HALF]: [1, 'f16'], [T.FLOAT]: [1, 'f32'],
  [T.DOUBLE]: [1, 'f64'], [T.TIMECODE]: [1, 'f64'],
  [T.MATRIX2D]: [4, 'f64'], [T.MATRIX3D]: [9, 'f64'], [T.MATRIX4D]: [16, 'f64'],
  [T.QUATD]: [4, 'f64'], [T.QUATF]: [4, 'f32'], [T.QUATH]: [4, 'f16'],
  [T.VEC2D]: [2, 'f64'], [T.VEC2F]: [2, 'f32'], [T.VEC2H]: [2, 'f16'], [T.VEC2I]: [2, 'i32'],
  [T.VEC3D]: [3, 'f64'], [T.VEC3F]: [3, 'f32'], [T.VEC3H]: [3, 'f16'], [T.VEC3I]: [3, 'i32'],
  [T.VEC4D]: [4, 'f64'], [T.VEC4F]: [4, 'f32'], [T.VEC4H]: [4, 'f16'], [T.VEC4I]: [4, 'i32'],
};
const KIND_BYTES = { u8: 1, i32: 4, u32: 4, i64: 8, u64: 8, f16: 2, f32: 4, f64: 8 };

export const SPEC_TYPE = { ATTRIBUTE: 1, PRIM: 6, PSEUDO_ROOT: 7, RELATIONSHIP: 8 };

function halfToFloat(h) {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff;
  if (e === 0) return s * Math.pow(2, -14) * (f / 1024);
  if (e === 31) return f ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + f / 1024);
}

// Raw LZ4 block decoder.
function lz4Block(src, s, sEnd, dst, d) {
  while (s < sEnd) {
    const token = src[s++];
    let lit = token >> 4;
    if (lit === 15) { let b; do { b = src[s++]; lit += b; } while (b === 255); }
    if (lit > 16) { dst.set(src.subarray(s, s + lit), d); s += lit; d += lit; }
    else { for (let i = 0; i < lit; i++) dst[d++] = src[s++]; }
    if (s >= sEnd) break;
    const off = src[s] | (src[s + 1] << 8); s += 2;
    let ml = token & 15;
    if (ml === 15) { let b; do { b = src[s++]; ml += b; } while (b === 255); }
    ml += 4;
    let m = d - off;
    if (off === 0) throw new Error('Corrupt LZ4 data');
    for (let i = 0; i < ml; i++) dst[d++] = dst[m++];
  }
  return d;
}

// pxr TfFastCompression framing: first byte = chunk count (0 = one plain block).
function fastDecompress(src, off, size, maxOut) {
  const out = new Uint8Array(maxOut);
  const nChunks = src[off];
  let d = 0;
  if (nChunks === 0) {
    d = lz4Block(src, off + 1, off + size, out, 0);
  } else {
    let s = off + 1;
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    for (let c = 0; c < nChunks; c++) {
      const cs = dv.getInt32(s, true); s += 4;
      d = lz4Block(src, s, s + cs, out, d); s += cs;
    }
  }
  return d === maxOut ? out : out.subarray(0, d);
}

// pxr Usd_IntegerCompression (32-bit): delta coding with a common value and 2-bit size codes.
function decodeInts32(enc, n, out) {
  const dv = new DataView(enc.buffer, enc.byteOffset, enc.byteLength);
  const common = dv.getInt32(0, true);
  const codes = 4;
  let v = 4 + ((n * 2 + 7) >> 3);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const code = (enc[codes + (i >> 2)] >> ((i & 3) * 2)) & 3;
    let delta;
    if (code === 0) delta = common;
    else if (code === 1) { delta = dv.getInt8(v); v += 1; }
    else if (code === 2) { delta = dv.getInt16(v, true); v += 2; }
    else { delta = dv.getInt32(v, true); v += 4; }
    prev = (prev + delta) | 0;
    out[i] = prev;
  }
  return out;
}

function decodeInts64(enc, n, out) {
  const dv = new DataView(enc.buffer, enc.byteOffset, enc.byteLength);
  const common = Number(dv.getBigInt64(0, true));
  const codes = 8;
  let v = 8 + ((n * 2 + 7) >> 3);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const code = (enc[codes + (i >> 2)] >> ((i & 3) * 2)) & 3;
    let delta;
    if (code === 0) delta = common;
    else if (code === 1) { delta = dv.getInt16(v, true); v += 2; }
    else if (code === 2) { delta = dv.getInt32(v, true); v += 4; }
    else { delta = Number(dv.getBigInt64(v, true)); v += 8; }
    prev += delta;
    out[i] = prev;
  }
  return out;
}

export class CrateFile {
  constructor(buffer, byteOffset = 0, byteLength = buffer.byteLength - byteOffset) {
    this.u8 = new Uint8Array(buffer, byteOffset, byteLength);
    this.dv = new DataView(buffer, byteOffset, byteLength);
    const magic = String.fromCharCode(...this.u8.subarray(0, 8));
    if (magic !== 'PXR-USDC') {
      const head = String.fromCharCode(...this.u8.subarray(0, 5));
      if (head === '#usda') throw new Error('This is a text .usda file. Only binary .usd / .usdc / .usdz files are supported for now.');
      throw new Error('Not a USD crate file (missing PXR-USDC header).');
    }
    this.version = [this.u8[8], this.u8[9], this.u8[10]];
    const vnum = this.version[0] * 10000 + this.version[1] * 100 + this.version[2];
    if (vnum < 400) throw new Error(`USD crate version ${this.version.join('.')} is too old (need 0.4.0 or newer).`);
    this.vnum = vnum;
    this._readStructure();
  }

  _u64(o) { return Number(this.dv.getBigUint64(o, true)); }
  _i64(o) { return Number(this.dv.getBigInt64(o, true)); }

  _compressedInts(o, n, signed = false) {
    // returns [array, nextOffset]
    const size = this._u64(o); o += 8;
    const out = signed ? new Int32Array(n) : new Uint32Array(n);
    if (n > 0) {
      const encSize = 4 + ((n * 2 + 7) >> 3) + n * 4;
      decodeInts32(fastDecompress(this.u8, o, size, encSize), n, out);
    }
    return [out, o + size];
  }

  _readStructure() {
    const tocOff = this._i64(16);
    const nSec = this._u64(tocOff);
    const sections = {};
    for (let i = 0; i < nSec; i++) {
      const o = tocOff + 8 + i * 32;
      let name = '';
      for (let k = 0; k < 16 && this.u8[o + k]; k++) name += String.fromCharCode(this.u8[o + k]);
      sections[name] = { start: this._i64(o + 16), size: this._i64(o + 24) };
    }
    for (const need of ['TOKENS', 'STRINGS', 'FIELDS', 'FIELDSETS', 'PATHS', 'SPECS']) {
      if (!sections[need]) throw new Error(`USD crate file has no ${need} section.`);
    }
    // TOKENS
    let o = sections.TOKENS.start;
    const nTok = this._u64(o), rawSize = this._u64(o + 8), compSize = this._u64(o + 16);
    const tokBytes = fastDecompress(this.u8, o + 24, compSize, rawSize);
    const dec = new TextDecoder();
    this.tokens = new Array(nTok);
    for (let i = 0, p = 0; i < nTok; i++) {
      let e = p; while (e < tokBytes.length && tokBytes[e] !== 0) e++;
      this.tokens[i] = dec.decode(tokBytes.subarray(p, e)); p = e + 1;
    }
    // STRINGS
    o = sections.STRINGS.start;
    const nStr = this._u64(o);
    this.strings = new Uint32Array(nStr);
    for (let i = 0; i < nStr; i++) this.strings[i] = this.dv.getUint32(o + 8 + i * 4, true);
    // FIELDS
    o = sections.FIELDS.start;
    const nFields = this._u64(o); o += 8;
    [this.fieldTokens, o] = this._compressedInts(o, nFields);
    const repSize = this._u64(o); o += 8;
    const reps = fastDecompress(this.u8, o, repSize, nFields * 8);
    this.fieldReps = new Uint32Array(reps.buffer.slice(reps.byteOffset, reps.byteOffset + nFields * 8)); // pairs lo, hi
    // FIELDSETS
    o = sections.FIELDSETS.start;
    const nFS = this._u64(o); o += 8;
    [this.fieldSets] = this._compressedInts(o, nFS);
    // PATHS
    o = sections.PATHS.start;
    const nPaths = this._u64(o); o += 8;
    const nEnc = this._u64(o); o += 8;
    let pathIdx, elemTok, jumps;
    [pathIdx, o] = this._compressedInts(o, nEnc);
    [elemTok, o] = this._compressedInts(o, nEnc, true);
    [jumps, o] = this._compressedInts(o, nEnc, true);
    this.paths = new Array(nPaths).fill('');
    const stack = [[0, null]];
    while (stack.length) {
      let [cur, parent] = stack.pop();
      for (;;) {
        const i = cur++;
        let path;
        if (parent === null) { path = '/'; }
        else {
          let ti = elemTok[i];
          const isProp = ti < 0;
          const tok = this.tokens[Math.abs(ti)];
          if (isProp) path = parent + '.' + tok;
          else if (tok[0] === '{' || tok[0] === '[') path = parent + tok;
          else path = (parent === '/' ? '/' : parent + '/') + tok;
        }
        this.paths[pathIdx[i]] = path;
        const j = jumps[i];
        const hasChild = j > 0 || j === -1;
        const hasSibling = j >= 0;
        if (hasChild) {
          if (hasSibling) stack.push([i + j, parent]);
          parent = path;
        } else if (hasSibling) {
          // next entry is the sibling, same parent
        } else break;
      }
    }
    // SPECS
    o = sections.SPECS.start;
    const nSpecs = this._u64(o); o += 8;
    let sp, sf, st;
    [sp, o] = this._compressedInts(o, nSpecs);
    [sf, o] = this._compressedInts(o, nSpecs);
    [st, o] = this._compressedInts(o, nSpecs);
    this.specs = new Map();
    for (let i = 0; i < nSpecs; i++) this.specs.set(this.paths[sp[i]], { type: st[i], fieldSet: sf[i] });
  }

  has(path) { return this.specs.has(path); }
  specType(path) { const s = this.specs.get(path); return s ? s.type : 0; }

  // Map of field name -> field index for one spec.
  _fields(path) {
    const s = this.specs.get(path);
    if (!s) return null;
    if (!s.fields) {
      s.fields = new Map();
      for (let i = s.fieldSet; i < this.fieldSets.length && this.fieldSets[i] !== 0xFFFFFFFF; i++) {
        const fi = this.fieldSets[i];
        s.fields.set(this.tokens[this.fieldTokens[fi]], fi);
      }
    }
    return s.fields;
  }
  fieldNames(path) { const f = this._fields(path); return f ? [...f.keys()] : []; }

  // Decoded value of a field on a spec, or undefined.
  field(path, name) {
    const f = this._fields(path);
    if (!f || !f.has(name)) return undefined;
    const fi = f.get(name);
    return this._unpack(this.fieldReps[fi * 2], this.fieldReps[fi * 2 + 1]);
  }

  // --- convenience wrappers -------------------------------------------------
  children(primPath) { return this.field(primPath, 'primChildren') || []; }
  properties(primPath) { return this.field(primPath, 'properties') || []; }
  typeName(primPath) { return this.field(primPath, 'typeName') || ''; }
  childPath(primPath, name) { return (primPath === '/' ? '/' : primPath + '/') + name; }
  // Default (non-animated) value of an attribute.
  attr(primPath, name) { return this.field(primPath + '.' + name, 'default'); }
  // { times: Float64Array, get(i) } or undefined
  samples(primPath, name) { return this.field(primPath + '.' + name, 'timeSamples'); }
  // Relationship targets as path strings.
  targets(primPath, name) {
    const p = primPath + '.' + name;
    const op = this.field(p, 'targetPaths');
    if (op) return op.explicit || op.prepended || op.appended || op.added || [];
    return this.field(p, 'targetChildren') || [];
  }

  // --- value decoding -------------------------------------------------------
  _unpack(lo, hi) {
    const isArray = (hi & 0x80000000) !== 0;
    const inlined = (hi & 0x40000000) !== 0;
    const compressed = (hi & 0x20000000) !== 0;
    const type = (hi >>> 16) & 0xff;
    const payload = (hi & 0xffff) * 4294967296 + lo;
    if (isArray) return this._array(type, payload, compressed);
    if (inlined) return this._inlined(type, lo);
    return this._at(type, payload);
  }

  _inlined(type, lo) {
    switch (type) {
      case T.BOOL: return lo !== 0;
      case T.UCHAR: return lo & 0xff;
      case T.INT: case T.INT64: return lo | 0;
      case T.UINT: case T.UINT64: return lo >>> 0;
      case T.HALF: return halfToFloat(lo & 0xffff);
      case T.FLOAT: case T.DOUBLE: case T.TIMECODE: { const b = new DataView(new ArrayBuffer(4)); b.setUint32(0, lo); return b.getFloat32(0); }
      case T.TOKEN: case T.ASSET: return this.tokens[lo];
      case T.STRING: return this.tokens[this.strings[lo]];
      case T.SPECIFIER: return ['def', 'over', 'class'][lo] || 'def';
      case T.VARIABILITY: return lo === 1 ? 'uniform' : 'varying';
      case T.PERMISSION: return lo;
      case T.VALUE_BLOCK: return null;
      case T.MATRIX2D: case T.MATRIX3D: case T.MATRIX4D: {
        const n = type === T.MATRIX2D ? 2 : type === T.MATRIX3D ? 3 : 4;
        const m = new Float64Array(n * n);
        for (let i = 0; i < n; i++) m[i * n + i] = ((lo >>> (8 * i)) & 0xff) << 24 >> 24;
        return m;
      }
      case T.DICTIONARY: return {};
      default: {
        const info = NUMERIC[type];
        if (info) { // vectors with int8 components
          const out = new (info[1] === 'f64' ? Float64Array : info[1] === 'i32' ? Int32Array : Float32Array)(info[0]);
          for (let i = 0; i < info[0]; i++) out[i] = ((lo >>> (8 * i)) & 0xff) << 24 >> 24;
          return out;
        }
        return undefined;
      }
    }
  }

  _typed(kind, off, count) {
    // Copy out of the file into an aligned typed array.
    const bytes = count * KIND_BYTES[kind];
    const buf = this.u8.buffer.slice(this.u8.byteOffset + off, this.u8.byteOffset + off + bytes);
    switch (kind) {
      case 'u8': return new Uint8Array(buf);
      case 'i32': return new Int32Array(buf);
      case 'u32': return new Uint32Array(buf);
      case 'f32': return new Float32Array(buf);
      case 'f64': return new Float64Array(buf);
      case 'f16': { const h = new Uint16Array(buf), out = new Float32Array(count); for (let i = 0; i < count; i++) out[i] = halfToFloat(h[i]); return out; }
      case 'i64': { const b = new BigInt64Array(buf), out = new Float64Array(count); for (let i = 0; i < count; i++) out[i] = Number(b[i]); return out; }
      case 'u64': { const b = new BigUint64Array(buf), out = new Float64Array(count); for (let i = 0; i < count; i++) out[i] = Number(b[i]); return out; }
    }
    throw new Error('bad kind ' + kind);
  }

  _at(type, off) {
    const info = NUMERIC[type];
    if (info) {
      const v = this._typed(info[1], off, info[0]);
      return info[0] === 1 ? v[0] : v;
    }
    switch (type) {
      case T.TOKEN_VECTOR: { const n = this._u64(off); const out = new Array(n); for (let i = 0; i < n; i++) out[i] = this.tokens[this.dv.getUint32(off + 8 + i * 4, true)]; return out; }
      case T.STRING_VECTOR: { const n = this._u64(off); const out = new Array(n); for (let i = 0; i < n; i++) out[i] = this.tokens[this.strings[this.dv.getUint32(off + 8 + i * 4, true)]]; return out; }
      case T.PATH_VECTOR: { const n = this._u64(off); const out = new Array(n); for (let i = 0; i < n; i++) out[i] = this.paths[this.dv.getUint32(off + 8 + i * 4, true)]; return out; }
      case T.DOUBLE_VECTOR: { const n = this._u64(off); return this._typed('f64', off + 8, n); }
      case T.PATH_LIST_OP: return this._listOp(off, (o) => this.paths[this.dv.getUint32(o, true)], 4);
      case T.TOKEN_LIST_OP: return this._listOp(off, (o) => this.tokens[this.dv.getUint32(o, true)], 4);
      case T.TIME_SAMPLES: return this._timeSamples(off);
      case T.DICTIONARY: {
        // count, then per entry: key (string index), a jump to the value's ValueRep
        const n = this._u64(off), out = {}; let o = off + 8;
        for (let i = 0; i < n && i < 100000; i++) {
          const key = this.tokens[this.strings[this.dv.getUint32(o, true)]]; o += 4;
          o += this._i64(o);
          out[key] = this._unpack(this.dv.getUint32(o, true), this.dv.getUint32(o + 4, true)); o += 8;
        }
        return out;
      }
      case T.STRING: return this.tokens[this.strings[this.dv.getUint32(off, true)]];
      case T.TOKEN: case T.ASSET: return this.tokens[this.dv.getUint32(off, true)];
      default: return undefined; // dictionaries, references etc. are not needed here
    }
  }

  _listOp(off, readItem, itemSize) {
    const bits = this.u8[off]; let o = off + 1;
    const out = { isExplicit: (bits & 1) !== 0 };
    const names = [[2, 'explicit'], [4, 'added'], [32, 'prepended'], [64, 'appended'], [8, 'deleted'], [16, 'ordered']];
    for (const [bit, key] of names) {
      if (bits & bit) {
        const n = this._u64(o); o += 8;
        const items = new Array(n);
        for (let i = 0; i < n; i++, o += itemSize) items[i] = readItem(o);
        out[key] = items;
      }
    }
    return out;
  }

  _timeSamples(off) {
    // [int64 jump] -> ValueRep(times) -> [int64 jump] -> uint64 count -> count ValueReps
    let o = off + this._i64(off);
    const times = this._unpack(this.dv.getUint32(o, true), this.dv.getUint32(o + 4, true));
    o += 8;
    o += this._i64(o);
    const n = this._u64(o); o += 8;
    const base = o, self = this;
    return {
      times: times instanceof Float64Array ? times : Float64Array.from(times || []),
      count: n,
      get(i) { return self._unpack(self.dv.getUint32(base + i * 8, true), self.dv.getUint32(base + i * 8 + 4, true)); },
    };
  }

  _array(type, off, compressed) {
    if (off === 0) {
      const info = NUMERIC[type];
      return info ? new Float32Array(0) : [];
    }
    let o = off, count;
    if (this.vnum < 500) o += 4; // old files carry a rank field
    if (this.vnum < 700) { count = this.dv.getUint32(o, true); o += 4; } else { count = this._u64(o); o += 8; }
    if (type === T.TOKEN || type === T.ASSET) {
      const out = new Array(count); for (let i = 0; i < count; i++) out[i] = this.tokens[this.dv.getUint32(o + i * 4, true)]; return out;
    }
    if (type === T.STRING) {
      const out = new Array(count); for (let i = 0; i < count; i++) out[i] = this.tokens[this.strings[this.dv.getUint32(o + i * 4, true)]]; return out;
    }
    const info = NUMERIC[type];
    if (!info) return undefined;
    const [comps, kind] = info;
    if (compressed && count >= 16) {
      if (kind === 'i32' || kind === 'u32') {
        const size = this._u64(o); o += 8;
        const out = kind === 'i32' ? new Int32Array(count) : new Uint32Array(count);
        return decodeInts32(fastDecompress(this.u8, o, size, 4 + ((count * 2 + 7) >> 3) + count * 4), count, out);
      }
      if (kind === 'i64' || kind === 'u64') {
        const size = this._u64(o); o += 8;
        return decodeInts64(fastDecompress(this.u8, o, size, 8 + ((count * 2 + 7) >> 3) + count * 8), count, new Float64Array(count));
      }
      if (kind === 'f32' || kind === 'f64' || kind === 'f16') {
        const code = this.u8[o]; o += 1;
        const out = kind === 'f64' ? new Float64Array(count) : new Float32Array(count);
        if (code === 105 /* 'i' */) {
          const size = this._u64(o); o += 8;
          const ints = decodeInts32(fastDecompress(this.u8, o, size, 4 + ((count * 2 + 7) >> 3) + count * 4), count, new Int32Array(count));
          for (let i = 0; i < count; i++) out[i] = ints[i];
          return out;
        }
        if (code === 116 /* 't' */) {
          const lutSize = this.dv.getUint32(o, true); o += 4;
          const lut = this._typed(kind, o, lutSize); o += lutSize * KIND_BYTES[kind];
          const size = this._u64(o); o += 8;
          const idx = decodeInts32(fastDecompress(this.u8, o, size, 4 + ((count * 2 + 7) >> 3) + count * 4), count, new Uint32Array(count));
          for (let i = 0; i < count; i++) out[i] = lut[idx[i]];
          return out;
        }
        throw new Error('Unknown compressed float array code ' + code);
      }
    }
    return this._typed(kind, o, count * comps);
  }
}

// A .usdz is a zip with stored (uncompressed) entries. Returns the entry list.
export function readUsdzEntries(buffer) {
  const dv = new DataView(buffer), u8 = new Uint8Array(buffer);
  let e = buffer.byteLength - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('Not a valid .usdz (zip directory not found).');
  const n = dv.getUint16(e + 10, true);
  let o = dv.getUint32(e + 16, true);
  const dec = new TextDecoder(), out = [];
  for (let i = 0; i < n; i++) {
    if (dv.getUint32(o, true) !== 0x02014b50) break;
    const method = dv.getUint16(o + 10, true), size = dv.getUint32(o + 20, true);
    const nl = dv.getUint16(o + 28, true), el = dv.getUint16(o + 30, true), cl = dv.getUint16(o + 32, true);
    const lho = dv.getUint32(o + 42, true);
    const name = dec.decode(u8.subarray(o + 46, o + 46 + nl));
    const dataOff = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    out.push({ name, method, offset: dataOff, size });
    o += 46 + nl + el + cl;
  }
  return out;
}
