// Scenes that a recording can't hold as they are: ones that change by date, and slow cycles longer than a loop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { recordingPlan, renderLoop } from '../server/record.js';
import { sceneHash, candlesToday, makeRecording } from '../server/recordings.js';
import { moreScenes } from '../shared/compositor.js';
import { FALLBACK_PALETTES } from '../shared/palette.js';
import { assumedSpiral } from '../shared/recon.js';

const byId = (id) => { const s = moreScenes().find((x) => x.id === id); assert.ok(s, id); return s; };

test('Christmas Countdown plays from the app only: it is never recorded', () => {
  const s = byId('countdown');
  assert.match(recordingPlan(s).liveOnly, /every day/);
  assert.throws(() => makeRecording({ scene: s, pixels: assumedSpiral(50, 1.8).pixels, heightM: 1.8, palettes: FALLBACK_PALETTES }), /only play from this app/);
  // hidden (opacity 0) it does not count
  const hidden = { ...s, layers: s.layers.map((l) => (l.effect === 'countdown' ? { ...l, opacity: 0 } : l)) };
  assert.equal(recordingPlan(hidden).liveOnly, undefined);
});

test('Advent candles by date: the recording counts as out of date when a candle is added', () => {
  const s = byId('advent');
  const meta = { createdAt: 'x' };
  const sat = new Date(2026, 11, 12); const sun = new Date(2026, 11, 13); const sun2 = new Date(2026, 11, 13, 21);
  assert.equal(candlesToday(s, sat), 2);
  assert.equal(candlesToday(s, sun), 3);
  assert.notEqual(sceneHash(s, 306, meta, 373, sat), sceneHash(s, 306, meta, 373, sun), 'Sunday: re-record');
  assert.equal(sceneHash(s, 306, meta, 373, sun), sceneHash(s, 306, meta, 373, sun2), 'same day: no re-record');
  // a fixed number of candles, or any other scene, does not depend on the date
  const fixed = { ...s, layers: s.layers.map((l) => ({ ...l, params: { ...l.params, lit: '3' } })) };
  assert.equal(candlesToday(fixed, sat), null);
  assert.equal(sceneHash(fixed, 306, meta, 373, sat), sceneHash(fixed, 306, meta, 373, sun));
  const other = byId('frost');
  assert.equal(sceneHash(other, 0, meta, 373, sat), sceneHash(other, 0, meta, 373, sun));
});

test('Frost creep is recorded over its whole 30 s freeze-and-thaw, at a lower frame rate', () => {
  const s = byId('frost');
  assert.deepEqual(recordingPlan(s, { seconds: 15, fps: 20 }), { seconds: 30, fps: 10, wholeCycle: true });
  assert.deepEqual(recordingPlan({ ...s, speed: 2 }, { seconds: 15, fps: 20 }), { seconds: 15, fps: 20 }, 'twice as fast it fits as usual');
  assert.deepEqual(recordingPlan(byId('snow-drift'), { seconds: 15, fps: 20 }), { seconds: 15, fps: 20 }, '90 s is too long to record whole');
  assert.deepEqual(recordingPlan(byId('rising-rings'), { seconds: 15, fps: 20 }), { seconds: 15, fps: 20 });
  const px = assumedSpiral(200, 1.8).pixels;
  const { seconds, fps } = recordingPlan(s);
  const r = renderLoop({ pixels: px, heightM: 1.8, palettes: FALLBACK_PALETTES, scene: s, seconds, fps });
  assert.equal(r.fps, 10);
  assert.ok(r.frames.length >= 285 && r.frames.length <= 300, `${r.frames.length} frames`);
  // it holds frozen and thaws inside the loop: somewhere it is mostly frosted, and at both ends mostly not
  const lit = (fr) => { let s2 = 0; for (let i = 2; i < fr.length; i += 3) s2 += fr[i]; return s2 / (fr.length / 3); };
  const levels = r.frames.map(lit);
  const peak = Math.max(...levels);
  assert.ok(levels[0] < peak * 0.5 && levels[levels.length - 1] < peak * 0.5, `ends ${levels[0].toFixed(3)} / ${levels[levels.length - 1].toFixed(3)}, peak ${peak.toFixed(3)}`);
});
