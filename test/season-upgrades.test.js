import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../server/store.js';
import { createApp, createContext } from '../server/app.js';
import { Compositor, defaultLayer } from '../shared/compositor.js';
import { prepareGeometry } from '../shared/effects.js';
import { assumedSpiral } from '../shared/recon.js';
import { FALLBACK_PALETTES } from '../shared/palette.js';
import { projectPainting } from '../shared/interactive.js';
import { recommendScanView } from '../shared/viewguide.js';

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treemapper-upgrades-'));
  store.setDataDir(dir);
  store.setDocsDir(null);
  store.patchConfig({ pixelCount: 80, views: 4, scan: { refineAngles: false } });
  const ctx = await createContext({ forceSim: true });
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await ctx.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return async (method, url, body, status = 200) => {
    const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + url, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await r.json();
    assert.equal(r.status, status, result.error || url);
    return result;
  };
}

test('height conflicts with strong signals are retried, previewed and merged selectively', async (t) => {
  const api = await setup(t);
  for (let k = 0; k < 4; k++) {
    const points = Array.from({ length: 80 }, (_, i) => ({
      i, x: 160 + Math.sin(i * 0.31 + k * Math.PI / 2) * (80 - i * 0.6), y: 440 - i * 5, conf: 1,
    }));
    if (!(k % 2)) for (const i of [13, 19]) { points[i].y -= 135; points[i].conf = 0.65; }
    await api('PUT', 'scans/' + k, { angleDeg: k * 90, finishedAt: new Date().toISOString(), w: 320, h: 480, points });
  }
  const original = await api('POST', 'reconstruct', {});
  assert.equal(original.meta.counts.tri, 78);
  const { suggestion } = await api('GET', 'scan/recommendation');
  assert.deepEqual(suggestion.conflicts, [13, 19]);
  await api('POST', 'layouts/generate', { frontView: 0 });
  const { scans } = await api('GET', 'scans');
  const { points, savedAt } = scans[0];
  await api('PUT', 'scans/0', { ...scans[0], expectedSavedAt: 'stale' }, 409);
  await api('PUT', 'scans/0', { ...scans[0], expectedSavedAt: savedAt, expectedSetup: 'changed' }, 409);
  const repair = { view: 0, savedAt, points: [points[13]] };
  await api('POST', 'reconstruct', { repair, preview: true }, 409);
  repair.points = [{ ...points[13], y: 375 }, points[19], { ...points[8], y: 5 }];
  const preview = await api('POST', 'reconstruct', { repair, preview: true });
  assert.equal(preview.after.counts.tri, 79);
  assert.equal(preview.recovered, 1);
  assert.deepEqual((await api('GET', 'scans')).scans, scans);
  assert.deepEqual(store.readJson('pixels.json'), original);
  await api('POST', 'reconstruct', { repair, revision: 'outdated' }, 409);
  await api('POST', 'reconstruct', { repair, revision: preview.revision });
  assert.equal((await api('GET', 'layouts')).frontView, 0);
  const after = (await api('GET', 'scans')).scans[0].points;
  assert.deepEqual(after.map((p) => p.i), points.map((p) => p.i));
  for (const p of after) assert.deepEqual(p, p.i === 13 ? repair.points[0] : points[p.i]);
  assert.deepEqual((await api('GET', 'scan/recommendation')).suggestion.indices, [19]);
});

test('conflict masks follow contributing views and ignore opposite angles', () => {
  const scan = (angleDeg) => ({ angleDeg, finishedAt: 1, points: Array.from({ length: 24 }, (_, i) => ({ i, conf: 1 })) });
  const px = [{ i: 5, status: 'single', views: 1, glowViews: 2 }];
  assert.equal(recommendScanView(px, [scan(0), null, scan(90)], 0.35).view, 2);
  assert.equal(recommendScanView(px, [scan(0), null, scan(180)], 0.35), null);
});

test('paint survives rewiring, a new front and LED count changes, including eraser and animation', () => {
  const tree = assumedSpiral(320, 1.8).pixels;
  const G = prepareGeometry(tree, 1.8);
  const stroke = { points: [{ x: 0.25, y: 0.6 }], color: [255, 0, 0], angle: 0, size: 0.15, brush: 1 };
  const strokes = [stroke, { ...stroke, size: 0.05, erase: true }, { ...stroke, angle: 180, color: [0, 255, 0], brush: 2 }];
  const a = projectPainting(G, strokes);
  const b = projectPainting(prepareGeometry([...tree].reverse(), 1.8), strokes);
  assert.ok(a.brushes.includes(1) && a.brushes.includes(2));
  const beforeErase = projectPainting(G, [stroke]).paint;
  assert.ok(beforeErase.some((v, i) => v > a.paint[i]), 'the eraser removes colour');
  for (let i = 0; i < G.n; i++) {
    assert.equal(a.brushes[i], b.brushes[G.n - i - 1]);
    assert.deepEqual(a.paint.slice(i * 3, i * 3 + 3), b.paint.slice((G.n - i - 1) * 3, (G.n - i) * 3));
  }
  const layer = defaultLayer('paint');
  layer.params = { strokes, live: false };
  for (const n of [320, 210]) {
    const geom = prepareGeometry(assumedSpiral(n, 2.1).pixels, 2.1);
    const c = new Compositor(geom, FALLBACK_PALETTES);
    c.setScene({ layers: [layer] });
    const frame = new Float32Array(n * 3);
    c.render(0, frame);
    const old = frame.slice();
    c.setViewer(180);
    c.render(0, frame);
    assert.notDeepEqual(frame, old);
    assert.ok(frame.some((v) => v > 0));
    c.render(0.2, frame);
    assert.ok(frame.every(Number.isFinite));
  }
});

test('named playlists keep their order, timing and settings independently of active favourites', async (t) => {
  const api = await setup(t);
  const playlist = { items: [{ sceneId: 'icicles', seconds: 30 }, { sceneId: 'ribbon', seconds: 8 }], crossfade: 4, shuffle: true };
  await api('PUT', 'scenes', { playlist, saveAs: 'Evening' });
  await api('PUT', 'scenes', { playlist: { items: [] } });
  assert.deepEqual((await api('GET', 'scenes')).savedPlaylists, [{ ...playlist, name: 'Evening' }]);
  const cleaned = await api('DELETE', 'scenes/icicles');
  assert.deepEqual(cleaned.savedPlaylists[0].items, playlist.items.slice(1));
  assert.deepEqual((await api('PUT', 'scenes', { removeList: 'Evening' })).savedPlaylists, []);
});
