// Entering realtime (DDP) for the scan: keeps trying while the first packets go missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ScanController } from '../server/scan.js';

function fake(liveAfterPackets) {
  let packets = 0;
  const sc = new ScanController({ wled: { info: async () => ({ live: packets >= liveAfterPackets }) } });
  sc.frame = new Uint8Array(30);
  sc.sender = { send: async () => { packets++; return true; } };
  return { sc, packets: () => packets };
}

test('realtime: lost first packets are retried instead of falling back to the slow JSON way', async () => {
  const a = fake(7);
  assert.equal(await a.sc.enterRealtime(4000), true);
  assert.ok(a.sc.realtimeTries >= 4, `${a.sc.realtimeTries} tries`);
  const b = fake(1);
  assert.equal(await b.sc.enterRealtime(4000), true);
  assert.equal(b.sc.realtimeTries, 1, 'no extra delay when WLED answers at once');
  const c = fake(Infinity);
  const t0 = Date.now();
  assert.equal(await c.sc.enterRealtime(800), false);
  assert.ok(Date.now() - t0 < 1500, 'gives up after the time limit');
});
