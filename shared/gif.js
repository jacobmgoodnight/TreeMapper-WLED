// Minimal animated GIF (GIF89a) encoder: one global 256-colour palette (median cut over all frames),
// LZW as in the GIF spec, looping forever. Used to record an effect so WLED 16's "Image" effect can play
// it on its own. Frames are RGB bytes, width*height*3 each.

/** Median cut over 15-bit colours, weighted by how often they occur. Returns { palette: [[r,g,b]], index(r,g,b) }. */
export function buildPalette(frames, maxColors = 256) {
  const hist = new Map();
  for (const fr of frames) {
    for (let i = 0; i < fr.length; i += 3) {
      const k = ((fr[i] >> 3) << 10) | ((fr[i + 1] >> 3) << 5) | (fr[i + 2] >> 3);
      hist.set(k, (hist.get(k) || 0) + 1);
    }
  }
  const entries = [...hist.entries()].map(([k, c]) => ({ r: (k >> 10) & 31, g: (k >> 5) & 31, b: k & 31, c }));
  let boxes = [entries];
  const range = (box, ch) => { let lo = 31; let hi = 0; for (const e of box) { if (e[ch] < lo) lo = e[ch]; if (e[ch] > hi) hi = e[ch]; } return hi - lo; };
  while (boxes.length < maxColors) {
    let best = -1; let score = 0;
    boxes.forEach((box, i) => {
      if (box.length < 2) return;
      const s = Math.max(range(box, 'r'), range(box, 'g'), range(box, 'b')) * Math.log2(1 + box.reduce((a, e) => a + e.c, 0));
      if (s > score) { score = s; best = i; }
    });
    if (best < 0) break;
    const box = boxes[best];
    const ch = ['r', 'g', 'b'].reduce((a, c) => (range(box, c) > range(box, a) ? c : a), 'r');
    box.sort((a, b) => a[ch] - b[ch]);
    const total = box.reduce((a, e) => a + e.c, 0);
    let acc = 0; let cut = 1;
    for (let i = 0; i < box.length - 1; i++) { acc += box[i].c; if (acc >= total / 2) { cut = i + 1; break; } }
    boxes.splice(best, 1, box.slice(0, cut), box.slice(cut));
  }
  const palette = boxes.filter((b) => b.length).map((box) => {
    const t = box.reduce((a, e) => a + e.c, 0);
    const avg = (ch) => Math.round((box.reduce((a, e) => a + e[ch] * e.c, 0) / t) * 255 / 31);
    return [avg('r'), avg('g'), avg('b')];
  });
  if (!palette.length) palette.push([0, 0, 0]);
  const cache = new Map();
  const index = (r, g, b) => {
    const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let v = cache.get(k);
    if (v !== undefined) return v;
    let bd = Infinity; v = 0;
    for (let i = 0; i < palette.length; i++) {
      const p = palette[i];
      const d = (p[0] - r) ** 2 * 2 + (p[1] - g) ** 2 * 4 + (p[2] - b) ** 2 * 3;
      if (d < bd) { bd = d; v = i; }
    }
    cache.set(k, v);
    return v;
  };
  return { palette, index };
}

/** GIF LZW for one frame's colour indices (min code size 8). Returns the data sub-blocks. */
function lzw(indices) {
  const minCode = 8;
  const clear = 1 << minCode; const eoi = clear + 1;
  const bytes = [];
  let cur = 0; let nbits = 0;
  const emit = (code, size) => {
    cur |= code << nbits; nbits += size;
    while (nbits >= 8) { bytes.push(cur & 255); cur >>>= 8; nbits -= 8; }
  };
  let size = minCode + 1; let next = eoi + 1;
  let table = new Map();
  emit(clear, size);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    const code = table.get(key);
    if (code !== undefined) { prefix = code; continue; }
    emit(prefix, size);
    if (next === 4096) { emit(clear, size); next = eoi + 1; size = minCode + 1; table = new Map(); } else {
      if (next >= 1 << size) size++;
      table.set(key, next++);
    }
    prefix = k;
  }
  emit(prefix, size);
  emit(eoi, size);
  if (nbits > 0) bytes.push(cur & 255);
  const out = [minCode];
  for (let i = 0; i < bytes.length; i += 255) { const n = Math.min(255, bytes.length - i); out.push(n, ...bytes.slice(i, i + n)); }
  out.push(0);
  return out;
}

/** { width, height, frames: [Uint8Array w*h*3], delayCs } -> Uint8Array of a looping GIF. */
export function encodeGif({ width, height, frames, delayCs = 5 }) {
  const { palette, index } = buildPalette(frames);
  const out = [];
  const u16 = (v) => out.push(v & 255, (v >> 8) & 255);
  for (const c of 'GIF89a') out.push(c.charCodeAt(0));
  u16(width); u16(height);
  out.push(0xf7, 0, 0); // global table of 256 colours
  for (let i = 0; i < 256; i++) { const p = palette[i] || [0, 0, 0]; out.push(p[0], p[1], p[2]); }
  out.push(0x21, 0xff, 0x0b); for (const c of 'NETSCAPE2.0') out.push(c.charCodeAt(0)); out.push(3, 1, 0, 0, 0); // loop forever
  const idx = new Uint8Array(width * height);
  for (const fr of frames) {
    for (let i = 0; i < idx.length; i++) idx[i] = index(fr[i * 3], fr[i * 3 + 1], fr[i * 3 + 2]);
    out.push(0x21, 0xf9, 4, 0x04); u16(delayCs); out.push(0, 0); // graphic control: keep frame, delay
    out.push(0x2c); u16(0); u16(0); u16(width); u16(height); out.push(0);
    const data = lzw(idx);
    for (let i = 0; i < data.length; i++) out.push(data[i]);
  }
  out.push(0x3b);
  return Uint8Array.from(out);
}

/** Decoder for the subset encodeGif writes (tests and previews): returns { width, height, frames, delays }. */
export function decodeGif(buf) {
  const b = buf;
  const width = b[6] | (b[7] << 8); const height = b[8] | (b[9] << 8);
  let p = 13;
  let gct = null;
  if (b[10] & 0x80) { const n = 2 << (b[10] & 7); gct = b.subarray(p, p + n * 3); p += n * 3; }
  const frames = []; const delays = [];
  let delay = 0;
  while (p < b.length) {
    const t = b[p++];
    if (t === 0x3b) break;
    if (t === 0x21) {
      const label = b[p++];
      if (label === 0xf9) delay = b[p + 2] | (b[p + 3] << 8);
      while (b[p] !== 0) p += b[p] + 1;
      p++;
      continue;
    }
    if (t !== 0x2c) throw new Error('bad block');
    p += 9;
    const minCode = b[p++];
    const data = [];
    while (b[p] !== 0) { for (let i = 1; i <= b[p]; i++) data.push(b[p + i]); p += b[p] + 1; }
    p++;
    const clear = 1 << minCode; const eoi = clear + 1;
    let size = minCode + 1; let dict = []; let prev = null; const outIdx = [];
    const reset = () => { dict = []; for (let i = 0; i < clear; i++) dict[i] = [i]; dict[clear] = []; dict[eoi] = []; size = minCode + 1; prev = null; };
    reset();
    let bitPos = 0;
    const read = () => { let v = 0; for (let i = 0; i < size; i++) { const bit = (data[(bitPos + i) >> 3] >> ((bitPos + i) & 7)) & 1; v |= bit << i; } bitPos += size; return v; };
    for (;;) {
      const code = read();
      if (code === clear) { reset(); continue; }
      if (code === eoi) break;
      let entry;
      if (code < dict.length) entry = dict[code]; else if (code === dict.length && prev) entry = [...prev, prev[0]]; else throw new Error('bad code');
      outIdx.push(...entry);
      if (prev) dict.push([...prev, entry[0]]);
      prev = entry;
      if (dict.length === 1 << size && size < 12) size++;
    }
    const fr = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) { const c = outIdx[i] ?? 0; fr[i * 3] = gct[c * 3]; fr[i * 3 + 1] = gct[c * 3 + 1]; fr[i * 3 + 2] = gct[c * 3 + 2]; }
    frames.push(fr); delays.push(delay);
  }
  return { width, height, frames, delays };
}
