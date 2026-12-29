// Output stage for the realtime engine: brightness cap, gamma and a current limiter.
import { clamp } from './util.js';

const gammaTables = new Map();
function gammaTable(gamma) {
  const key = Math.round(gamma * 100);
  let t = gammaTables.get(key);
  if (!t) {
    t = new Uint8Array(1024);
    for (let i = 0; i < 1024; i++) t[i] = Math.round(255 * Math.pow(i / 1023, gamma));
    gammaTables.set(key, t);
  }
  return t;
}

/**
 * frame: Float32Array rgb 0..1 (n*3). out: Uint8Array n*3.
 * opts: { brightness, brightnessCap, gamma, maxCurrentmA, mAPerPixel, deviceBri (0..255) }
 * Returns { mA, scale, limited } - the estimate assumes WLED's master brightness = deviceBri.
 */
export function finishFrame(frame, out, opts = {}) {
  const n3 = frame.length;
  const b = clamp(Math.min(opts.brightness ?? 1, opts.brightnessCap ?? 1));
  const table = gammaTable(opts.gamma || 1);
  let sum = 0;
  for (let i = 0; i < n3; i++) {
    let v = frame[i] * b;
    v = v <= 0 ? 0 : v >= 1 ? 1 : v;
    const o = table[(v * 1023 + 0.5) | 0];
    out[i] = o;
    sum += o;
  }
  const n = n3 / 3;
  const perChannel = (opts.mAPerPixel ?? 55) / 3;
  const devBri = clamp((opts.deviceBri ?? 255) / 255);
  const idle = n * 1; // ~1 mA quiescent per pixel
  let mA = idle + (sum / 255) * perChannel * devBri;
  const max = opts.maxCurrentmA ?? 0;
  let scale = 1;
  if (max > 0 && mA > max) {
    scale = clamp((max - idle) / Math.max(1e-6, mA - idle));
    for (let i = 0; i < n3; i++) out[i] = (out[i] * scale) | 0;
    mA = idle + (mA - idle) * scale;
  }
  return { mA, scale, limited: scale < 1 };
}
