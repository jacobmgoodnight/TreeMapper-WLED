// Record a scene as a seamless looping GIF that WLED 16's "Image" effect plays on its own, so an effect
// tried here keeps running with this computer off. How WLED 16 uses it (wled00/image_loader.cpp):
//  - the file played is the segment's NAME (must end in .gif), read from WLED's file system;
//  - images up to 320 x 320; on a 1D strip the image's pixels are laid along the LEDs in reading order,
//    and when the image has more pixels than the strip, pixel k lands on LED floor(k * leds / pixels);
//  - each frame waits its GIF delay (speed 128 = as recorded).
// So for 373 LEDs the image is 20 x 19 = 380 pixels, and pixel k carries the colour of LED floor(k*373/380).
import { prepareGeometry } from '../shared/effects.js';
import { Compositor } from '../shared/compositor.js';
import { encodeGif } from '../shared/gif.js';
import { picturePeriod } from '../shared/picture.js';

export const MAX_SIDE = 320;

/** Image size for n LEDs: about square, at most 320 wide, at least n pixels. */
export function gifShape(n) {
  let w = Math.min(MAX_SIDE, Math.ceil(Math.sqrt(n)));
  let h = Math.ceil(n / w);
  if (h > MAX_SIDE) { h = MAX_SIDE; w = Math.ceil(n / h); }
  return { w, h };
}

/** LED shown by image pixel k (WLED's mapping when the image has more pixels than the strip). */
export const ledForPixel = (k, n, total) => (total === n ? k : Math.floor((k * n) / total));

// Speed nudges tried when looking for a loop length the scene repeats at exactly (a few % is not visible).
const NUDGES = [1, ...Array.from({ length: 16 }, (_, k) => 1 + (k % 2 ? -1 : 1) * 0.01 * (1 + (k >> 1)))]; // 1, 1.01, 0.99, ... 1.08, 0.92
// "The same frame": the seam must differ by under a fifth of an ordinary frame-to-frame step (so it is
// invisible however fast the scene moves), and by under ~1/255 on average for still scenes.
const EXACT_STEP = 0.2;
const EXACT = 0.004;
const EXACT_MAX = 0.05; // and no single bulb more than ~13/255 off (a small flame or spark would hide in the mean)
const WINDOW = 6; // frames compared, so the motion matches too, not just one still

function renderRun(G, palettes, scene, viewerAngle, speed, dt, warmup, count) {
  const comp = new Compositor(G, palettes, { viewerAngle });
  comp.setScene({ ...scene, speed: (scene.speed ?? 1) * speed });
  const buf = new Float32Array(G.n * 3);
  for (let t = 0; t < warmup; t += dt) comp.render(dt, buf);
  const raw = [];
  for (let k = 0; k < count; k++) { comp.render(dt, buf); raw.push(Float32Array.from(buf)); }
  return raw;
}

/** How different the first WINDOW frames are from the WINDOW frames starting at L. */
function seamDiff(raw, L) {
  let s = 0; let c = 0; let max = 0;
  for (let k = 0; k < WINDOW; k++) {
    const a = raw[k]; const b = raw[L + k];
    for (let i = 0; i < a.length; i += 1) { const d = Math.abs(a[i] - b[i]); s += d; if (d > max) max = d; }
    c += a.length;
  }
  return { mean: s / c, max };
}

/**
 * Render a loop of a scene at `fps` that WLED can repeat for ever.
 *  - Perfect loop: most scenes are made of motions that repeat. The shortest length from `minSeconds` to
 *    `seconds` at which the scene comes back to exactly where it started is found, nudging the scene's
 *    speed by up to 8% so its cycles fit a whole number of frames. That loop has no seam at all, and is
 *    often shorter (smaller file).
 *  - Otherwise (random sparkles, snow): the length near `seconds` with the least different seam is used,
 *    and the first `fade` seconds are blended with what follows the end, as before.
 */
export function renderLoop({ pixels, heightM, palettes, scene, seconds = 15, fps = 20, viewerAngle = 0, warmup = 2, fade = 1.5, minSeconds = 4, perfect = true }) {
  const G = prepareGeometry(pixels, heightM);
  const dt = 1 / fps;
  const maxN = Math.max(2, Math.round(seconds * fps));
  const minN = Math.min(maxN, Math.max(2, Math.round(minSeconds * fps)));
  const F0 = Math.min(maxN - 1, Math.round(fade * fps));
  if (perfect) {
    let best = null;
    for (const speed of NUDGES) {
      const raw = renderRun(G, palettes, scene, viewerAngle, speed, dt, warmup, maxN + Math.max(WINDOW, F0));
      const step = seamDiff(raw, 1).mean; // an ordinary frame-to-frame change
      const exactAt = Math.min(EXACT, Math.max(1e-4, step * EXACT_STEP));
      for (let L = minN; L <= maxN; L++) {
        const { mean, max } = seamDiff(raw, L);
        if (mean < exactAt && max < EXACT_MAX) { if (!best || !best.exact || L < best.N) best = { exact: true, N: L, speed, raw, d: mean }; break; }
        // not exact (unnudged only): the least different seam in the last fifth of the range
        if (speed === 1 && L >= Math.round(maxN * 0.8) && (!best || (!best.exact && mean < best.d - 1e-6))) best = { exact: false, N: L, speed, raw, d: mean };
      }
      if (best?.exact && speed === 1) break; // already exact without any nudge
    }
    if (best.exact) return { G, frames: best.raw.slice(0, best.N), fps, exact: true, speed: best.speed };
    return { G, frames: crossfade(best.raw, best.N, F0), fps, exact: false, speed: best.speed };
  }
  const raw = renderRun(G, palettes, scene, viewerAngle, 1, dt, warmup, maxN + F0);
  return { G, frames: crossfade(raw, maxN, F0), fps, exact: false, speed: 1 };
}

/** The first F frames are blended with what comes right after frame N, so frame N-1 runs into frame 0. */
function crossfade(raw, N, F) {
  F = Math.min(F, N - 1);
  const frames = [];
  for (let k = 0; k < N; k++) {
    const a = raw[k];
    if (k < F) {
      const b = raw[N + k]; const w = (k + 0.5) / F; // k = 0 is mostly "what follows the last frame"
      const m = new Float32Array(a.length);
      for (let i = 0; i < a.length; i++) m[i] = b[i] + (a[i] - b[i]) * w;
      frames.push(m);
    } else frames.push(a);
  }
  return frames;
}

/** Frames (0..1 per channel, LED order) -> image frames (bytes, pixel order). WLED applies its own gamma. */
export function toImageFrames(frames, n) {
  const { w, h } = gifShape(n);
  const total = w * h;
  return {
    w, h,
    frames: frames.map((fr) => {
      const out = new Uint8Array(total * 3);
      for (let k = 0; k < total; k++) {
        const led = ledForPixel(k, n, total);
        for (let c = 0; c < 3; c++) out[k * 3 + c] = Math.round(Math.min(1, Math.max(0, fr[led * 3 + c])) * 255);
      }
      return out;
    }),
  };
}

export const LONGEST = 30; // seconds: the longest slow cycle recorded whole

/**
 * What a recording of this scene needs.
 *  - { liveOnly }: the scene changes by the day (Christmas Countdown), so a recording would go stale.
 *  - Otherwise { seconds, fps }: normally as asked; but a layer with a slow cycle (Frost creep's 30 s freeze
 *    and thaw) longer than `seconds` and at most LONGEST is recorded whole, at a lower frame rate so the
 *    file stays about the size of a normal recording.
 */
export function recordingPlan(scene, { seconds = 15, fps = 20 } = {}) {
  const layers = (scene?.layers || []).filter((l) => (l.opacity ?? 1) > 0);
  if (layers.some((l) => l.effect === 'countdown')) return { liveOnly: 'It changes every day, so it can only play from this app, not from a recording.' };
  let period = 0;
  for (const l of layers) {
    const c = l.effect === 'picture' ? picturePeriod(l.params?.pic) : Number(l.params?.cycle); // a GIF's own length counts as its cycle
    if (!(c > 0)) continue;
    const p = c / ((scene.speed ?? 1) * (l.speed ?? 1));
    if (p > seconds && p <= LONGEST) period = Math.max(period, p);
  }
  if (!period) return { seconds, fps };
  return { seconds: period, fps: Math.max(10, Math.round((fps * seconds) / period)), wholeCycle: true };
}

export function recordScene(opts) {
  const { G, frames, fps, exact, speed } = renderLoop(opts);
  const img = toImageFrames(frames, G.n);
  const gif = encodeGif({ width: img.w, height: img.h, frames: img.frames, delayCs: Math.round(100 / fps) });
  return { gif, w: img.w, h: img.h, frames: frames.length, fps, seconds: frames.length / fps, leds: G.n, loop: exact ? 'perfect' : 'blended', speed };
}

/** A WLED-safe file name for a scene: short, lower case, ends in .gif. */
export function gifName(sceneName) {
  const slug = String(sceneName || 'scene').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'scene';
  return `tm-${slug}.gif`;
}
