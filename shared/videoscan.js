// Video scan: the tree loops a fixed light sequence while the phone's own Camera app records a video; the
// video is decoded afterwards on the computer. Nothing is time-critical while recording, the camera app
// can lock its exposure, and every frame is kept, so it works where a web page's live camera does not
// (iPhones: no exposure lock, late or repeated frames, low-light smoothing that smears LED changes).
//
// One cycle = a marker the decoder can find (all off / all on in a fixed rhythm) + every code frame of the
// coded scan (both complementary halves of each bit, balanced order). Each pattern is held `slotMs`.
import { balancedOrder } from './codescan.js';

export const MARKER = ['off', 'on', 'off', 'on', 'on', 'off']; // unlike anything in the code part

export function videoSequence(n, slotMs = 500) {
  const code = balancedOrder(n);
  const slots = [...MARKER.map((m) => ({ kind: m === 'on' ? 'all' : 'none', marker: m })), ...code];
  return { n, slotMs, slots, markerSlots: MARKER.length, cycleMs: slots.length * slotMs };
}

/** Frames of a slot to use: the settled part (after the change, before the next one). */
export function slotCore(slotStartFrame, slotFrames) {
  const a = Math.round(slotStartFrame + slotFrames * 0.45);
  const b = Math.max(a, Math.round(slotStartFrame + slotFrames * 0.9) - 1);
  return [a, b];
}

/**
 * Find where the cycles start in a video, from its per-frame LED light signal `e` (one value per frame,
 * at `fps`): the marker's off/on rhythm is matched at every possible offset.
 * Returns { start (frame of the first cycle start, may be negative), score }.
 */
export function findCycleStart(e, fps, seq) {
  const sf = (seq.slotMs / 1000) * fps;
  const cf = Math.round(seq.slots.length * sf);
  // robust centring: the code part sits in the middle, marker "on" above, "off" below
  const sorted = [...e].sort((x, y) => x - y);
  const med = sorted[sorted.length >> 1];
  const mad = sorted.map((v) => Math.abs(v - med)).sort((x, y) => x - y)[sorted.length >> 1] || 1;
  const z = e.map((v) => (v - med) / mad);
  // template over one cycle: +1 over marker "on" slots, -1 over "off" slots (whole slots, so the on/off
  // edges pin the position down to the frame)
  const tmpl = new Float32Array(cf);
  seq.slots.forEach((s, k) => {
    if (!s.marker) return;
    for (let f = Math.round(k * sf); f < Math.round((k + 1) * sf) && f < cf; f++) tmpl[f] = s.marker === 'on' ? 1 : -1;
  });
  let best = { start: 0, score: -Infinity };
  for (let S = 0; S < cf; S++) {
    let sum = 0; let cnt = 0;
    for (let t = 0; t < z.length; t++) {
      const v = tmpl[(((t - S) % cf) + cf) % cf];
      if (v) { sum += v * z[t]; cnt++; }
    }
    const score = cnt ? sum / cnt : -Infinity;
    if (score > best.score) best = { start: S, score };
  }
  // the earliest cycle start that can matter (part of a cycle before it may be in the video too)
  return { start: best.start - cf * Math.ceil(best.start / cf), score: best.score, cycleFrames: cf, slotFrames: sf };
}
