// Recording scenes as looping GIFs for WLED 16's Image effect, and the preset that plays them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeGif, decodeGif } from '../shared/gif.js';
import { gifShape, ledForPixel, renderLoop, recordScene, gifName } from '../server/record.js';
import { planRecordingPreset } from '../server/recordings.js';
import { defaultLayer, starterScenes } from '../shared/compositor.js';
import { FALLBACK_PALETTES } from '../shared/palette.js';
import { assumedSpiral } from '../shared/recon.js';

test('image shape fits WLED (max 320 a side) and every LED gets exactly the pixel meant for it', () => {
  assert.deepEqual(gifShape(373), { w: 20, h: 19 });
  for (const n of [50, 373, 500, 1200, 4000]) {
    const { w, h } = gifShape(n);
    assert.ok(w <= 320 && h <= 320 && w * h >= n, `${n}: ${w}x${h}`);
    const seen = new Set();
    for (let k = 0; k < w * h; k++) seen.add(ledForPixel(k, n, w * h));
    assert.equal(seen.size, n, `${n} LEDs all covered`);
  }
});

test('GIF round trip: exact with few colours, close with many, LZW past 4096 codes', () => {
  const w = 20; const h = 19;
  const few = Array.from({ length: 30 }, (_, f) => Uint8Array.from({ length: w * h * 3 }, (_, i) => ((i + f * 7) % 9) * 28));
  const g1 = decodeGif(encodeGif({ width: w, height: h, frames: few, delayCs: 5 }));
  assert.equal(g1.frames.length, 30);
  assert.equal(g1.delays[0], 5);
  for (let f = 0; f < 30; f++) for (let i = 0; i < few[f].length; i++) assert.ok(Math.abs(g1.frames[f][i] - few[f][i]) <= 8, `frame ${f} byte ${i}`);
  let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed >>> 24; };
  const many = Array.from({ length: 12 }, () => Uint8Array.from({ length: w * h * 3 }, rnd));
  const g2 = decodeGif(encodeGif({ width: w, height: h, frames: many }));
  let err = 0; let cnt = 0;
  for (let f = 0; f < 12; f++) for (let i = 0; i < many[f].length; i++) { err += Math.abs(g2.frames[f][i] - many[f][i]); cnt++; }
  assert.ok(err / cnt < 24, `mean error ${err / cnt}`);
  const big = [Uint8Array.from({ length: 300 * 300 * 3 }, (_, i) => (i * 37) % 251)];
  const g3 = decodeGif(encodeGif({ width: 300, height: 300, frames: big }));
  assert.equal(g3.frames[0].length, big[0].length);
});

test('a recorded loop has no jump where it wraps round', () => {
  const px = assumedSpiral(200, 1.8).pixels;
  const scene = { id: 's', layers: [{ ...defaultLayer('sweep'), id: 'a', params: { ...defaultLayer('sweep').params, axis: 'y', thickness: 0.3 } }] };
  const { frames } = renderLoop({ pixels: px, heightM: 1.8, palettes: FALLBACK_PALETTES, scene, seconds: 6, fps: 20 });
  const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
  const steps = []; for (let k = 1; k < frames.length; k++) steps.push(diff(frames[k - 1], frames[k]));
  steps.sort((a, b) => a - b);
  const typical = steps[Math.floor(steps.length * 0.9)];
  assert.ok(diff(frames[frames.length - 1], frames[0]) <= typical * 1.5 + 1e-6, 'the wrap is no bigger than an ordinary step');
  const r = recordScene({ pixels: px, heightM: 1.8, palettes: FALLBACK_PALETTES, scene: starterScenes().find((s) => s.id === 'barber'), seconds: 5, fps: 20, perfect: false });
  assert.equal(r.frames, 100);
  assert.equal(r.loop, 'blended');
  assert.ok(r.gif.length < 120000, `${r.gif.length} bytes for 5 s`);
  assert.equal(gifName('Red & green helix!'), 'tm-red-green-helix.gif');
});

test('a scene that repeats gets a perfect loop (no blending, often shorter); random ones fall back to blending', () => {
  const px = assumedSpiral(200, 1.8).pixels;
  const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };
  // a rainbow turning once every 1/(0.12*speed) seconds: 8.33 s at speed 1 is not a whole number of
  // frames, so the recorder nudges the speed a little and finds an exact loop.
  const rainbow = { id: 'r', layers: [{ ...defaultLayer('rainbow'), id: 'a', params: { order: 'angle', density: 1 } }] };
  const a = renderLoop({ pixels: px, heightM: 1.8, palettes: FALLBACK_PALETTES, scene: rainbow, seconds: 15, fps: 20 });
  assert.equal(a.exact, true);
  assert.ok(a.frames.length <= 300 && Math.abs(a.speed - 1) <= 0.08, `${a.frames.length} frames at speed ${a.speed}`);
  const steps = []; for (let k = 1; k < a.frames.length; k++) steps.push(diff(a.frames[k - 1], a.frames[k]));
  const mean = steps.reduce((s, v) => s + v, 0) / steps.length;
  assert.ok(Math.abs(diff(a.frames[a.frames.length - 1], a.frames[0]) - mean) < mean * 0.3, 'the wrap is an ordinary step');
  const snow = { id: 's', layers: [{ ...defaultLayer('snow'), id: 'a' }] };
  const b = renderLoop({ pixels: px, heightM: 1.8, palettes: FALLBACK_PALETTES, scene: snow, seconds: 10, fps: 20 });
  assert.equal(b.exact, false);
  assert.equal(b.speed, 1, 'not slowed down when it cannot be exact');
  assert.ok(b.frames.length >= 160 && b.frames.length <= 200);
});

test('the preset that plays a recording: new, then updated in place; playlist entry added once; nothing else touched', () => {
  const text = '{"0":{},"1":{"n":"Warm","seg":[{"fx":0}]},"3":{"n":"Xmas","playlist":{"ps":[1],"dur":[300],"transition":[20],"repeat":0}}}';
  const info = { leds: { count: 373 } };
  const a = planRecordingPreset(text, { name: 'Gold ribbon', file: 'tm-gold-ribbon.gif', imageFx: 53, info, playlistId: 3, seconds: 30 });
  const A = JSON.parse(a.out);
  assert.equal(a.id, 60); assert.equal(a.status, 'new');
  assert.equal(A[60].n, 'TM ▶ Gold ribbon');
  assert.equal(A[60].ledmap, 0);
  assert.equal(A[60].seg[0].fx, 53);
  assert.equal(A[60].seg[0].n, 'tm-gold-ribbon.gif', 'WLED plays the file named by the segment');
  assert.equal(A[60].seg[0].sx, 128, 'speed 128 = as recorded');
  assert.deepEqual(A[3].playlist.ps, [1, 60]);
  assert.deepEqual(A[1], { n: 'Warm', seg: [{ fx: 0 }] });
  const b = planRecordingPreset(a.out, { name: 'Gold ribbon', file: 'tm-gold-ribbon.gif', imageFx: 53, info, playlistId: 3 });
  assert.equal(b.status, 'updated'); assert.equal(b.id, 60);
  assert.deepEqual(JSON.parse(b.out)[3].playlist.ps, [1, 60]);
});

test('removing a recording takes out its preset and its playlist entries, keeping everything else', async () => {
  const { planRemoval } = await import('../server/recordings.js');
  const seg = (n) => [{ id: 0, fx: 53, n }];
  const text = '{"0":{},"1":{"n":"Warm","seg":[{"fx":0}]},"3":{"n":"Xmas","playlist":{"ps":[1,60,61],"dur":[300,350,350],"transition":[20,20,20],"repeat":0,"r":1}},'
    + `"60":${JSON.stringify({ n: 'TM ▶ Gold ribbon', ledmap: 0, seg: seg('tm-gold-ribbon.gif') })},"61":${JSON.stringify({ n: 'TM ▶ Barber pole', ledmap: 0, seg: seg('tm-barber-pole.gif') })},`
    + `"62":${JSON.stringify({ n: 'Mine, same file', seg: seg('tm-gold-ribbon.gif') })}}`;
  const p = planRemoval(text, 'tm-gold-ribbon.gif');
  const A = JSON.parse(p.out);
  assert.deepEqual(p.removed, [60]);
  assert.equal(A[60], undefined);
  assert.deepEqual(A[3].playlist, { ps: [1, 61], dur: [300, 350], transition: [20, 20], repeat: 0, r: 1 });
  assert.deepEqual(A[62], { n: 'Mine, same file', seg: seg('tm-gold-ribbon.gif') }, 'a preset not named "TM ▶" is never removed');
  assert.deepEqual(A[1], { n: 'Warm', seg: [{ fx: 0 }] });
  const only = '{"0":{},"5":{"n":"Solo","playlist":{"ps":[60],"dur":[100],"transition":[7]}},' + `"60":${JSON.stringify({ n: 'TM ▶ Gold ribbon', seg: seg('tm-gold-ribbon.gif') })}}`;
  assert.throws(() => planRemoval(only, 'tm-gold-ribbon.gif'), /nothing in it/);
});
