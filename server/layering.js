// Mode B: several WLED segments inside the ACTIVE layout, each with its own effect.
// What is offered depends on the Phase 0 results: opacity/blend modes only when they were seen to work,
// otherwise side-by-side ranges and interleaved (alternating-pixel) segments.
import * as store from './store.js';
import { loadFor } from './capabilities.js';

/** WLED 16 blend mode ids (read from the controller's own UI). */
export const WLED_BLEND_MODES = [
  [0, 'Top / Default'], [2, 'Add'], [10, 'Screen'], [8, 'Lighten'], [6, 'Multiply'], [9, 'Darken'], [5, 'Average'],
  [3, 'Subtract'], [4, 'Difference'], [11, 'Overlay'], [12, 'Hard Light'], [13, 'Soft Light'], [14, 'Dodge'], [15, 'Burn'], [16, 'Stencil'],
];

export function layeringSupport(ctx) {
  const caps = loadFor(ctx);
  const b = caps?.strategies?.B_segmentLayering || { level: 'unknown' };
  return {
    level: b.level, // blend | interleave | cover | none | unknown
    opacity: !!b.opacity,
    blendModes: b.level === 'blend' && caps?.segments?.hasBlendModeKey ? WLED_BLEND_MODES.map(([id, name]) => ({ id, name })) : [],
    interleave: b.interleave !== false,
    source: caps?.source || null,
    tested: !!caps?.segments?.tested,
  };
}

function findByName(list, wanted, fallback) {
  if (typeof wanted === 'number') return wanted;
  const names = Array.isArray(wanted) ? wanted : [wanted];
  for (const n of names) {
    const i = list.findIndex((x) => String(x).toLowerCase() === String(n).toLowerCase());
    if (i >= 0) return i;
  }
  return fallback;
}

/**
 * spec: { layout:'L0'.., bri, layers:[{ effect, palette, sx, ix, colors, opacity(0..255), blend(bm id),
 *         range:{from,to} as fractions 0..1 of the layout, rows:{from,to} (2D), interleave:{of, index} }] }
 * Returns { state, warnings } - state is the JSON to POST to /json/state.
 */
export async function buildLayerState(ctx, spec) {
  const { wled } = ctx;
  const info = await wled.info();
  const effects = await wled.effects();
  const palettes = await wled.paletteNames();
  const support = layeringSupport(ctx);
  const layouts = store.readJson('layouts.json', null)?.layouts || [];
  const layout = layouts.find((l) => l.id === spec.layout) || { id: 'L0', name: 'Native', kind: '1d', slot: null };
  const warnings = [];
  const m = info.leds.matrix;
  const is2d = layout.kind === '2d';
  if (is2d && !m) throw new Error(`"${layout.name}" needs a 2D matrix configured in WLED.`);
  const count = store.loadConfig().pixelCount;
  const width = is2d ? layout.w : m ? m.w : info.leds.count;
  const height = is2d ? layout.h : m ? Math.min(m.h, Math.ceil(count / m.w)) : 1;
  const hasBm = support.blendModes.length > 0;
  const layers = (spec.layers || []).slice(0, Math.max(1, (info.leds.maxseg || 16) - 1));
  let warnedOverlap = false;
  const seg = layers.map((L, k) => {
    const s = {
      id: k, on: L.on !== false, frz: false, sel: k === 0, rev: !!L.rev, mi: false, of: 0, grp: 1, spc: 0,
      fx: findByName(effects, L.effect ?? 'Solid', 0), sx: L.sx ?? 128, ix: L.ix ?? 128, pal: findByName(palettes, L.palette ?? 'Default', 0),
      col: L.colors || [[255, 160, 0], [0, 0, 0], [0, 0, 0]], bri: 255,
    };
    const from = Math.max(0, Math.min(1, L.range?.from ?? 0));
    const to = Math.max(from, Math.min(1, L.range?.to ?? 1));
    if (is2d || m) {
      s.start = Math.round(from * width); s.stop = Math.max(s.start + 1, Math.round(to * width));
      const rf = L.rows?.from ?? 0; const rt = L.rows?.to ?? 1;
      s.startY = Math.round(rf * height); s.stopY = Math.max(s.startY + 1, Math.round(rt * height));
      s.m12 = L.m12 ?? 0;
    } else {
      s.start = Math.round(from * width); s.stop = Math.max(s.start + 1, Math.round(to * width));
      if (L.interleave && L.interleave.of > 1) { // every "of"-th pixel, offset by index: a pixel-level mix that works on any firmware
        s.grp = 1; s.spc = L.interleave.of - 1; s.start += L.interleave.index || 0;
      }
      if (L.abs) { s.start = L.abs.start; s.stop = L.abs.stop; }
    }
    if (k > 0) {
      const wantsOpacity = (L.opacity ?? 255) < 255;
      if (support.opacity || !wantsOpacity) s.bri = L.opacity ?? 255;
      else { s.bri = L.opacity; if (!warnedOverlap) { warnings.push('On this firmware segment opacity only dims the segment; it does not blend with the layer underneath.'); warnedOverlap = true; } }
      if (hasBm) s.bm = L.blend ?? 0;
      else if (L.blend) warnings.push(`Layer ${k + 1}: blend modes are not available on this firmware; the layer simply covers what is underneath.`);
    } else {
      s.bri = L.opacity ?? 255;
      if (hasBm) s.bm = 0;
    }
    return s;
  });
  const maxSeg = info.leds.maxseg || 16;
  for (let id = seg.length; id < Math.min(maxSeg, seg.length + 8); id++) seg.push({ id, stop: 0 });
  const state = { on: true, transition: 7, mainseg: 0, ledmap: layout.slot ?? 0, seg };
  if (spec.bri) state.bri = spec.bri;
  if (support.level === 'unknown') warnings.push('Segment layering has not been tested on this controller yet (Setup > Run capability test).');
  return { state, warnings, layout: { id: layout.id, name: layout.name } };
}

/** Ready-made combinations. Effects are looked up by name on the controller; the first one found wins. */
export const LAYER_COMBOS = [
  {
    id: 'cyl-plasma-sparkle', name: 'Cylinder plasma + sparkle on top', needs: 'blend', layout: 'L5',
    layers: [
      { effect: ['Hiphotic', 'Plasmoid', 'Plasma'], palette: 'Party', sx: 40, ix: 128 },
      { effect: ['Sparkle', 'Glitter'], palette: '* Color 1', colors: [[255, 255, 255], [0, 0, 0], [0, 0, 0]], sx: 220, ix: 200, blend: 2, opacity: 255 },
    ],
  },
  {
    id: 'wrap-rainbow-twinkle', name: 'Native rainbow + twinkle (add)', needs: 'blend', layout: 'L0',
    layers: [
      { effect: 'Rainbow', palette: 'Default', sx: 100, ix: 128, opacity: 180 },
      { effect: ['Twinklefox', 'Twinkle'], palette: 'Icefire', sx: 160, ix: 160, blend: 2, opacity: 255 },
    ],
  },
  {
    id: 'spiral-glow-chase', name: 'Spiral chase over a soft glow (screen)', needs: 'blend', layout: 'L3',
    layers: [
      { effect: ['Breathe', 'Solid'], palette: '* Color 1', colors: [[60, 10, 0], [0, 0, 0], [0, 0, 0]], sx: 60 },
      { effect: ['Chase', 'Scan'], palette: 'Rainbow', colors: [[255, 255, 255], [0, 0, 0], [0, 0, 0]], sx: 140, ix: 80, blend: 10 },
    ],
  },
  {
    id: 'interleave-two', name: 'Two effects on alternating pixels', needs: 'interleave', layout: 'L0',
    layers: [
      { effect: 'Rainbow', palette: 'Default', sx: 100, interleave: { of: 2, index: 0 } },
      { effect: ['Fire 2012', 'Fire Flicker'], palette: 'Fire', sx: 80, ix: 160, interleave: { of: 2, index: 1 } },
    ],
  },
  {
    id: 'mix-native-height', name: 'Mix layout: string-order rainbow + bottom-to-top fire', needs: 'any', layout: 'L6', mix: true,
    layers: [
      { effect: 'Rainbow', palette: 'Default', sx: 110, range: { from: 0, to: 0.5 } },
      { effect: ['Fire 2012'], palette: 'Fire', sx: 70, ix: 160, range: { from: 0.5, to: 1 } },
    ],
  },
  {
    id: 'height-split', name: 'Height layout: fire below, snow sparkle above', needs: 'any', layout: 'L1',
    layers: [
      { effect: ['Fire 2012'], palette: 'Fire', sx: 70, ix: 160, range: { from: 0, to: 0.55 } },
      { effect: ['Sparkle', 'Twinkle'], palette: '* Color 1', colors: [[255, 255, 255], [0, 0, 30], [0, 0, 0]], sx: 200, ix: 200, range: { from: 0.55, to: 1 } },
    ],
  },
];
