// The realtime engine leaves DDP for WLED's UDP realtime when the controller cannot keep up with DDP.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../server/store.js';
import { Engine } from '../server/engine.js';

function fakeEngine(infoFn) {
  const ctx = { wled: { info: infoFn, setState: async () => ({}) }, target: () => ({ host: '127.0.0.1' }) };
  const e = new Engine(ctx);
  e.running = true;
  e.protocol = 'ddp';
  e.stats.fps = 30;
  e.sender = { close() {} };
  return e;
}

test('automatic protocol: DDP that WLED only shows at a fraction of the rate switches to UDP and is remembered', async () => {
  store.setDataDir(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-engine-')));
  store.patchConfig({ engine: { protocol: 'auto' } });
  const e = fakeEngine(async () => ({ live: true, lm: 'DDP', leds: { fps: 6 } }));
  await e.checkHealth();
  await e.checkHealth();
  assert.equal(e.protocol, 'ddp', 'two bad checks are not enough');
  await e.checkHealth();
  assert.equal(e.protocol, 'udp');
  assert.match(e.status().notice, /UDP/);
  assert.equal(store.loadConfig().engine.autoProtocol, 'udp');
  e.sender.close();
});

test('automatic protocol: WLED not answering at all while on DDP also switches; a healthy stream never does', async () => {
  store.setDataDir(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-engine-')));
  store.patchConfig({ engine: { protocol: 'auto' } });
  const dead = fakeEngine(async () => { throw new Error('WLED did not answer in time'); });
  for (let k = 0; k < 3; k++) await dead.checkHealth();
  assert.equal(dead.protocol, 'udp');
  dead.sender.close();

  store.setDataDir(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-engine-')));
  store.patchConfig({ engine: { protocol: 'auto' } });
  const fine = fakeEngine(async () => ({ live: true, lm: 'DDP', leds: { fps: 29 } }));
  for (let k = 0; k < 6; k++) await fine.checkHealth();
  assert.equal(fine.protocol, 'ddp');
  assert.equal(store.loadConfig().engine.autoProtocol, undefined);
});

test('a protocol chosen by hand is never changed', async () => {
  store.setDataDir(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-engine-')));
  store.patchConfig({ engine: { protocol: 'ddp' } });
  const e = fakeEngine(async () => ({ live: true, lm: 'DDP', leds: { fps: 4 } }));
  for (let k = 0; k < 5; k++) await e.checkHealth();
  assert.equal(e.protocol, 'ddp');
});
