// Stand-in animations that show how a LAYOUT orders the pixels, drawn on the 3D tree.
// They are not WLED's effects (the app never runs those); they only make the ordering visible.
import { inverseMap } from '/shared/layouts.js';
import { hsv } from '/shared/util.js';

/** Per physical pixel: where it sits in the layout. 1D -> {u}; 2D -> {cx, cy} (0..1), or -1 when unmapped. */
export function layoutCoords(layout, n) {
  const u = new Float32Array(n).fill(-1);
  const cx = new Float32Array(n).fill(-1);
  const cy = new Float32Array(n).fill(-1);
  if (!layout || !layout.map) { for (let p = 0; p < n; p++) u[p] = n > 1 ? p / (n - 1) : 0; return { u, cx, cy, is2d: false, count: n }; }
  const inv = inverseMap(layout.map, n);
  for (let p = 0; p < n; p++) {
    const j = inv[p];
    if (j < 0) continue;
    u[p] = layout.count > 1 ? j / (layout.count - 1) : 0;
    if (layout.kind === '2d') { cx[p] = ((j % layout.w) + 0.5) / layout.w; cy[p] = (Math.floor(j / layout.w) + 0.5) / layout.h; }
  }
  return { u, cx, cy, is2d: layout.kind === '2d', count: layout.count };
}

const tmp = [0, 0, 0];

/**
 * style: 'order' (rainbow + chase), 'fire', 'sparkle', 'bars' (2D), 'plasma' (2D), 'text-ish' (2D columns)
 * range: [from, to] fraction of the layout the layer covers; pixels outside get nothing.
 * Writes additively into out (Float32Array n*3) scaled by gain.
 */
export function paintLayer(C, n, t, out, { style = 'order', from = 0, to = 1, rows = [0, 1], gain = 1, interleave = null, add = false } = {}) {
  for (let p = 0; p < n; p++) {
    let r = 0; let g = 0; let b = 0;
    let inside = C.u[p] >= 0;
    let u = C.u[p];
    if (inside && C.is2d) {
      inside = C.cx[p] >= from && C.cx[p] <= to && C.cy[p] >= rows[0] && C.cy[p] <= rows[1];
    } else if (inside) {
      inside = u >= from && u <= to;
      if (inside && interleave && interleave.of > 1) inside = Math.round(u * (C.count - 1)) % interleave.of === (interleave.index || 0);
      u = to > from ? (u - from) / (to - from) : 0;
    }
    if (inside) {
      if (C.is2d && (style === 'order' || style === 'bars')) {
        // columns coloured by hue; a bright bar sweeps across and a bright row sweeps down
        hsv(C.cx[p] * 0.8, 1, 0.35, tmp);
        const bx = Math.max(0, 1 - Math.abs(((C.cx[p] - t * 0.25) % 1 + 1) % 1 - 0.5) * 10);
        const by = Math.max(0, 1 - Math.abs(((C.cy[p] - t * 0.18) % 1 + 1) % 1 - 0.5) * 10);
        r = tmp[0] + bx * 0.8 + by * 0.6; g = tmp[1] + bx * 0.8 + by * 0.6; b = tmp[2] + bx * 0.8 + by * 0.6;
      } else if (style === 'plasma') {
        const x = C.is2d ? C.cx[p] : u; const y = C.is2d ? C.cy[p] : 0;
        hsv(0.5 + 0.25 * (Math.sin(x * 9 + t) + Math.sin(y * 7 - t * 0.7)), 1, 0.9, tmp);
        r = tmp[0]; g = tmp[1]; b = tmp[2];
      } else if (style === 'fire') {
        const y = C.is2d ? 1 - C.cy[p] : u;
        const flick = 0.75 + 0.25 * Math.sin(t * 9 + p * 12.9898);
        const heat = Math.max(0, 1 - y * 1.25) * flick;
        r = Math.min(1, heat * 1.6); g = Math.max(0, heat * 1.4 - 0.5); b = Math.max(0, heat - 0.85) * 2;
      } else if (style === 'sparkle') {
        const s = Math.sin(p * 78.233 + Math.floor(t * 7 + p * 0.37) * 12.9898) * 43758.5453;
        const v = s - Math.floor(s) > 0.9 ? 1 : 0;
        r = g = b = v;
      } else {
        hsv(u * 0.85 - t * 0.05, 1, 0.45, tmp);
        const chase = Math.max(0, 1 - Math.abs(((u - t * 0.2) % 1 + 1) % 1 - 0.5) * 14);
        r = tmp[0] + chase; g = tmp[1] + chase; b = tmp[2] + chase;
      }
    }
    const q = p * 3;
    if (add) { out[q] += r * gain; out[q + 1] += g * gain; out[q + 2] += b * gain; } else if (inside) { out[q] = r * gain; out[q + 1] = g * gain; out[q + 2] = b * gain; }
  }
}

/** Guess a stand-in style from a WLED effect name. */
export function styleFor(effectName = '') {
  const s = effectName.toLowerCase();
  if (/fire|lava|candle|volcano/.test(s)) return 'fire';
  if (/sparkle|twinkle|glitter|firework|strobe|dissolve|fairy/.test(s)) return 'sparkle';
  if (/plasma|noise|hiphotic|lake|pacifica|aurora|blob|metaball|swirl|soap|cloud/.test(s)) return 'plasma';
  return 'order';
}
