// Find the single lit pixel in a camera frame: (lit - dark) -> blur -> brightest blob -> subpixel centroid.
// Pure functions on typed arrays so the same code runs in a WebWorker and in Node tests.

/** RGBA (Uint8) pair -> Float32 difference image, positive part only. */
export function diffLuma(dark, lit, w, h, out) {
  const n = w * h;
  const d = out && out.length === n ? out : new Float32Array(n);
  if (!dark) {
    for (let i = 0, p = 0; i < n; i++, p += 4) d[i] = (lit[p] + lit[p + 1] + lit[p + 2]) / 3;
    return d;
  }
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const v = (lit[p] - dark[p] + lit[p + 1] - dark[p + 1] + lit[p + 2] - dark[p + 2]) / 3;
    d[i] = v > 0 ? v : 0;
  }
  return d;
}

/** Separable box blur (running sum), repeated `passes` times ~ gaussian. In place, uses tmp. */
export function boxBlur(img, w, h, radius = 2, passes = 2, tmp) {
  if (radius < 1) return img;
  const t = tmp && tmp.length === img.length ? tmp : new Float32Array(img.length);
  const win = radius * 2 + 1;
  for (let pass = 0; pass < passes; pass++) {
    // horizontal: img -> t
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let acc = 0;
      for (let x = -radius; x <= radius; x++) acc += img[row + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        t[row + x] = acc / win;
        const add = Math.min(w - 1, x + radius + 1);
        const sub = Math.max(0, x - radius);
        acc += img[row + add] - img[row + sub];
      }
    }
    // vertical: t -> img
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let y = -radius; y <= radius; y++) acc += t[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        img[y * w + x] = acc / win;
        const add = Math.min(h - 1, y + radius + 1);
        const sub = Math.max(0, y - radius);
        acc += t[add * w + x] - t[sub * w + x];
      }
    }
  }
  return img;
}

/**
 * dark, lit: RGBA Uint8ClampedArray of the same size (dark may be null).
 * Returns { x, y, conf, peak, snr, second, size } with x,y in pixel units (subpixel).
 */
export function detectBlob(dark, lit, w, h, opts = {}) {
  const radius = opts.blurRadius ?? Math.max(1, Math.round(w / 240));
  const img = boxBlur(diffLuma(dark, lit, w, h, opts.scratch), w, h, radius, 2, opts.scratch2);

  // noise statistics on a sparse grid
  let sum = 0; let sum2 = 0; let cnt = 0;
  let peak = -1; let pi = 0;
  const n = w * h;
  for (let i = 0; i < n; i++) {
    const v = img[i];
    if (v > peak) { peak = v; pi = i; }
    if ((i & 3) === 0) { sum += v; sum2 += v * v; cnt++; }
  }
  const mean = sum / cnt;
  const std = Math.sqrt(Math.max(0, sum2 / cnt - mean * mean));
  const px = pi % w;
  const py = (pi / w) | 0;

  // subpixel centroid of everything above 35% of the peak inside a window
  const R = Math.max(4, radius * 4);
  const floor = peak * 0.35;
  let wx = 0; let wy = 0; let ws = 0; let size = 0;
  for (let y = Math.max(0, py - R); y <= Math.min(h - 1, py + R); y++) {
    for (let x = Math.max(0, px - R); x <= Math.min(w - 1, px + R); x++) {
      const v = img[y * w + x] - floor;
      if (v > 0) { wx += v * x; wy += v * y; ws += v; size++; }
    }
  }
  const cx = ws > 0 ? wx / ws : px;
  const cy = ws > 0 ? wy / ws : py;

  // strongest competitor outside the blob (reflections in ornaments, windows, tinsel)
  let second = 0;
  const ex = R * 2;
  const step = 2;
  for (let y = 0; y < h; y += step) {
    const dy = y - py;
    for (let x = 0; x < w; x += step) {
      const dx = x - px;
      if (dx > -ex && dx < ex && dy > -ex && dy < ex) continue;
      const v = img[y * w + x];
      if (v > second) second = v;
    }
  }

  const snr = (peak - mean) / Math.max(std, 0.6);
  const strength = Math.min(1, Math.max(0, (peak - (opts.minPeak ?? 5)) / (opts.fullPeak ?? 32)));
  const clarity = Math.min(1, Math.max(0, (snr - 6) / 18));
  const ratio = peak > 0 ? second / peak : 1;
  const unique = ratio > 0.85 ? 0.35 : ratio > 0.6 ? 1 - (ratio - 0.6) * 2 : 1;
  const conf = strength * clarity * unique;
  return { x: cx + 0.5, y: cy + 0.5, conf, peak, snr, second: ratio, size };
}
