import test from 'node:test';
import assert from 'node:assert/strict';
import { makeFrames, collect } from '../lab/walk/collect.js';
import * as store from '../server/store.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const book = Array.from({ length: 373 }, (_, i) => Array.from({ length: 12 }, (_, k) => (i + k) % 3));

test('walk capture uses a white reference and sends one bounded RGB colour per LED per slot', () => {
  const groups = makeFrames(book, 60);
  assert.equal(groups.length, 13);
  assert.deepEqual(groups[0][0].color, [20, 20, 20]);
  for (const slot of groups) {
    assert.equal(slot.flatMap((g) => g.leds).length, 373);
    assert.equal(new Set(slot.flatMap((g) => g.leds)).size, 373);
    for (const g of slot) assert.equal(g.color.reduce((x, y) => x + y), 60);
  }
  assert.deepEqual(groups[1].find((g) => g.leds.includes(0)).color, [0, 0, 60]);
});

test('walk capture rejects active streams and restores on cancellation and send failure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-capture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  store.setDataDir(dir);
  store.patchConfig({ pixelCount: 373 });
  let starts = 0; let ends = 0; let live = true;
  const stop = new AbortController();
  const ctx = {
    sim: true, engine: { running: false }, wled: { info: async () => ({ live, leds: { count: 373, maxpwr: 3000 } }) },
    scan: { count: 373, begin: async () => { starts++; return { method: 'ddp' }; },
      show: async () => { throw new Error('simulated loss'); },
      end: async () => { ends++; return { ok: true }; } },
  };
  await assert.rejects(collect(ctx, book, 1), /Stop other streams/);
  assert.equal(starts, 0);
  live = false;
  await assert.rejects(collect(ctx, book, 1), /simulated loss/);
  assert.equal(ends, 1);
  ctx.scan.show = async () => stop.abort();
  await collect(ctx, book, 1, stop.signal);
  assert.equal(ends, 2);
});
