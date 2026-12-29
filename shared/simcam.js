// Simulated phone camera: renders the simulator's lit LEDs into an RGBA frame with glow and
// sensor noise so the real detection code can be exercised without hardware.
import { mulberry32 } from './util.js';

/**
 * leds: [{u, v, r, g, b, vis}] with u,v in 0..1 image coordinates (v down), rgb 0..255.
 * Returns Uint8ClampedArray RGBA (w*h*4).
 */
export function renderSimFrame(leds, w, h, opts = {}) {
  const rnd = mulberry32((opts.seed ?? 1) >>> 0);
  const noise = opts.noise ?? 3;
  const ambient = opts.ambient ?? 6;
  const acc = new Float32Array(w * h * 3);
  const sigma = (opts.sigma ?? 0.006) * h; // LED core size in pixels
  for (const led of leds) {
    const lum = (led.r + led.g + led.b) / 3;
    if (lum <= 0 || led.vis <= 0) continue;
    const cx = led.u * w;
    const cy = led.v * h;
    // hidden LEDs glow through the branches: dimmer and more diffuse
    const s = sigma * (led.vis < 0.4 ? 2.2 : 1) * (led.spread || 1);
    const gain = led.vis * (led.vis < 0.4 ? 0.45 : 1) * 1.6;
    const R = Math.ceil(s * 3.5);
    const x0 = Math.max(0, Math.floor(cx - R));
    const x1 = Math.min(w - 1, Math.ceil(cx + R));
    const y0 = Math.max(0, Math.floor(cy - R));
    const y1 = Math.min(h - 1, Math.ceil(cy + R));
    const inv = 1 / (2 * s * s);
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - cx;
        const g = Math.exp(-(dx * dx + dy * dy) * inv) * gain;
        const p = (y * w + x) * 3;
        acc[p] += led.r * g;
        acc[p + 1] += led.g * g;
        acc[p + 2] += led.b * g;
      }
    }
  }
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0, p = 0, q = 0; i < w * h; i++, p += 3, q += 4) {
    const y = (i / w) | 0;
    const amb = ambient * (0.6 + 0.4 * (y / h));
    const nz = (rnd() - 0.5) * 2 * noise;
    out[q] = acc[p] + amb + nz;
    out[q + 1] = acc[p + 1] + amb + nz * 0.9;
    out[q + 2] = acc[p + 2] + amb * 1.2 + nz * 1.1;
    out[q + 3] = 255;
  }
  return out;
}
