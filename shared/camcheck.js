// "Can the camera see the LEDs?" plus the picture-change helpers the scan uses to stay in step with the
// camera. Phone cameras (iPhones especially, where exposure cannot be locked from a web page) hand frames
// to the page with a delay that can be long and can vary, so the scan never trusts a fixed wait: after
// every change of the LEDs it waits until the picture actually shows the change.
import { lumaDiff, findBlobs } from './codescan.js';
import { boxBlur } from './detect.js';

const luma = (d, p) => d[p] * 0.3 + d[p + 1] * 0.59 + d[p + 2] * 0.11;

/** |b - a| brightness per pixel, lightly blurred (Float32Array). */
export function absDiff(a, b, w, h) {
  const n = w * h;
  const img = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const v = (b[p] + b[p + 1] + b[p + 2] - a[p] - a[p + 1] - a[p + 2]) / 3;
    img[i] = v < 0 ? -v : v;
  }
  boxBlur(img, w, h, 1, 1);
  return img;
}

/** Sensor noise between two frames of an unchanged scene: a high percentile of the blurred difference. */
export function noiseLevel(a, b, w, h) {
  const img = absDiff(a, b, w, h);
  const s = [];
  for (let i = 0; i < img.length; i += 3) s.push(img[i]);
  s.sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.999))] || 0;
}

/** Smallest change that counts as an LED turning on or off, given the measured noise. */
export const dotThreshold = (noise) => Math.max(8, Math.round(noise * 1.6 + 4));

/** How many separate LED-sized spots changed between two frames (on or off). */
export function changeDots(a, b, w, h, minPeak) {
  return findBlobs(absDiff(a, b, w, h), w, h, { minPeak, separation: 3 }).length;
}

/** Brightness per pixel (Float32Array). */
export function lumaOf(f, w, h) {
  const n = w * h; const o = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) o[i] = (f[p] + f[p + 1] + f[p + 2]) / 3;
  return o;
}

/** Per-pixel running minimum ('min') or maximum ('max') of the frames seen so far. */
export function envelope(env, l, mode) {
  if (!env) return Float32Array.from(l);
  if (mode === 'min') { for (let i = 0; i < l.length; i++) if (l[i] < env[i]) env[i] = l[i]; } else { for (let i = 0; i < l.length; i++) if (l[i] > env[i]) env[i] = l[i]; }
  return env;
}

/** How many LED-sized spots are brighter in `hi` than in `lo` (both from lumaOf / envelope). */
export function dotsBrighter(lo, hi, w, h, minPeak) {
  const img = new Float32Array(w * h);
  for (let i = 0; i < img.length; i++) { const v = hi[i] - lo[i]; img[i] = v > 0 ? v : 0; }
  boxBlur(img, w, h, 1, 1);
  return findBlobs(img, w, h, { minPeak, separation: 3 }).length;
}

// ---------------- balanced patterns ----------------
// In a dark room, half the tree at scan brightness lights up the whole room, and a phone that cannot lock
// its exposure (iPhone) re-adjusts: the WHOLE picture changes, not just the LED dots. Two defences:
//  1. the scan alternates between complementary halves of the tree (A: half on, B: the other half on), so
//     the total light stays the same and the camera has nothing to re-adjust to; each LED is found by
//     comparing A with B directly, no "all off" picture needed;
//  2. differences are high-passed: smooth changes over the picture (exposure, room light) are removed and
//     only dot-sized changes count.

const HP_RADIUS = 10;

/**
 * From la to lb: where it got brighter (up) and where it got darker (down), each denoised and with its
 * smooth part removed. The two are filtered separately: filtering the signed difference would put a dark
 * ring around every brightened dot, which would then count as "darker" spots.
 */
export function hpParts(la, lb, w, h) {
  const n = w * h;
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = lb[i] - la[i];
  boxBlur(d, w, h, 1, 1);
  const up = new Float32Array(n); const down = new Float32Array(n);
  for (let i = 0; i < n; i++) { const v = d[i]; if (v > 0) up[i] = v; else down[i] = -v; }
  for (const x of [up, down]) {
    const m = Float32Array.from(x);
    boxBlur(m, w, h, HP_RADIUS, 1);
    for (let i = 0; i < n; i++) { const v = x[i] - m[i]; x[i] = v > 0 ? v : 0; }
  }
  return { up, down };
}

/** Dot-sized spots that got brighter (up) and darker (down) from la to lb, smooth changes ignored. */
export function swapCounts(la, lb, w, h, minPeak) {
  const p = hpParts(la, lb, w, h);
  return { up: findBlobs(p.up, w, h, { minPeak, separation: 3 }).length, down: findBlobs(p.down, w, h, { minPeak, separation: 3 }).length };
}

/**
 * Did the picture show a change from one LED pattern to another? `on` / `off`: how many LEDs were switched
 * on / off; perLed: share of LEDs that show up as a spot. A real change brightens some spots and darkens
 * OTHER spots in about that proportion; the camera re-adjusting its exposure moves everything one way
 * (all lit dots brighter, or all darker), so a lopsided change does not count.
 */
export function swapSeen({ up, down }, on, off, perLed = 0.35) {
  const needUp = on ? Math.max(4, Math.round(on * perLed * 0.3)) : 0;
  const needDown = off ? Math.max(4, Math.round(off * perLed * 0.3)) : 0;
  if (up < needUp || down < needDown) return false;
  if (!on || !off) return on ? down <= up * 3 : up <= down * 3; // one-sided step (tiny LED counts only)
  const exp = (on + 1) / (off + 1); const obs = (up + 1) / (down + 1);
  return obs / exp < 3 && exp / obs < 3;
}

/** Changed spots between two pictures of the SAME pattern, ignoring a one-way exposure change. */
export function mismatchCount(la, lb, w, h, minPeak) {
  const c = swapCounts(la, lb, w, h, minPeak);
  return 2 * Math.min(c.up, c.down);
}

/** Spots brighter in lb than in la (high-passed). */
export function brighterCount(la, lb, w, h, minPeak) {
  return findBlobs(hpParts(la, lb, w, h).up, w, h, { minPeak, separation: 3 }).length;
}

/** Noise of the high-passed difference between two frames of an unchanged scene (99.9th percentile). */
export function hpNoise(la, lb, w, h) {
  const p = hpParts(la, lb, w, h);
  const s = [];
  for (let i = 0; i < p.up.length; i += 3) s.push(Math.max(p.up[i], p.down[i]));
  s.sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.999))] || 0;
}

/** Images for decoding one code bit: [where A is brighter than B, where B is brighter than A], 0..255. */
export function pairImages(la, lb, w, h) {
  const p = hpParts(la, lb, w, h); // from A to B: "down" = A brighter, "up" = B brighter
  const a = new Uint8Array(p.up.length); const b = new Uint8Array(p.up.length);
  for (let i = 0; i < a.length; i++) { a[i] = p.down[i] > 255 ? 255 : p.down[i]; b[i] = p.up[i] > 255 ? 255 : p.up[i]; }
  return [a, b];
}

/**
 * Judge the camera from pictures of the two complementary halves (A twice, B twice).
 * n: number of LEDs (every LED changes between A and B).
 */
export function assessSwap({ a1, b1, a2, b2, frameA }, w, h, n, minPeak) {
  const swap = swapCounts(a2, b2, w, h, minPeak);
  const spots = swap.up + swap.down;
  const mismatch = Math.max(mismatchCount(a1, a2, w, h, minPeak), mismatchCount(b1, b2, w, h, minPeak));
  let mean = 0;
  if (frameA) { for (let p = 0; p < frameA.length; p += 4) mean += frameA[p] + frameA[p + 1] + frameA[p + 2]; mean /= (frameA.length / 4) * 3; }
  const need = Math.max(12, Math.min(60, Math.round(n * 0.1)));
  const stats = { spots, up: swap.up, down: swap.down, mismatch, expected: n, need, minPeak, mean: +mean.toFixed(1) };
  let reason = 'ok';
  if (mismatch > Math.max(need, spots * 0.35)) reason = 'sync';
  else if (spots > n * 1.6 + 10) reason = 'noisy';
  else if (spots < need) reason = mean > 110 ? 'bright' : 'few';
  return { ok: reason === 'ok', reason, need, stats, message: MESSAGES[reason]({ ...stats }, need) };
}

function dots(diff, w, h, minPeak) {
  const img = Float32Array.from(diff);
  boxBlur(img, w, h, 1, 1);
  return findBlobs(img, w, h, { minPeak, separation: 3 }).length;
}

/**
 * dark, lit: RGBA frames (Uint8ClampedArray). expected: how many LEDs were lit in `lit`.
 * minPeak: change threshold (from the measured noise; default suits a dark room).
 */
export function assessCamera(dark, lit, w, h, expected = 100, { minPeak = 6 } = {}) {
  const n = w * h;
  let changed = 0; let darkSum = 0; let darkBright = 0; let litSat = 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (dark[p] !== lit[p] || dark[p + 1] !== lit[p + 1] || dark[p + 2] !== lit[p + 2]) changed++;
    const a = luma(dark, p); const b = luma(lit, p);
    darkSum += a;
    if (a > 200) darkBright++;
    if (b >= 250) litSat++;
  }
  const diff = lumaDiff(dark, lit, w, h);
  let diffMax = 0; let glow = 0;
  const sorted = [];
  for (let i = 0; i < n; i++) { const v = diff[i]; if (v > diffMax) diffMax = v; if (v > 40) glow++; if (i % 5 === 0) sorted.push(v); }
  sorted.sort((a, b) => a - b);
  const diffMedian = sorted[sorted.length >> 1] || 0;
  const spots = dots(diff, w, h, minPeak);
  // spots that were brighter in the "off" picture: the camera is out of step with the LEDs
  const offSpots = dots(lumaDiff(lit, dark, w, h), w, h, minPeak);
  let darker = 0;
  for (let i = 0, p = 0; i < n; i += 5, p += 20) if (luma(lit, p) < luma(dark, p) - 6) darker++;
  const stats = {
    spots, offSpots, expected, minPeak, diffMax: Math.round(diffMax), diffMedian: Math.round(diffMedian),
    darkMean: +(darkSum / n).toFixed(1), darkBright: +(darkBright / n).toFixed(4),
    litSaturated: +(litSat / n).toFixed(4), glow: +(glow / n).toFixed(4), changed: +(changed / n).toFixed(4),
    darker: +(darker / (n / 5)).toFixed(4),
  };
  const need = Math.max(8, Math.min(30, Math.round(expected * 0.1)));
  const tooMany = spots > expected * 2 + 10; // noise counted as LEDs
  let reason;
  if (changed === 0) reason = 'frozen';
  else if (offSpots >= need && offSpots >= spots * 0.6) reason = 'sync';
  else if (spots >= need && !tooMany && stats.glow < 0.08) reason = 'ok';
  else if (stats.darkMean > 90 || stats.darkBright > 0.05) reason = 'bright';
  else if (stats.diffMedian >= 6 || stats.darker > 0.2) reason = 'autoexposure';
  else if (stats.glow >= 0.03 || stats.litSaturated > 0.03) reason = 'overexposed';
  else if (tooMany) reason = 'noisy';
  else if (diffMax < 14) reason = stats.darkMean < 2 ? 'black' : 'unseen';
  else reason = 'few';
  return { ok: reason === 'ok', reason, need, stats, message: MESSAGES[reason](stats, need) };
}

const DARKEN = 'Close the blinds all the way and turn the room lights off. Do not add light on the tree: the LEDs need to be the brightest thing in the picture (evening is easiest).';
export const MESSAGES = {
  ok: (s) => `The camera sees the LEDs (${s.spots} dots).`,
  frozen: () => 'The camera picture is not updating (frozen). Reload the page, open the camera again, and keep this page in front.',
  sync: () => 'The camera pictures do not follow the LEDs consistently: the same LED pattern looked different each time it was shown. Keep the phone and the tree still, make sure nothing moves in view (people, pets, a fan), reload the page and try again.',
  lag: (s) => `The LEDs did not show up in the camera within ${Math.round((s.waitedMs || 0) / 1000)} s of lighting them. Did half the tree light up white? If it did, the camera picture is running very late or the room is too bright. ${DARKEN}`,
  bright: () => `The room is too bright for the LEDs to stand out. ${DARKEN}`,
  autoexposure: () => `The whole picture changed brightness when the LEDs lit: the camera keeps re-adjusting its exposure (iPhones cannot lock it from a web page). ${DARKEN}`,
  overexposed: (s) => `The LEDs blur into one big glow instead of separate dots (${s.spots} dots found). Lower the exposure (sliders below the preview), or move the phone a bit further back, then try again.`,
  noisy: (s) => `The picture is too noisy: ${s.spots} "dots" changed but only ${s.expected} LEDs were lit, so the LEDs cannot be told from noise. ${DARKEN}`,
  black: () => 'The picture is black and the LEDs did not show up. The exposure may be far too short (raise "Exposure time"), or the lens is covered.',
  unseen: () => 'The camera did not see the LEDs change. Did half the tree flash white for a moment? If it did not, WLED is not showing the scan; tap Native at the top, wait a few seconds and try again. If it did, the tree is probably out of the picture or the exposure is far too short.',
  few: (s, need) => `Only ${s.spots} LED dots were visible (at least ${need} expected). Check that the whole tree is in the picture and in focus. ${DARKEN}`,
};
