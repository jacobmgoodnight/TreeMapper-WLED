// 3D effects on a realistic (tall, narrow) tree, the facing test, and adding new scenes to a saved scenes.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Compositor, defaultLayer, starterScenes, moreScenes, TOUR } from '../shared/compositor.js';
import { prepareGeometry } from '../shared/effects.js';
import { FALLBACK_PALETTES } from '../shared/palette.js';
import { derive } from '../shared/recon.js';
import { makeTree } from '../server/simulator/tree.js';
import * as store from '../server/store.js';
import { loadScenes } from '../server/engine.js';

/** A tree about as wide as the real one: radius ~13 cm in the middle of a 1.8 m tree. */
function narrowTree(n = 373, heightM = 1.8, widthScale = 0.45) {
  const t = makeTree(n, 3);
  const ys = t.pixels.map((p) => p.y); const ymin = Math.min(...ys); const span = Math.max(...ys) - ymin;
  const px = t.pixels.map((p, i) => ({ i, x: (p.x * heightM * widthScale) / span, y: ((p.y - ymin) / span) * heightM, z: (p.z * heightM * widthScale) / span, status: 'tri', conf: 1 }));
  return derive(px, heightM);
}

function run(G, effect, params = {}, secs = 10) {
  const comp = new Compositor(G, FALLBACK_PALETTES, { viewerAngle: 0 });
  comp.setScene({ id: 's', layers: [{ ...defaultLayer(effect), id: 'a', params: { ...defaultLayer(effect).params, ...params } }] });
  const out = new Float32Array(G.n * 3);
  let bright = 0; let frames = 0; let dark = 0;
  for (let t = 0; t < secs; t += 1 / 30) {
    comp.render(1 / 30, out);
    frames++;
    let b = 0;
    for (let i = 0; i < G.n; i++) if (Math.max(out[i * 3], out[i * 3 + 1], out[i * 3 + 2]) > 0.5) b++;
    bright += b;
    if (b < 3) dark++;
  }
  return { brightShare: bright / frames / G.n, darkFrames: dark / frames, out };
}

test('Rotating Cones light a real share of a tall, narrow tree (they used to find almost nothing)', () => {
  const G = prepareGeometry(narrowTree(), 1.8);
  const r = run(G, 'cones');
  assert.ok(r.brightShare > 0.1, `cones lit only ${(r.brightShare * 100).toFixed(1)}% of the tree`);
  assert.equal(r.darkFrames, 0);
});

test('Fireworks: rockets and bursts keep the tree busy, and stay in 0..1', () => {
  const G = prepareGeometry(narrowTree(), 1.8);
  const r = run(G, 'fireworks', {}, 20);
  assert.ok(r.darkFrames < 0.35, `${(r.darkFrames * 100).toFixed(0)}% of frames nearly dark`);
  assert.ok(r.brightShare > 0.03 && r.brightShare < 0.4, `bright share ${r.brightShare}`);
  for (const v of r.out) assert.ok(Number.isFinite(v) && v >= 0 && v <= 1);
});

test('Facing test lights the half that faced the view-1 camera (+z) and nothing behind', () => {
  const G = prepareGeometry(narrowTree(), 1.8);
  const { out } = run(G, 'facing', {}, 0.1);
  let front = 0; let back = 0;
  for (let i = 0; i < G.n; i++) {
    const zr = G.z[i] / G.maxR; const v = out[i * 3];
    if (zr > 0.15) { assert.ok(v > 0.99, `pixel ${i} in front is ${v}`); front++; }
    if (zr < -0.15) { assert.equal(v, 0, `pixel ${i} behind is lit`); back++; }
  }
  assert.ok(front > 50 && back > 50);
});

test('"Show the front" lights the half facing the chosen front and turns with it', () => {
  const G = prepareGeometry(narrowTree(), 1.8);
  for (const front of [0, 90, 180, 315]) {
    const comp = new Compositor(G, FALLBACK_PALETTES, { viewerAngle: front });
    comp.setScene({ id: 's', layers: [{ ...defaultLayer('facing'), id: 'a', params: { from: 'front' } }] });
    const out = new Float32Array(G.n * 3);
    comp.render(1 / 30, out);
    const s = Math.sin((front * Math.PI) / 180); const c = Math.cos((front * Math.PI) / 180);
    for (let i = 0; i < G.n; i++) {
      const toward = (G.x[i] * s + G.z[i] * c) / G.maxR; // how far the pixel sits toward someone standing at the front
      if (toward > 0.15) assert.ok(out[i * 3] > 0.99, `front ${front}: pixel ${i} facing the front is dark`);
      if (toward < -0.15) assert.equal(out[i * 3], 0, `front ${front}: pixel ${i} at the back is lit`);
    }
  }
});

test('the front of the tree is one setting: effects and WLED maps always share it', () => {
  store.setDataDir(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-front-')));
  let cfg = store.patchConfig({ engine: { viewerAngle: 200 } });
  assert.equal(cfg.engine.viewerAngle, 200);
  assert.equal(cfg.layouts.viewerAngle, 200);
  cfg = store.patchConfig({ layouts: { viewerAngle: -15 } });
  assert.equal(cfg.engine.viewerAngle, 345);
  assert.equal(cfg.layouts.viewerAngle, 345);
  cfg = store.patchConfig({ engine: { brightness: 0.5 } });
  assert.equal(cfg.layouts.viewerAngle, 345, 'other settings leave the front alone');
});

test('new scenes reach a saved scenes.json once; a deleted one stays deleted; the tour fills an empty playlist once', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-scenes-'));
  store.setDataDir(tmp); // each test file runs in its own process, so the real data/ is never touched
  {
    const old = starterScenes().filter((s) => !moreScenes().some((m) => m.id === s.id));
    store.writeJson('scenes.json', { scenes: old, playlist: { items: [], crossfade: 2, shuffle: false } });
    let d = loadScenes();
    for (const s of moreScenes()) assert.ok(d.scenes.some((x) => x.id === s.id), `${s.id} was not added`);
    assert.deepEqual(d.playlist.items.map((i) => i.sceneId), TOUR);
    assert.equal(loadScenes().scenes.length, d.scenes.length, 'loading again adds nothing');
    d.scenes = d.scenes.filter((s) => s.id !== 'fireworks');
    d.playlist.items = [];
    store.writeJson('scenes.json', d);
    d = loadScenes();
    assert.ok(!d.scenes.some((s) => s.id === 'fireworks'), 'a scene the user deleted came back');
    assert.equal(d.playlist.items.length, 0, 'an emptied playlist was refilled');
    // a user playlist is never replaced
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-scenes-'));
    store.setDataDir(tmp2);
    store.writeJson('scenes.json', { scenes: old, playlist: { items: [{ sceneId: 'barber', seconds: 30 }] } });
    assert.deepEqual(loadScenes().playlist.items, [{ sceneId: 'barber', seconds: 30 }]);
  }
});
