// Video scan: a synthetic phone video of the tree playing the light sequence (with exposure jumps, room
// light from the LEDs, low-light smearing, noise, recording started mid-cycle) is decoded into LEDs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeVideo, findTools, videoStability, assessVideo } from '../server/video.js';
import { writeSynthVideo } from './helpers/synthvideo.js';
import { makeTree, projectTree } from '../server/simulator/tree.js';
import { videoSequence, findCycleStart } from '../shared/videoscan.js';

test('motion between identical all-on markers is caught before video averaging', () => {
  const points = Array.from({ length: 50 }, (_, i) => ({ x: 20 + i % 10 * 30, y: 60 + Math.floor(i / 10) * 25 }));
  const samples = (delay) => [{ marker: true, points }, ...Array.from({ length: 22 }, (_, k) => ({
    points: points.filter((_, i) => (i + k) % 2).map((p) => ({ x: p.x + (k < 10 ? delay : 0), y: p.y + 0.5 })),
  })), { marker: true, points: [...points] }];
  assert.equal(videoStability(samples(1), 360, 640).unstable, false);
  assert.equal(videoStability(samples(9), 360, 640).unstable, true);
});

test('video quality uses reliable counts and requires motion evidence before saving', () => {
  const points = Array.from({ length: 50 }, (_, i) => ({ i, conf: 1 }));
  const clip = { points: points.slice(0, 35), stats: { stability: { checked: 12, unstable: false } } };
  assert.equal(assessVideo(clip, 100, 0.35, { points }).weaker, true);
  assert.equal(assessVideo(clip, 100, 0.35, { points: points.slice(0, 36) }).weaker, false);
  assert.throws(() => assessVideo({ ...clip, points: points.slice(0, 4) }, 100, 0.35), /reliable LEDs/);
  assert.throws(() => assessVideo({ ...clip, stats: {} }, 100, 0.35), /stayed still/);
});

test('finding the cycle start from the LED light signal', () => {
  const seq = videoSequence(373, 500);
  const fps = 30; const sf = 15; const cf = seq.slots.length * sf;
  for (const start of [0, 37, 200, 411]) {
    const e = [];
    for (let t = 0; t < cf * 2.3; t++) {
      const k = Math.floor((((t - start) % cf) + cf) % cf / sf);
      const s = seq.slots[k];
      e.push((s.kind === 'all' ? 10 : s.kind === 'none' ? 0 : 5) + Math.sin(t) * 0.5);
    }
    const r = findCycleStart(e, fps, seq);
    assert.equal(((r.start % cf) + cf) % cf, start, `start ${start}: found ${r.start}`);
  }
});

test('a synthetic iPhone-like video is decoded: most front LEDs found, none misidentified', { skip: !findTools() && 'ffmpeg not installed', timeout: 240000 }, async () => {
  const n = 373; const tree = makeTree(n, 31); const angle = 20;
  const file = path.join(os.tmpdir(), `treemapper-test-${process.pid}.mp4`);
  try {
    await writeSynthVideo(file, { ffmpeg: findTools().ffmpeg, tree, n, angle, W: 360, H: 640, seconds: 31, startOffsetMs: 6300, smear: 0.55, seed: 5 });
    const r = await decodeVideo(file, { n, slotMs: 500 });
    const truth = new Map(projectTree(tree, new Uint8Array(n * 3).fill(255), angle, { ghosts: 0, occlusion: 0 }).map((l) => [l.i, l]));
    const front = [...truth.values()].filter((l) => l.vis > 0.6).length;
    const err = r.points.map((p) => { const t = truth.get(p.i); return Math.hypot(p.x - t.u * r.w, p.y - t.v * r.h); });
    assert.ok(r.points.length > front * 0.6, `decoded ${r.points.length} of ${front} front-facing LEDs (${JSON.stringify(r.stats)})`);
    assert.equal(err.filter((d) => d > 10).length, 0, 'no LED identified in the wrong place');
    assert.ok(r.stats.stability.checked > 20 && !r.stats.stability.unstable);
    assert.ok(r.stats.markerScore > 2, `marker match ${r.stats.markerScore}`);
    assert.ok(r.preview?.startsWith('data:image/jpeg'), 'preview picture');
  } finally { fs.rmSync(file, { force: true }); }
});
