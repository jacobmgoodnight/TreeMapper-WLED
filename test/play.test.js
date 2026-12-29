// Magic wand, painting, scene-wide speed/size, and what decides whether a favourite needs re-recording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Compositor, defaultLayer, applySize } from '../shared/compositor.js';
import { prepareGeometry, viewerFrame } from '../shared/effects.js';
import { paintStroke, encodePaint, decodePaint, encodeBrushes, decodeBrushes, renderPaint, aimToPoint } from '../shared/interactive.js';
import { FALLBACK_PALETTES } from '../shared/palette.js';
import { assumedSpiral } from '../shared/recon.js';
import { sceneHash } from '../server/recordings.js';

const G = prepareGeometry(assumedSpiral(300, 1.8).pixels, 1.8);

test('saved paint brushes animate independently and keep unpainted LEDs dark', () => {
  const paint = Float32Array.from([1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0]);
  const styles = Uint8Array.from([0, 1, 2, 3, 3]);
  const loaded = decodeBrushes(encodeBrushes(styles), 5);
  const first = new Float32Array(paint.length);
  const second = new Float32Array(paint.length);
  renderPaint(paint, loaded, 0, first);
  renderPaint(paint, loaded, 1.5, second);
  assert.deepEqual(first.slice(0, 3), second.slice(0, 3));
  assert.notEqual(first[3], second[3]);
  assert.notEqual(first[6], second[6]);
  assert.notDeepEqual(first.slice(9, 12), second.slice(9, 12));
  assert.deepEqual(second.slice(12), new Float32Array(3));
  renderPaint(paint, loaded, 3, second);
  assert.deepEqual(first, second);

  const layer = defaultLayer('paint');
  layer.params = { ...layer.params, data: encodePaint(paint), brushes: encodeBrushes(styles) };
  const comp = new Compositor(G, FALLBACK_PALETTES);
  comp.setScene({ layers: [layer] });
  const a = new Float32Array(G.n * 3);
  const b = new Float32Array(G.n * 3);
  comp.render(0, a);
  comp.render(1.5, b);
  assert.ok(a[3] > b[3], 'the saved scene retains the Pulse brush');
});

test('painting colours the bulbs under the brush on the side facing you, and survives saving', () => {
  const paint = new Float32Array(G.n * 3);
  const n = paintStroke(G, paint, { points: [{ x: 0, y: 0.5 }], color: [255, 0, 0], size: 0.15, angle: 0 });
  assert.ok(n > 3, `${n} bulbs painted`);
  const V = viewerFrame(G, 0);
  for (let i = 0; i < G.n; i++) {
    if (paint[i * 3] > 0) {
      assert.ok(V.vz[i] >= -0.2, 'nothing on the far side');
      assert.ok(Math.hypot(V.vx[i] * G.maxR, G.h[i] - 0.5) < 0.15);
      assert.equal(paint[i * 3 + 1], 0);
    }
  }
  const back = decodePaint(encodePaint(paint), G.n);
  for (let i = 0; i < paint.length; i++) assert.ok(Math.abs(back[i] - paint[i]) <= 1 / 255 + 1e-6);
  for (let k = 0; k < 2; k++) paintStroke(G, paint, { points: [{ x: 0, y: 0.5 }], size: 0.3, erase: true }); // a soft brush: two passes
  assert.ok(paint.every((v) => v < 0.01), 'the eraser clears it');
  // turning the tree a half turn paints the other side
  const other = new Float32Array(G.n * 3);
  paintStroke(G, other, { points: [{ x: 0, y: 0.5 }], color: [0, 255, 0], size: 0.15, angle: 180 });
  for (let i = 0; i < G.n; i++) if (other[i * 3 + 1] > 0) assert.ok(V.vz[i] <= 0.2, 'painted from behind');
});

test('the wand lights where it points, leaves a trail, and bursts into sparks', () => {
  const input = { wand: { x: 0, y: 0.5, on: true, burst: 0, color: [255, 255, 255] } };
  const comp = new Compositor(G, FALLBACK_PALETTES, { viewerAngle: 0, input });
  comp.setScene({ id: 'w', layers: [{ ...defaultLayer('wand'), id: 'w' }] });
  const out = new Float32Array(G.n * 3);
  comp.render(1 / 30, out);
  const V = viewerFrame(G, 0);
  let near = 0; let far = 0;
  for (let i = 0; i < G.n; i++) {
    const d = Math.hypot(V.vx[i] * G.maxR, G.h[i] - 0.5);
    if (d < 0.08 && V.vz[i] > 0) near = Math.max(near, out[i * 3]);
    if (d > 0.3) far = Math.max(far, out[i * 3]);
  }
  assert.ok(near > 0.25 && far === 0, `near ${near}, far ${far}`);
  const first = Float32Array.from(out);
  input.wand = { x: 0, y: 0.9, on: true, burst: 0, color: [255, 255, 255] };
  comp.render(1 / 30, out);
  let ratio = 0; for (let i = 0; i < G.n; i++) if (first[i * 3] > 0.2 && Math.abs(G.h[i] - 0.9) > 0.2) ratio = Math.max(ratio, out[i * 3] / first[i * 3]);
  assert.ok(ratio > 0.5, `the old spot is still glowing (${ratio.toFixed(2)} of its brightness)`);
  input.wand = { x: 0, y: 0.5, on: true, burst: 12345, color: null };
  comp.render(1 / 30, out);
  let lit = 0; for (let i = 0; i < G.n; i++) if (Math.max(out[i * 3], out[i * 3 + 1], out[i * 3 + 2]) > 0.3) lit++;
  assert.ok(lit > 15, `${lit} bulbs lit after a burst`);
  const a = aimToPoint(0, 0); assert.deepEqual(a, { x: -0, y: 0.5 });
  assert.ok(aimToPoint(-11, 0).x > 0.4, 'turning the phone right moves the spot right');
  assert.ok(aimToPoint(0, 15).y > 0.9, 'tilting up moves it up');
});

test('scene-wide speed and size act on every layer, within each setting\'s range', () => {
  const p = applySize('sweep', { axis: 'y', thickness: 0.2, bounce: false }, 2);
  assert.equal(p.thickness, 0.4);
  assert.equal(applySize('sweep', { thickness: 0.4 }, 2).thickness, 0.5, 'clamped to the slider maximum');
  assert.equal(applySize('rainbow', { order: 'angle', density: 2 }, 2).density, 1, 'bigger = fewer repeats');
  const run = (speed) => {
    const comp = new Compositor(G, FALLBACK_PALETTES, {});
    comp.setScene({ id: 's', speed, layers: [{ ...defaultLayer('rainbow'), id: 'r' }] });
    const out = new Float32Array(G.n * 3); comp.render(0.2, out);
    return comp.layers[0].t;
  };
  assert.ok(Math.abs(run(2) - 2 * run(1)) < 1e-9);
});

test('a favourite is re-recorded only when the scene, the front or the map changed', () => {
  const s = { id: 'a', name: 'A', layers: [{ effect: 'rainbow', params: { density: 1 } }] };
  const meta = { createdAt: 'x' };
  const h1 = sceneHash(s, 0, meta, 373);
  assert.equal(sceneHash(structuredClone(s), 0, meta, 373), h1);
  assert.notEqual(sceneHash({ ...s, speed: 1.5 }, 0, meta, 373), h1);
  assert.notEqual(sceneHash(s, 90, meta, 373), h1);
  assert.notEqual(sceneHash(s, 0, { createdAt: 'y' }, 373), h1);
});
