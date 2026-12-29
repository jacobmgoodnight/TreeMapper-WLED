// Fast "coded" scan: every LED blinks its own binary code at the same time, so one view needs about
// 2 x (log2(N) + 2) camera frames instead of one frame per LED (the idea behind phone-camera mapping
// in products like Twinkly).
//
// Each code bit is shown twice: once with the LEDs whose bit is 1 lit, once with the LEDs whose bit
// is 0 lit. Comparing the two frames at a spot decides the bit no matter how bright that LED looks
// (dim back-side LEDs decode as well as bright front ones). Two LEDs on top of each other in the
// image make the comparison ambiguous, and two check bits catch most wrong reads; anything not
// decoded cleanly is left for the one-pixel-at-a-time scan.
import { boxBlur } from './detect.js';

const CHECK_BITS = 2;

export function dataBits(n) { return Math.max(1, Math.ceil(Math.log2(Math.max(2, n)))); }
export function codeLength(n) { return dataBits(n) + CHECK_BITS; }

function popcount(v) { let c = 0; while (v) { c += v & 1; v >>>= 1; } return c; }

/** Bit b of LED i's codeword: data bits are the index, then (popcount(index) mod 4). */
export function codeBit(i, b, n) {
  const B = dataBits(n);
  if (b < B) return (i >>> b) & 1;
  return ((popcount(i) & 3) >>> (b - B)) & 1;
}

/** The frames of one coded pass, in order: one dark frame, then for each bit "ones lit", "zeros lit". */
export function framePlan(n) {
  const plan = [{ kind: 'none' }];
  for (let b = 0; b < codeLength(n); b++) { plan.push({ kind: 'code', bit: b, phase: 1 }); plan.push({ kind: 'code', bit: b, phase: 0 }); }
  return plan;
}

/** Which LEDs a frame lights. */
/**
 * The code frames in an order where every step switches some LEDs on AND some off (both halves of each
 * bit, but for each bit the half that comes first is chosen so the step into it is as balanced as
 * possible). A camera that re-adjusts its exposure makes one-sided steps hard to tell from drift.
 * Starts with bit 0 phase 1. Returns [{ kind:'code', bit, phase }, ...] (2 per bit).
 */
export function balancedOrder(n) {
  const L = codeLength(n);
  const sets = (bit, phase) => new Set(litIndices({ kind: 'code', bit, phase }, n));
  const out = [{ kind: 'code', bit: 0, phase: 1 }, { kind: 'code', bit: 0, phase: 0 }];
  let prev = sets(0, 0);
  for (let b = 1; b < L; b++) {
    let best = null;
    for (const first of [1, 0]) {
      const s = sets(b, first);
      let on = 0; let off = 0;
      for (const i of s) if (!prev.has(i)) on++;
      for (const i of prev) if (!s.has(i)) off++;
      const score = Math.min(on, off);
      if (!best || score > best.score) best = { first, score };
    }
    out.push({ kind: 'code', bit: b, phase: best.first }, { kind: 'code', bit: b, phase: 1 - best.first });
    prev = sets(b, 1 - best.first);
  }
  return out;
}

export function litIndices(spec, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    if (spec.kind === 'all' || (spec.kind === 'code' && codeBit(i, spec.bit, n) === spec.phase)) out.push(i);
  }
  return out;
}

/**
 * Which LEDs the coded pass missed are worth lighting one at a time in THIS view: those with a string
 * neighbour (within `window`) that was decoded here. They are probably on the side facing the camera,
 * just overlapped by another LED. Long runs that were all missed are on the far side and are picked up
 * by the other views instead.
 */
export function followUpList(unresolved, goodIndices, window = 2) {
  const good = goodIndices instanceof Set ? goodIndices : new Set(goodIndices);
  return unresolved.filter((i) => {
    for (let d = -window; d <= window; d++) if (d && good.has(i + d)) return true;
    return false;
  });
}

/** RGBA frame minus dark frame -> brightness difference per pixel (0..255). */
export function lumaDiff(dark, lit, w, h, out) {
  const n = w * h;
  const d = out && out.length === n ? out : new Uint8Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const v = (lit[p] + lit[p + 1] + lit[p + 2] - (dark ? dark[p] + dark[p + 1] + dark[p + 2] : 0)) / 3;
    d[i] = v > 0 ? (v > 255 ? 255 : v) : 0;
  }
  return d;
}

function windowSum(img, w, h, x, y, r) {
  let s = 0;
  const x0 = Math.max(0, Math.round(x) - r); const x1 = Math.min(w - 1, Math.round(x) + r);
  const y0 = Math.max(0, Math.round(y) - r); const y1 = Math.min(h - 1, Math.round(y) + r);
  for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) s += img[yy * w + xx];
  return s;
}

/** Bright spots in an image: local maxima above a noise-based threshold, closer ones merged. */
export function findBlobs(img, w, h, { minPeak = 6, separation } = {}) {
  const sep = separation ?? Math.max(3, Math.round(Math.min(w, h) / 120));
  // robust noise level: median and spread of a sparse sample (most of a dark-room frame is dark)
  const sample = [];
  for (let i = 0; i < img.length; i += 7) sample.push(img[i]);
  sample.sort((a, b) => a - b);
  const med = sample[sample.length >> 1] || 0;
  const mad = sample.map((v) => Math.abs(v - med)).sort((a, b) => a - b)[sample.length >> 1] || 0;
  const T = Math.max(minPeak, med + 10 * 1.4826 * mad);
  const cands = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const v = img[y * w + x];
      if (v < T) continue;
      let isMax = true;
      for (let dy = -1; dy <= 1 && isMax; dy++) for (let dx = -1; dx <= 1; dx++) {
        if ((dx || dy) && img[(y + dy) * w + x + dx] > v) { isMax = false; break; }
      }
      if (isMax) cands.push({ x, y, v });
    }
  }
  cands.sort((a, b) => b.v - a.v);
  const kept = [];
  const grid = new Map();
  const key = (x, y) => `${Math.floor(x / sep)},${Math.floor(y / sep)}`;
  for (const c of cands) {
    let close = false;
    const gx = Math.floor(c.x / sep); const gy = Math.floor(c.y / sep);
    for (let dy = -1; dy <= 1 && !close; dy++) for (let dx = -1; dx <= 1 && !close; dx++) {
      for (const k of grid.get(`${gx + dx},${gy + dy}`) || []) if (Math.hypot(k.x - c.x, k.y - c.y) < sep) { close = true; break; }
    }
    if (close) continue;
    kept.push(c);
    const kk = key(c.x, c.y);
    if (!grid.has(kk)) grid.set(kk, []);
    grid.get(kk).push(c);
  }
  // subpixel centre: weighted centroid of the core of each spot
  return kept.map((c) => {
    let sx = 0; let sy = 0; let sw = 0;
    const floor = c.v * 0.5;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const x = c.x + dx; const y = c.y + dy;
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const v = img[y * w + x] - floor;
      if (v > 0) { sx += v * x; sy += v * y; sw += v; }
    }
    return { x: sw ? sx / sw : c.x, y: sw ? sy / sw : c.y, peak: c.v };
  });
}

/**
 * Decode one coded pass.
 * pairs: [[onesFrame, zerosFrame], ...] as brightness-difference images (lumaDiff), one pair per bit.
 * Returns { points: [{i, x, y, conf, peak, margin, via}], unresolved: [i...], blobs, rejected, duplicates }.
 */
export function decodeCoded(pairs, w, h, n, { minPeak = 6, minMargin = 0.35, mergeRadius = 0 } = {}) {
  const L = codeLength(n);
  if (pairs.length !== L) throw new Error(`expected ${L} frame pairs, got ${pairs.length}`);
  // Candidate spots from every frame: with only about half the LEDs lit per frame, two LEDs that merge
  // into one spot when everything is on usually show up separately in some frame. Spots found in
  // several frames are merged (closer than ~1.5 px = the same place).
  const img = new Float32Array(w * h);
  const cands = [];
  for (const pair of pairs) {
    for (const f of pair) {
      for (let i = 0; i < img.length; i++) img[i] = f[i];
      boxBlur(img, w, h, 1, 1);
      for (const b of findBlobs(img, w, h, { minPeak, separation: 3 })) cands.push(b);
    }
  }
  cands.sort((a, b) => b.peak - a.peak);
  const blobs = [];
  const cell = 2;
  const grid = new Map();
  for (const c of cands) {
    const gx = Math.floor(c.x / cell); const gy = Math.floor(c.y / cell);
    let hit = null;
    for (let dy = -1; dy <= 1 && !hit; dy++) for (let dx = -1; dx <= 1 && !hit; dx++) {
      for (const k of grid.get(`${gx + dx},${gy + dy}`) || []) if (Math.hypot(k.x - c.x, k.y - c.y) < 1.5) { hit = k; break; }
    }
    if (hit) { hit.n++; continue; }
    const blob = { x: c.x, y: c.y, peak: c.peak, n: 1 };
    blobs.push(blob);
    const key = `${gx},${gy}`;
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(blob);
  }
  const r = 1;
  const reads = [];
  let rejected = 0;
  for (const b of blobs) {
    let code = 0; let check = 0; let margin = 1; let strength = 0;
    for (let bit = 0; bit < L; bit++) {
      const a = windowSum(pairs[bit][0], w, h, b.x, b.y, r);
      const z = windowSum(pairs[bit][1], w, h, b.x, b.y, r);
      const m = Math.abs(a - z) / (a + z + 1e-6);
      if (m < margin) margin = m;
      strength += a + z;
      const v = a > z ? 1 : 0;
      if (bit < L - CHECK_BITS) code |= v << bit; else check |= v << (bit - (L - CHECK_BITS));
    }
    const ok = margin >= minMargin && code < n && (popcount(code) & 3) === check;
    if (!ok) { rejected++; continue; }
    reads.push({ i: code, x: b.x, y: b.y, peak: b.peak, margin, strength });
  }
  // the same code in two places = an LED plus its reflection (or a misread): keep the clearly
  // brighter one, give up on the code when they are close
  const byIdx = new Map();
  for (const rd of reads) { if (!byIdx.has(rd.i)) byIdx.set(rd.i, []); byIdx.get(rd.i).push(rd); }
  // Matched filter: for LED i, add the frames where its code says "on" and subtract the ones where it
  // says "off". LED i adds up L times; a neighbour with a different code mostly cancels out. The peak
  // of that image gives a clean position, and its height compared with plain brightness says how
  // isolated the LED is (1 = alone, lower = a neighbour or reflection is mixed in).
  const R = 3;
  const matched = (i, cx, cy) => {
    const x0 = Math.max(0, Math.round(cx) - R); const x1 = Math.min(w - 1, Math.round(cx) + R);
    const y0 = Math.max(0, Math.round(cy) - R); const y1 = Math.min(h - 1, Math.round(cy) + R);
    const ww = x1 - x0 + 1; const hh = y1 - y0 + 1;
    const m = new Float32Array(ww * hh); const s = new Float32Array(ww * hh);
    for (let bit = 0; bit < L; bit++) {
      const on = codeBit(i, bit, n) ? pairs[bit][0] : pairs[bit][1];
      const off = codeBit(i, bit, n) ? pairs[bit][1] : pairs[bit][0];
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const k = (y - y0) * ww + (x - x0); const p = y * w + x;
        m[k] += on[p] - off[p]; s[k] += on[p];
      }
    }
    let pk = 0; let pi = -1;
    for (let k = 0; k < m.length; k++) if (m[k] > pk) { pk = m[k]; pi = k; }
    if (pi < 0) return null;
    let sx = 0; let sy = 0; let sw = 0;
    for (let k = 0; k < m.length; k++) {
      const v = m[k] - pk * 0.5;
      if (v > 0) { sx += v * (x0 + (k % ww)); sy += v * (y0 + Math.floor(k / ww)); sw += v; }
    }
    return { x: sx / sw, y: sy / sw, isolation: pk / Math.max(1e-6, s[pi]), peak: pk / L };
  };
  const points = [];
  let duplicates = 0;
  let impure = 0;
  for (const [i, all] of byIdx) {
    all.sort((a, b) => b.strength * b.margin - a.strength * a.margin);
    // several bright points of one (large, blooming) LED all read its code: with mergeRadius, keep the
    // strongest of each group (video scans; the live scan leaves such LEDs to a single-LED follow-up)
    const list = [];
    for (const rd of all) if (!mergeRadius || !list.some((q) => Math.hypot(q.x - rd.x, q.y - rd.y) < mergeRadius)) list.push(rd);
    if (list.length > 1) {
      duplicates++;
      if (list[1].strength * list[1].margin > 0.5 * list[0].strength * list[0].margin) continue;
    }
    const best = list[0];
    const mf = matched(i, best.x, best.y);
    if (!mf || mf.isolation < 0.6 || Math.hypot(mf.x - best.x, mf.y - best.y) > 2) { impure++; continue; }
    const strength = Math.min(1, Math.max(0, (mf.peak - minPeak) / 32));
    const clarity = Math.min(1, Math.max(0, (best.margin - 0.3) / 0.4)) * Math.min(1, (mf.isolation - 0.5) / 0.35);
    points.push({ i, x: +(mf.x + 0.5).toFixed(2), y: +(mf.y + 0.5).toFixed(2), conf: +(strength * clarity).toFixed(3), peak: Math.round(mf.peak), margin: +best.margin.toFixed(2), isolation: +mf.isolation.toFixed(2), via: 'code' });
  }
  const have = new Set(points.map((p) => p.i));
  const unresolved = [];
  for (let i = 0; i < n; i++) if (!have.has(i)) unresolved.push(i);
  points.sort((a, b) => a.i - b.i);
  return { points, unresolved, blobs: blobs.length, rejected, duplicates, impure };
}
