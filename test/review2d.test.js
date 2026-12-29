// Ideas taken from WLED-Mapper: a scanned view checked on the tree itself (found green, not seen red), and
// WLED's 2D matrix switched on and back off through WLED's own settings form. Against the simulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../server/store.js';
import { createApp, createContext } from '../server/app.js';

const N = 120;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'treemapper-review-'));
store.setDataDir(tmp);
store.setDocsDir(path.join(tmp, 'docs'));
store.saveConfig({ ...structuredClone(store.DEFAULT_CONFIG), pixelCount: N, layouts: { ...store.DEFAULT_CONFIG.layouts, gridW: 12, gridH: 20 } });

let ctx; let server; let base;
const api = async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const ok = async (method, url, body) => { const r = await api(method, url, body); assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Physical LEDs by colour as the simulated string shows them right now. */
const colours = () => {
  const p = ctx.sim.physical(); const out = { green: [], red: [], white: [], other: [] };
  for (let i = 0; i < N; i++) {
    const r = p[i * 3]; const g = p[i * 3 + 1]; const b = p[i * 3 + 2];
    if (!r && !g && !b) continue;
    if (g > 0 && !r && !b) out.green.push(i); else if (r > 0 && !g && !b) out.red.push(i); else if (r && r === g && g === b) out.white.push(i); else out.other.push(i);
  }
  return out;
};

test.before(async () => {
  ctx = await createContext({ forceSim: true });
  server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await ctx.shutdown();
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

for (const method of ['ddp', 'json']) {
  test(`review on the tree (${method}): found green, not seen red, then single LEDs again`, async () => {
    await ok('POST', '/api/config', { scan: { method } });
    const b = await ok('POST', '/api/scan/begin');
    assert.equal(b.method, method);
    const found = [0, 3, 4, 50, 119]; const missed = [1, 2, 60];
    const r = await ok('POST', '/api/scan/show', { groups: [{ color: [0, 200, 0], leds: found }, { color: [255, 0, 0], leds: missed }, { color: [0, 0, 255], leds: [-1, 500, 'x'] }] });
    assert.equal(r.lit, 8, 'invalid indices are ignored');
    await sleep(method === 'json' ? 150 : 60);
    const c = colours();
    assert.deepEqual(c.green, found);
    assert.deepEqual(c.red, missed);
    assert.deepEqual(c.other, []);
    // scanning again afterwards: only the one LED is lit (the review picture is cleared first)
    await ok('POST', '/api/scan/pixel', { i: 7 });
    await sleep(method === 'json' ? 150 : 60);
    assert.deepEqual(colours().white, [7]);
    assert.deepEqual([...colours().green, ...colours().red], []);
    await ok('POST', '/api/scan/end');
  });
}

test('2D matrix: on through WLED\'s settings form, and back to a 1D strip, with cfg.json backed up', async () => {
  assert.equal((await ok('GET', '/api/matrix/plan')).current, null);
  assert.equal((await api('POST', '/api/matrix/enable', {})).status, 400, 'needs the confirmation');
  const on = await ok('POST', '/api/matrix/enable', { confirm: 'ENABLE-2D' });
  assert.ok(on.ok, on.note);
  assert.equal(on.via, 'settings form');
  assert.deepEqual(on.matrix, { w: 12, h: 20 });
  assert.ok(fs.existsSync(path.join(tmp, on.backup)), 'cfg.json backed up');
  assert.equal((await api('POST', '/api/matrix/disable', {})).status, 400, 'needs the confirmation');
  const off = await ok('POST', '/api/matrix/disable', { confirm: 'DISABLE-2D' });
  assert.ok(off.ok, off.note);
  assert.equal(off.matrix, null);
  assert.equal((await ok('GET', '/api/matrix/plan')).current, null);
  assert.ok(fs.existsSync(path.join(tmp, off.backup)));
});
