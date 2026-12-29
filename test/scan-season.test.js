import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../server/store.js';
import { createApp, createContext } from '../server/app.js';

test('a new Christmas season requires fresh views and preserves saved scenes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'treemapper-season-'));
  store.setDataDir(dir);
  store.patchConfig({ pixelCount: 24, views: 2, scan: { refineAngles: false } });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2030, 5, 30, 12) });
  const ctx = await createContext();
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await ctx.shutdown();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(method, url, body, status = 200) {
    const response = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  function scan(view, startedAt) {
    const angleDeg = view * 90;
    return {
      view, angleDeg, w: 240, h: 320, startedAt, finishedAt: startedAt,
      points: Array.from({ length: 24 }, (_, i) => ({
        i, x: 120 + 55 * Math.sin(i / 2 + view * Math.PI / 2), y: 276 - i * 9, conf: 1,
      })),
    };
  }

  const oldDate = new Date().toISOString();
  for (const view of [0, 1]) store.writeJson('scans/view' + view + '.json', scan(view, oldDate));
  const scenes = { scenes: [{ id: 'favourite' }], playlist: ['favourite'] };
  store.writeJson('scenes.json', scenes);
  assert.equal((await request('GET', '/api/scans')).scans.filter(Boolean).length, 2);
  const oldMap = await request('POST', '/api/reconstruct', {});
  assert.equal(oldMap.meta.scanSeason, 2029);
  await request('POST', '/api/pixels/edit', { mirror: true });
  await request('POST', '/api/layouts/generate', {});

  t.mock.timers.setTime(new Date(2030, 6, 1, 12).getTime());
  assert.equal((await request('GET', '/api/pixels')).meta.rescanRequired, true);
  assert.deepEqual((await request('GET', '/api/scans')).scans, [null, null]);
  await request('PUT', '/api/scans/0', scan(0, oldDate), 409);

  const newDate = new Date().toISOString();
  const firstView = scan(0, newDate);
  firstView.points[0].skipped = true;
  firstView.points[1].conf = 0;
  await request('PUT', '/api/scans/0', firstView);
  await request('POST', '/api/reconstruct', {}, 409);
  const front = await request('POST', '/api/layouts/generate', { frontView: 0 });
  assert.deepEqual(front.layouts.map((layout) => layout.id), ['L0', 'L4']);
  const frontMap = front.layouts[1];
  assert.equal(frontMap.params.sourceView, 0);
  assert.equal(frontMap.stats.omitted, 2);
  assert.deepEqual(frontMap.map.filter((i) => i >= 0).sort((a, b) => a - b), Array.from({ length: 22 }, (_, i) => i + 2));
  const resized = await request('POST', '/api/layouts/generate', { gridW: 24 });
  assert.equal(resized.layouts[1].w, 24);
  assert.equal(resized.frontView, 0);
  await request('PUT', '/api/scans/1', scan(1, newDate));
  const newMap = await request('POST', '/api/reconstruct', {});
  assert.equal(newMap.meta.scanSeason, 2030);
  assert.equal(newMap.meta.userMirrored, false);
  assert.equal((await request('GET', '/api/pixels')).meta.rescanRequired, false);
  const layouts = await request('GET', '/api/layouts');
  assert.equal(layouts.generatedAt, newDate);
  assert.equal(layouts.frontView, undefined);
  assert.equal(layouts.layouts.length, 7);
  assert.equal(store.readJson('scans/view0.json').finishedAt, oldDate);
  assert.deepEqual(store.readJson('scenes.json'), scenes);
});
