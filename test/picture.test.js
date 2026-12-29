// "Your picture": reading GIFs from anywhere, shrinking them, and showing them on the tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeGifFrames, shrinkFrame, pictureSize, buildPicture, unpackPicture, picturePeriod, MAX_BYTES } from '../shared/picture.js';
import { encodeGif } from '../shared/gif.js';
import { recordingPlan, renderLoop } from '../server/record.js';
import { Compositor, defaultLayer } from '../shared/compositor.js';
import { prepareGeometry } from '../shared/effects.js';
import { FALLBACK_PALETTES } from '../shared/palette.js';
import { assumedSpiral } from '../shared/recon.js';

// A GIF writer with the features other programs use: local colour tables, transparency, disposal,
// frames smaller than the canvas, interlacing. LZW with a clear code before every pixel (valid, simple).
function writeGif({ W, H, gct, frames }) {
  const out = [];
  const u16 = (v) => out.push(v & 255, (v >> 8) & 255);
  const table = (cols) => { const n = 2 ** Math.ceil(Math.log2(Math.max(2, cols.length))); for (let i = 0; i < n; i++) out.push(...(cols[i] || [0, 0, 0])); return Math.log2(n) - 1; };
  for (const c of 'GIF89a') out.push(c.charCodeAt(0));
  u16(W); u16(H);
  if (gct) { const pos = out.length; out.push(0, 0, 0); out[pos] = 0x80 | table(gct); } else out.push(0, 0, 0);
  for (const f of frames) {
    out.push(0x21, 0xf9, 4, ((f.disposal || 0) << 2) | (f.trans != null ? 1 : 0)); u16(f.delayCs ?? 10); out.push(f.trans ?? 0, 0);
    out.push(0x2c); u16(f.x || 0); u16(f.y || 0); u16(f.w); u16(f.h);
    let rows = Array.from({ length: f.h }, (_, r) => r);
    if (f.interlace) { rows = []; for (const [s, st] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let r = s; r < f.h; r += st) rows.push(r); }
    const pk = out.length; out.push(0);
    if (f.lct) out[pk] = 0x80 | table(f.lct);
    if (f.interlace) out[pk] |= 0x40;
    const minCode = 3; const size = minCode + 1; const clear = 1 << minCode; // up to 8 colours const clear = 1 << minCode;
    const bytes = []; let cur = 0; let nb = 0;
    const emit = (c) => { cur |= c << nb; nb += size; while (nb >= 8) { bytes.push(cur & 255); cur >>>= 8; nb -= 8; } };
    for (const r of rows) for (let x = 0; x < f.w; x++) { emit(clear); emit(f.idx[r * f.w + x]); }
    emit(clear + 1); if (nb) bytes.push(cur & 255);
    out.push(minCode);
    for (let i = 0; i < bytes.length; i += 255) { const n = Math.min(255, bytes.length - i); out.push(n, ...bytes.slice(i, i + n)); }
    out.push(0);
  }
  out.push(0x3b);
  return Uint8Array.from(out);
}
const decodeAll = (bytes) => { const fr = []; const dl = []; const r = decodeGifFrames(bytes, (rgba, W, H, d) => { fr.push(rgba.slice()); dl.push(d); }); return { ...r, frames: fr, delays: dl }; };
const px = (rgba, W, x, y) => Array.from(rgba.slice((y * W + x) * 4, (y * W + x) * 4 + 4));

const RED = [255, 0, 0]; const BLUE = [0, 0, 255]; const GREEN = [0, 255, 0];

test('GIFs from other programs: local colours, transparency, small frames, both kinds of disposal, interlace', () => {
  const g = decodeAll(writeGif({
    W: 4, H: 4, gct: [RED, GREEN],
    frames: [
      { w: 4, h: 4, idx: Array(16).fill(0), delayCs: 7 }, // all red
      { x: 1, y: 1, w: 2, h: 2, lct: [[9, 9, 9], BLUE], trans: 0, idx: [1, 0, 1, 1], disposal: 3, delayCs: 0 }, // blue, one hole; then put back
      { x: 3, y: 3, w: 1, h: 1, idx: [1], disposal: 2 }, // green corner; then cleared
      { x: 0, y: 0, w: 1, h: 1, idx: [1] },
    ],
  }));
  assert.equal(g.count, 4);
  assert.deepEqual(g.delays, [70, 100, 100, 100], '0 = browsers\' 100 ms');
  assert.deepEqual(px(g.frames[1], 4, 1, 1), [...BLUE, 255]);
  assert.deepEqual(px(g.frames[1], 4, 2, 1), [...RED, 255], 'transparent pixel shows what was there');
  assert.deepEqual(px(g.frames[1], 4, 0, 0), [...RED, 255], 'outside the small frame unchanged');
  assert.deepEqual(px(g.frames[2], 4, 1, 1), [...RED, 255], 'disposal 3 restored the frame before');
  assert.deepEqual(px(g.frames[2], 4, 3, 3), [...GREEN, 255]);
  assert.deepEqual(px(g.frames[3], 4, 3, 3), [0, 0, 0, 0], 'disposal 2 cleared the green corner');
  assert.deepEqual(px(g.frames[3], 4, 0, 0), [...GREEN, 255]);
  const colours = [RED, GREEN, BLUE, [255, 255, 0], [0, 255, 255], [255, 0, 255], [255, 255, 255], [90, 90, 90]];
  const il = decodeAll(writeGif({ W: 1, H: 8, gct: colours, frames: [{ w: 1, h: 8, idx: [0, 1, 2, 3, 4, 5, 6, 7], interlace: true }] }));
  for (let r = 0; r < 8; r++) assert.deepEqual(px(il.frames[0], 1, 0, r).slice(0, 3), colours[r], `interlaced row ${r}`);
});

test('real LZW (growing code sizes, table resets) decodes the same as our own reader', () => {
  const w = 60; const h = 50;
  let seed = 3; const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed >>> 24; };
  const frames = [Uint8Array.from({ length: w * h * 3 }, (_, i) => ((i / 3) % 7) * 30), Uint8Array.from({ length: w * h * 3 }, rnd)];
  const g = decodeAll(encodeGif({ width: w, height: h, frames, delayCs: 4 }));
  assert.equal(g.count, 2);
  assert.deepEqual(g.delays, [40, 40]);
  let err = 0;
  for (let f = 0; f < 2; f++) for (let i = 0; i < w * h; i++) for (let c = 0; c < 3; c++) err += Math.abs(g.frames[f][i * 4 + c] - frames[f][i * 3 + c]);
  assert.ok(err / (2 * w * h * 3) < 24, `mean error ${err / (2 * w * h * 3)}`);
});

test('shrinking: averages, transparent counts as dark, long GIFs thinned to the size budget at the same length', () => {
  assert.deepEqual(pictureSize(480, 270), { w: 48, h: 27 });
  assert.deepEqual(pictureSize(20, 10), { w: 20, h: 10 });
  const rgba = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255, 255, 255, 255, 0, 255, 255, 255, 0]); // red, blue / clear, clear
  assert.deepEqual(Array.from(shrinkFrame(rgba, 2, 2, 1, 1)), [64, 0, 64]);
  const w = 48; const h = 48;
  const frames = Array.from({ length: 120 }, (_, k) => new Uint8Array(w * h * 3).fill(k));
  const pic = buildPicture(frames, frames.map(() => 50), w, h);
  assert.ok(pic.delays.length * w * h * 3 <= MAX_BYTES, `${pic.delays.length} frames`);
  assert.ok(Math.abs(picturePeriod(pic) - 6) < 0.05, `still 6 s long: ${picturePeriod(pic)}`);
  const un = unpackPicture(pic);
  assert.equal(un.frames.length, pic.delays.length);
  assert.ok(un.frameAt(0)[0] < 0.01 && un.frameAt(5900)[0] > 0.4, 'plays through in time');
  assert.equal(picturePeriod(buildPicture([frames[0]], [1000], w, h)), 0, 'a still picture has no cycle');
  // leave out the background: a white sticker background goes dark, the red middle stays
  const st = new Uint8Array(4 * 4 * 3).fill(255); for (const q of [5, 6, 9, 10]) { st[q * 3 + 1] = 0; st[q * 3 + 2] = 0; }
  const bg = unpackPicture(buildPicture([st], [1000], 4, 4), { dropBg: true });
  assert.equal(bg.frames[0][0], 0); assert.equal(bg.frames[0][5 * 3], 1);
});

const twoColour = (w, h, left, right) => { const f = new Uint8Array(w * h * 3); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) f.set(x < w / 2 ? left : right, (y * w + x) * 3); return f; };

test('on the tree: the picture\'s left is the viewer\'s left, in every fit; nothing outside it lights', () => {
  const pixels = assumedSpiral(400, 1.8).pixels;
  const G = prepareGeometry(pixels, 1.8);
  const pic = buildPicture([twoColour(16, 16, RED, BLUE)], [1000], 16, 16);
  for (const fit of ['Fill the tree', 'Keep its shape', 'Wrap all round']) {
    const comp = new Compositor(G, FALLBACK_PALETTES, { viewerAngle: 40 });
    const layer = { ...defaultLayer('picture'), id: 'p', params: { ...defaultLayer('picture').params, fit, size: 0.6, y: 0.5, pic } };
    comp.setScene({ id: 's', layers: [layer] });
    const o = new Float32Array(G.n * 3); comp.render(0.05, o);
    const V = comp.V;
    let ok = 0; let wrong = 0; let outside = 0;
    for (let i = 0; i < G.n; i++) {
      const r = o[i * 3]; const b = o[i * 3 + 2];
      if (G.h[i] > 0.82 || G.h[i] < 0.18) { if (r + b > 0.01) outside++; continue; }
      if (Math.abs(V.vx[i]) < 0.25 || r + b < 0.5) continue;
      if (fit === 'Wrap all round' && V.vz[i] < 0) continue;
      if ((V.vx[i] < 0) === (r > b)) ok++; else wrong++;
    }
    assert.equal(outside, 0, `${fit}: lights outside the picture`);
    assert.ok(ok > 20 && wrong <= ok * 0.05, `${fit}: ${ok} right, ${wrong} wrong side`);
  }
});

test('GIF scenes record for WLED: short ones loop perfectly, long ones whole at a lower frame rate', () => {
  const frames = [twoColour(8, 8, RED, BLUE), twoColour(8, 8, BLUE, RED), twoColour(8, 8, GREEN, RED), twoColour(8, 8, RED, GREEN)];
  const short = buildPicture(frames, [250, 250, 250, 250], 8, 8); // 1 s
  const scene = (pic) => ({ id: 'g', name: 'Gif', layers: [{ ...defaultLayer('picture'), id: 'g0', params: { ...defaultLayer('picture').params, pic } }] });
  assert.deepEqual(recordingPlan(scene(short)), { seconds: 15, fps: 20 });
  const r = renderLoop({ pixels: assumedSpiral(200, 1.8).pixels, heightM: 1.8, palettes: FALLBACK_PALETTES, scene: scene(short), seconds: 15, fps: 20 });
  assert.equal(r.exact, true);
  assert.equal(r.frames.length % 20, 0, `${r.frames.length} frames: whole plays of 1 s`);
  const long = buildPicture(frames, [5000, 5000, 5000, 5000], 8, 8); // 20 s
  assert.deepEqual(recordingPlan(scene(long)), { seconds: 20, fps: 15, wholeCycle: true });
});
