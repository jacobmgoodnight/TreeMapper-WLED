// One LED at a time, the way WLED-Mapper (github.com/eoncire/WLED-Mapper) scans from a phone browser:
// one dark picture of the tree (renewed every few dozen LEDs), then each LED on its own, and the brightest
// new spot is that LED. With a single LED lit the room stays dark, so a phone camera's automatic exposure
// has nothing to react to; that is why this works on iPhones, which cannot lock their exposure in a page.
//
// Written from the ideas, not copied (that repository has no licence file). Added here: instead of a fixed
// settle time, each LED is taken once the picture shows a new spot in two frames in a row that is not
// where the LED before it was. A camera that hands its pictures over late therefore cannot shift LEDs by
// one, and the waits are learned from the LEDs already found, so no camera check is needed beforehand.
//
// Pure code on typed arrays (browser and Node tests); the camera and the lights come in through `io`.
import { median } from './util.js';

/** Brightness per pixel: half luma, half the strongest channel, so white and coloured LEDs both stand out. */
export function brightnessMap(rgba, w, h, out) {
  const n = w * h;
  const b = out && out.length === n ? out : new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = rgba[p]; const g = rgba[p + 1]; const bl = rgba[p + 2];
    const mx = r > g ? (r > bl ? r : bl) : (g > bl ? g : bl);
    b[i] = 0.5 * (0.2126 * r + 0.7152 * g + 0.0722 * bl) + 0.5 * mx;
  }
  return b;
}

/** Average of RGBA frames (less sensor noise). */
export function averageFrames(frames) {
  if (frames.length === 1) return frames[0];
  const n = frames[0].length; const k = frames.length;
  const out = new Uint8ClampedArray(n);
  for (let p = 0; p < n; p++) {
    let s = 0;
    for (let j = 0; j < k; j++) s += frames[j][p];
    out[p] = s / k;
  }
  return out;
}

const box = (roi, w, h) => ({
  x0: Math.max(1, roi ? Math.floor(roi.x * w) : 1),
  x1: Math.min(w - 2, roi ? Math.ceil((roi.x + roi.w) * w) : w - 2),
  y0: Math.max(1, roi ? Math.floor(roi.y * h) : 1),
  y1: Math.min(h - 2, roi ? Math.ceil((roi.y + roi.h) * h) : h - 2),
});

/**
 * Find the one lit LED: (lit - dark) brightness, corrected for an overall exposure shift, 3x3 averaged,
 * brightest spot, signal-to-noise against the background, sub-pixel centroid of the bright core.
 * darkB: brightness map of the dark picture (brightnessMap). lit: RGBA frame.
 * opts: { threshold = 30 (0..255), minSnr = 2.5, minBlob = 2, roi: {x,y,w,h} in 0..1 or null }.
 * Returns { found, x, y, conf, peak, snr, size, second } (x, y in pixels, pixel centres at +0.5).
 */
export function findLed(darkB, lit, w, h, opts = {}) {
  const threshold = opts.threshold ?? 30;
  const minSnr = opts.minSnr ?? 2.5;
  const minBlob = opts.minBlob ?? 2;
  const { x0, x1, y0, y1 } = box(opts.roi, w, h);
  const s = Math.max(w, h) / 640; // window sizes are for a 640 px picture
  const litB = brightnessMap(lit, w, h, opts.scratch?.b);
  const d = opts.scratch?.d && opts.scratch.d.length === w * h ? opts.scratch.d : new Float32Array(w * h);
  const none = { found: false, x: 0, y: 0, conf: 0, peak: 0, snr: 0, size: 0, second: 1 };
  if (x1 - x0 < 4 || y1 - y0 < 4) return none;

  // the camera may have shifted its exposure a little since the dark picture: remove the typical change
  const step = Math.max(2, Math.round(Math.min(x1 - x0, y1 - y0) / 48));
  const samples = [];
  for (let y = y0; y <= y1; y += step) for (let x = x0; x <= x1; x += step) samples.push(litB[y * w + x] - darkB[y * w + x]);
  const off = median(samples);

  for (let y = y0 - 1; y <= y1 + 1; y++) {
    const row = y * w;
    for (let x = x0 - 1; x <= x1 + 1; x++) { const v = litB[row + x] - darkB[row + x] - off; d[row + x] = v > 0 ? v : 0; }
  }

  // brightest 3x3 average (a single hot pixel does not count)
  let peak = 0; let px = -1; let py = -1;
  for (let y = y0; y <= y1; y++) {
    const r0 = (y - 1) * w; const r1 = y * w; const r2 = (y + 1) * w;
    for (let x = x0; x <= x1; x++) {
      const m = (d[r0 + x - 1] + d[r0 + x] + d[r0 + x + 1] + d[r1 + x - 1] + d[r1 + x] + d[r1 + x + 1] + d[r2 + x - 1] + d[r2 + x] + d[r2 + x + 1]) / 9;
      if (m > peak) { peak = m; px = x; py = y; }
    }
  }
  if (px < 0) return none;

  // background noise away from the spot
  const excl = Math.max(8, Math.round(14 * s));
  const sx = Math.max(2, Math.floor((x1 - x0) / 36)); const sy = Math.max(2, Math.floor((y1 - y0) / 36));
  let bs = 0; let bs2 = 0; let bn = 0;
  for (let y = y0; y <= y1; y += sy) {
    const dy = y - py;
    for (let x = x0; x <= x1; x += sx) {
      const dx = x - px;
      if (dx * dx + dy * dy <= excl * excl) continue;
      const v = d[y * w + x]; bs += v; bs2 += v * v; bn++;
    }
  }
  const bgMean = bn ? bs / bn : 0;
  const bgStd = bn ? Math.sqrt(Math.max(0, bs2 / bn - bgMean * bgMean)) : 0;
  const snr = (peak - bgMean) / Math.max(1.5, bgMean + bgStd);

  // centroid of the bright core, weighted by brightness squared (the core counts more than the glow). The
  // window follows the centroid and grows while the core reaches its edge: a blooming LED is a flat
  // saturated disc whose first bright pixel is its top-left corner, not its middle.
  let R = Math.max(6, Math.round(10 * s));
  const Rmax = Math.max(R, Math.round(40 * s));
  let cx = px; let cy = py; let size = 0;
  for (let it = 0; it < 8; it++) {
    const ix = Math.round(cx); const iy = Math.round(cy);
    const wx0 = Math.max(x0, ix - R); const wx1 = Math.min(x1, ix + R);
    const wy0 = Math.max(y0, iy - R); const wy1 = Math.min(y1, iy + R);
    let raw = 0;
    for (let y = wy0; y <= wy1; y++) for (let x = wx0; x <= wx1; x++) if (d[y * w + x] > raw) raw = d[y * w + x];
    const cut = Math.max(threshold * 0.45, raw * 0.4, bgMean + 3 * bgStd);
    let sw = 0; let swx = 0; let swy = 0; let edge = false; size = 0;
    for (let y = wy0; y <= wy1; y++) {
      for (let x = wx0; x <= wx1; x++) {
        const v = d[y * w + x];
        if (v >= cut) {
          const q = v * v; sw += q; swx += q * x; swy += q * y; size++;
          if (x === ix - R || x === ix + R || y === iy - R || y === iy + R) edge = true;
        }
      }
    }
    if (!(sw > 0)) break;
    const nx = swx / sw; const ny = swy / sw;
    const moved = Math.hypot(nx - cx, ny - cy);
    cx = nx; cy = ny;
    if (edge && R < Rmax) { R = Math.min(Rmax, Math.round(R * 1.5)); continue; }
    if (moved < 0.25) break;
  }

  // a second spot as bright elsewhere (reflection in a bauble or a window) makes the answer doubtful
  let second = 0; const ex = R * 3;
  for (let y = y0; y <= y1; y += 2) {
    const r0 = (y - 1) * w; const r1 = y * w; const r2 = (y + 1) * w;
    for (let x = x0; x <= x1; x += 2) {
      if (Math.abs(x - px) < ex && Math.abs(y - py) < ex) continue;
      if (d[r1 + x] <= second) continue;
      const m = (d[r0 + x - 1] + d[r0 + x] + d[r0 + x + 1] + d[r1 + x - 1] + d[r1 + x] + d[r1 + x + 1] + d[r2 + x - 1] + d[r2 + x] + d[r2 + x + 1]) / 9;
      if (m > second) second = m;
    }
  }
  const ratio = peak > 0 ? second / peak : 1;

  const found = peak >= threshold && size >= minBlob && snr >= minSnr;
  // just over the threshold: accepted, but with little weight in the map; twice the threshold: full weight
  const q = Math.min(1, Math.max(0, (peak - threshold) / threshold)) * Math.min(1, snr / (4 * minSnr));
  let conf = found ? 0.45 + 0.55 * q : 0.3 * Math.min(1, peak / threshold) * Math.min(1, snr / minSnr);
  if (found && ratio > 0.9) conf = Math.min(conf, 0.4);
  return { found, x: cx + 0.5, y: cy + 0.5, conf, peak, snr, size, second: ratio, noise: Math.max(1.5, bgMean + bgStd) };
}

/** Show the detector's exposure-corrected change and measure clipping around its candidate. */
export function diagnoseLed(dark, lit, w, h, opts) {
  const delta = new Float32Array(w * h);
  const hit = findLed(brightnessMap(dark, w, h), lit, w, h, { ...opts, scratch: { d: delta } });
  let core = 0;
  let clipped = 0;
  if (hit.peak > 0) {
    const radius = Math.max(4, Math.ceil(Math.sqrt(hit.size)));
    const cut = Math.max(8, hit.peak * 0.5);
    for (let y = Math.max(0, Math.floor(hit.y) - radius); y < Math.min(h, hit.y + radius); y++) {
      for (let x = Math.max(0, Math.floor(hit.x) - radius); x < Math.min(w, hit.x + radius); x++) {
        const p = y * w + x;
        if (delta[p] < cut) continue;
        core++;
        const q = p * 4;
        if (Math.max(lit[q], lit[q + 1], lit[q + 2]) >= 250) clipped++;
      }
    }
  }
  return { ...hit, delta, clipped: core ? clipped / core : 0 };
}

const quantile = (vals, q) => {
  const a = Float64Array.from(vals).sort();
  return a.length ? a[Math.min(a.length - 1, Math.max(0, Math.round(q * (a.length - 1))))] : 0;
};
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

/** `count` LED indices spread evenly along the string (for a quick test or a position check). */
export function sampleIndices(n, count) {
  const k = Math.max(1, Math.min(n, count));
  const out = [];
  for (let j = 0; j < k; j++) out.push(Math.min(n - 1, Math.floor(((j + 0.5) * n) / k)));
  return [...new Set(out)];
}

/**
 * The scan itself. io = { w, h, light(i) (i = -1: all off), frame() -> RGBA of the next camera frame,
 * sleep(ms), now() -> ms, stopped?() }.
 * opts = { threshold, roi, darkEvery = 30, minWaitMs = 0, firstTimeoutMs = 1100 }.
 */
export class SingleLedScanner {
  constructor(io, opts = {}) {
    this.io = io; this.w = io.w; this.h = io.h;
    this.opts = { darkEvery: 30, minWaitMs: 0, firstTimeoutMs: 1100, ...opts };
    const n = this.w * this.h;
    this.det = { threshold: opts.threshold ?? 30, roi: opts.roi || null, scratch: { b: new Float32Array(n), d: new Float32Array(n) } };
    this.darkB = null; this.dark = null; this.darkAge = 0;
    this.recent = []; // where the last LEDs that were found are (a late picture still shows them)
    this.seen = []; // how long after switching on recent LEDs first showed (ms)
    this.frameMs = 33; this.lastT = null;
    this.stats = { measured: 0, found: 0, stale: 0, timeouts: 0, darks: 0 };
  }

  /** Typical time between switching an LED on and the camera showing it (ms), null until known. */
  get delayMs() { return this.seen.length >= 3 ? Math.round(median(this.seen)) : null; }
  get tol() { return Math.max(3, 0.008 * Math.max(this.w, this.h)); }
  /** Frames earlier than this cannot show the new LED yet: don't even look. */
  minWait() { return this.seen.length < 3 ? this.opts.minWaitMs : Math.max(this.opts.minWaitMs, Math.min(400, quantile(this.seen, 0.1) * 0.6)); }
  /** No new spot by now: the LED is hidden from this side. */
  timeout() { return this.seen.length < 3 ? this.opts.firstTimeoutMs : Math.min(1500, Math.max(300, quantile(this.seen, 0.9) + 2 * this.frameMs + 120)); }
  /** Forget the dark picture (after a pause, or when the phone may have moved). */
  invalidate() { this.darkB = null; this.dark = null; this.recent = []; }

  async frame() {
    if (this.io.stopped?.()) throw new Error('stopped');
    const f = await this.io.frame();
    const t = this.io.now();
    if (this.lastT !== null) { const dt = t - this.lastT; if (dt > 5 && dt < 200) this.frameMs = this.frameMs * 0.9 + dt * 0.1; }
    this.lastT = t;
    return f;
  }

  /**
   * All LEDs off, then a dark picture once the camera holds still: two averaged pairs a moment apart must
   * agree (no LED still glowing in an old picture, exposure no longer drifting).
   */
  async refreshDark() {
    const { io, w, h } = this;
    await io.light(-1);
    this.recent = [];
    await io.sleep(this.darkB ? Math.max(250, this.timeout()) : 900);
    const t0 = io.now();
    const det = { ...this.det, threshold: Math.max(12, this.det.threshold * 0.6) };
    let a = averageFrames([await this.frame(), await this.frame()]);
    for (;;) {
      await io.sleep(250);
      const b = averageFrames([await this.frame(), await this.frame()]);
      const ab = brightnessMap(a, w, h); const bb = brightnessMap(b, w, h);
      let ma = 0; let mb = 0;
      for (let i = 0; i < ab.length; i += 97) { ma += ab[i]; mb += bb[i]; }
      const drift = Math.abs(ma - mb) / Math.ceil(ab.length / 97);
      const changed = findLed(ab, b, w, h, det).found || findLed(bb, a, w, h, det).found;
      a = averageFrames([a, b]);
      if ((!changed && drift < 1.5) || io.now() - t0 > 4000) break;
    }
    this.dark = a;
    this.darkB = brightnessMap(a, w, h);
    this.darkAge = 0;
    this.stats.darks++;
  }

  /** Light LED i and find it. Returns { i, found, x, y, conf, peak, snr, size, ms, stale }. */
  async measure(i) {
    const { io, w, h } = this;
    if (!this.darkB || this.darkAge >= this.opts.darkEvery) await this.refreshDark();
    this.darkAge++;
    this.stats.measured++;
    await io.light(i);
    const t0 = io.now();
    const wait = this.minWait();
    if (wait > 0) await io.sleep(wait);
    const limit = this.timeout();
    const avoid = this.recent.slice();
    const tol = this.tol;
    const last = [];
    let cand = null; let best = null; let stale = 0;
    for (;;) {
      const f = await this.frame();
      const t = io.now() - t0;
      last.push(f); if (last.length > 3) last.shift();
      const r = findLed(this.darkB, f, w, h, this.det);
      if (!best || r.conf > best.conf) best = r;
      if (r.found && t < limit * 0.8 && avoid.some((p) => dist(p, r) < tol)) {
        stale++; cand = null; // still the LED before this one: the picture is running behind
      } else if (r.found) {
        if (cand && dist(cand.r, r) < tol) {
          const avg = findLed(this.darkB, averageFrames([cand.f, f]), w, h, this.det);
          return this.accept(i, avg.found ? avg : r, cand.t, stale);
        }
        cand = { r, f, t };
      } else cand = null;
      if (t >= limit) break;
    }
    // nothing steady: a faint LED may still show in the average of the last frames
    const r = findLed(this.darkB, averageFrames(last), w, h, this.det);
    if (r.found && !avoid.some((p) => dist(p, r) < tol)) return this.accept(i, r, null, stale);
    this.stats.timeouts++;
    if (stale) this.stats.stale++;
    const b = best || r;
    return { i, found: false, x: b.x, y: b.y, conf: Math.min(b.conf, 0.3), peak: b.peak, snr: b.snr, size: b.size, ms: null, stale };
  }

  accept(i, r, firstMs, stale) {
    // learn the camera's delay only from clean cases (not an LED right next to the one before, which is
    // taken late on purpose)
    if (firstMs !== null && !stale) { this.seen.push(firstMs); if (this.seen.length > 25) this.seen.shift(); }
    this.recent.push({ x: r.x, y: r.y }); if (this.recent.length > 2) this.recent.shift();
    this.stats.found++;
    if (stale) this.stats.stale++;
    return { i, found: true, x: r.x, y: r.y, conf: r.conf, peak: r.peak, snr: r.snr, size: r.size, ms: firstMs === null ? null : Math.round(firstMs), stale };
  }
}
