// png-squeeze: losslessly re-encode 1280x720 RGBA screenshots as the smallest PNG.
//
// Approach, per image, all deterministic (no clock, no randomness, no network):
//   1. Decode the input PNG to RGBA (any colour type, any filter).
//   2. Census the pixels once: opaque? grey? how many distinct colours (up to 256)?
//   3. Try the lossless forms that can hold it:
//        - palette (colour type 3) when at most 256 colours, in count, luminance and
//          brightness orders, transparent entries first so tRNS stays short;
//        - grey (type 0) or grey+alpha (type 4) when every pixel is grey;
//        - RGB (type 2) or RGBA (type 6) otherwise;
//        - a single fully-transparent value keyed by tRNS (types 0/2) instead of an
//          alpha channel when the image allows it.
//   4. Filter search: every row is filtered five ways at once; the candidates
//      are the five fixed filters, the minimum-sum row, the fewest-distinct-
//      pairs row, and — for non-palette forms — the brute-force row (the filter
//      whose zlib stream, compressed after the 32 KiB already written, is
//      smallest; palette rows are one byte a pixel and filter 0 wins there, so
//      brute force buys nothing). Screen every candidate with zlib level 6
//      and keep the smallest total (zlib stream + PLTE/tRNS chunks). Every
//      fixed filter is screened: the best by compressed size is not always
//      the one with the lowest signed sum.
//   5. Re-compress the winner at zlib level 9 under a few strategies and keep the
//      smallest stream. Write one IDAT, no other chunks but IHDR, PLTE, tRNS, IEND.
//
// Node 22, standard library only. Reads MAKEFUN_INPUT_DIR (default /input), writes
// MAKEFUN_OUTPUT_DIR (default /output). One run answers the whole set.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// CRC-32 (PNG, ISO 3309)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG chunk assembly
// ---------------------------------------------------------------------------
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const TYPE_BYTES = (s) => Uint8Array.of(s.charCodeAt(0), s.charCodeAt(1), s.charCodeAt(2), s.charCodeAt(3));

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

function assemblePng(width, height, colourType, plte, trns, idat) {
  const chunks = [['IHDR', ihdr(width, height, colourType)]];
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = SIG.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(TYPE_BYTES(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA
// ---------------------------------------------------------------------------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = p >= a ? p - a : a - p;
  const pb = p >= b ? p - b : b - p;
  const pc = p >= c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Undo one row's filter into `out` (stride bytes), from filtered `src`.
function unfilterRow(type, src, prev, bpp, out) {
  const n = src.length;
  if (type === 0) {
    out.set(src);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (src[i] + (i >= bpp ? out[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = (src[i] + (prev === null ? 0 : prev[i])) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? out[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = (src[i] + ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? out[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (src[i] + paethPredict(a, b, c)) & 0xff;
    }
  }
}

function decodePng(bytes) {
  if (bytes.length < 8 || !SIG.every((b, i) => bytes[i] === b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let seenIend = false;
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`bad CRC in ${type}`);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!seenIend || idatParts.length === 0) throw new Error('truncated PNG');
  const total = idatParts.reduce((s, p) => s + p.length, 0);
  const z = new Uint8Array(total);
  let off = 0;
  for (const p of idatParts) { z.set(p, off); off += p.length; }
  const raw = inflateSync(z);
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  if (raw.length !== height * (stride + 1)) throw new Error('bad IDAT length');
  // Unfilter into per-row sample buffers, then expand to RGBA.
  const rows = new Uint8Array(height * stride);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    unfilterRow(f, src, y === 0 ? null : prev, bpp, cur);
    rows.set(cur, y * stride);
    prev.set(cur);
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, d = 0, s = 0; i < width * height; i++, d += 4) {
    if (colourType === 6) {
      rgba[d] = rows[s]; rgba[d + 1] = rows[s + 1]; rgba[d + 2] = rows[s + 2]; rgba[d + 3] = rows[s + 3];
      s += 4;
    } else if (colourType === 2) {
      rgba[d] = rows[s]; rgba[d + 1] = rows[s + 1]; rgba[d + 2] = rows[s + 2]; rgba[d + 3] = 255;
      s += 3;
    } else if (colourType === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = rows[s];
      rgba[d + 3] = trns && rows[s] === trns[1] ? 0 : 255;
      s += 1;
    } else if (colourType === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = rows[s];
      rgba[d + 3] = rows[s + 1];
      s += 2;
    } else {
      // palette
      const idx = rows[s];
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      s += 1;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Pixel census
// ---------------------------------------------------------------------------
// One pass: opaque? grey? distinct colours (a Map of 32-bit words, capped at 256).
function census(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const w = words[i];
      const k = counts.get(w);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(w, 1);
      } else counts.set(w, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => {
      const b = new Uint8Array(new Uint32Array([word]).buffer);
      return { word, count, r: b[0], g: b[1], b: b[2], a: b[3] };
    });
  }
  return { opaque, grey, colours };
}

// The one fully-transparent value (grey sample, or RGB triple) the image may
// key with tRNS instead of an alpha channel: every non-opaque pixel is that
// exact value at alpha 0, and no opaque pixel shares the value. Else null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// Samples of the image in colour type ct (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Palette forms
// ---------------------------------------------------------------------------
function luminance(c) {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

// Palette entries in trial order: transparent entries first (by alpha), then
// by the order: 'count' (most used first), 'lum' (luminance), 'sum' (r+g+b).
function orderPalette(colours, order) {
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'lum') return luminance(x) - luminance(y) || x.word - y.word;
    if (order === 'sum') return (x.r + x.g + x.b) - (y.r + y.g + y.b) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = orderPalette(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// ---------------------------------------------------------------------------
// Row filtering
// ---------------------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((left + up) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed values, absolute.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds.
function pairCount(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768; // bytes of already-written output a brute trial compresses after
const BRUTE_LEVEL = 4; // zlib level brute force weighs a row's trials at

// Filter one form's samples into the candidate raw streams:
//   f0..f4: one fixed filter throughout;
//   minsum: per row the filter with the lowest signed sum;
//   pairs: per row the filter with the fewest distinct byte pairs;
//   brute (only when doBrute): per row the filter whose zlib stream after the
//   32 KiB written is smallest. Brute force is skipped for palette forms:
//   their rows are one byte a pixel and filter 0 wins there, so the five
//   per-row trial compressions buy nothing.
// Returns { streams, names } (each row behind its filter byte). Every fixed
// filter is screened because the best one by compressed size is not the one
// with the lowest signed sum: on a transparent capture, filter 0 (None) wins
// by a wide margin while its signed sum is the worst of the five.
function filterCandidates(samples, width, height, bpp, doBrute) {
  const stride = width * bpp;
  const rowLen = stride + 1;
  const streams = {};
  for (let t = 0; t < 5; t++) streams['f' + t] = new Uint8Array(height * rowLen);
  streams.minsum = new Uint8Array(height * rowLen);
  streams.pairs = new Uint8Array(height * rowLen);
  if (doBrute) streams.brute = new Uint8Array(height * rowLen);
  const names = doBrute
    ? ['f0', 'f1', 'f2', 'f3', 'f4', 'minsum', 'pairs', 'brute']
    : ['f0', 'f1', 'f2', 'f3', 'f4', 'minsum', 'pairs'];
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t]);
    const at = y * rowLen;
    for (let t = 0; t < 5; t++) {
      streams['f' + t][at] = t;
      streams['f' + t].set(trial[t], at + 1);
    }
    let bestMin = Infinity;
    let bestPairs = Infinity;
    let bestBrute = Infinity;
    let typeMin = 0;
    let typePairs = 0;
    let typeBrute = 0;
    const before = doBrute ? streams.brute.subarray(Math.max(0, at - BRUTE_CONTEXT), at) : null;
    for (let t = 0; t < 5; t++) {
      const s = signedSum(trial[t]);
      if (s < bestMin) { bestMin = s; typeMin = t; }
      const p = pairCount(trial[t], seen, ++stamp);
      if (p < bestPairs) { bestPairs = p; typePairs = t; }
      if (doBrute) {
        const trialRow = new Uint8Array(rowLen);
        trialRow[0] = t;
        trialRow.set(trial[t], 1);
        const c = deflateSync(trialRow, before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
        if (c < bestBrute) { bestBrute = c; typeBrute = t; }
      }
    }
    streams.minsum[at] = typeMin;
    streams.minsum.set(trial[typeMin], at + 1);
    streams.pairs[at] = typePairs;
    streams.pairs.set(trial[typePairs], at + 1);
    if (doBrute) {
      streams.brute[at] = typeBrute;
      streams.brute.set(trial[typeBrute], at + 1);
    }
  }
  return { streams, names };
}

// ---------------------------------------------------------------------------
// Screening: pick the smallest form + filter, then the smallest zlib stream
// ---------------------------------------------------------------------------
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

function formsOf(rgba, width, height) {
  const { opaque, grey, colours } = census(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'lum', 'sum']) forms.push(paletteForm(rgba, colours, order));
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

function chunkOverhead(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// The smallest lossless PNG of one image.
function squeezeOne(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba, width, height)) {
    const overhead = chunkOverhead(form);
    const { streams, names } = filterCandidates(form.samples, width, height, form.bpp, form.colourType !== 3);
    for (const name of names) {
      const data = streams[name];
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, data, zlib, bytes };
      }
    }
  }
  // Re-compress the winner harder: level 9 under a few strategies, keep the smallest.
  const finalists = [
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: constants.Z_HUFFMAN_ONLY },
    { level: 6, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  ];
  let stream = best.zlib;
  for (const opts of finalists) {
    const z = deflateSync(best.data, opts);
    if (z.length < stream.length) stream = z;
  }
  return assemblePng(width, height, best.form.colourType, best.form.plte, best.form.trns, stream);
}

// ---------------------------------------------------------------------------
// Driver: one run answers the whole set.
// ---------------------------------------------------------------------------
const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(IN).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), squeezeOne(rgba, width, height));
}
