// Balanced (complementary) patterns: LEDs are decoded by comparing the two halves directly, which must
// keep working when the camera re-adjusts its exposure and the LEDs light up the room between pictures
// (what an iPhone does in a dark room; it cannot lock exposure from a web page).
import test from 'node:test';
import assert from 'node:assert/strict';
import { lumaOf, pairImages, swapCounts, hpNoise, dotThreshold, assessSwap, swapSeen } from '../shared/camcheck.js';
import { codeLength, litIndices, decodeCoded, lumaDiff } from '../shared/codescan.js';
import { renderSimFrame } from '../shared/simcam.js';
import { makeTree, projectTree } from '../server/simulator/tree.js';

const W = 300; const H = 400; const n = 200;
const tree = makeTree(n, 5);
const truth = new Map(projectTree(tree, new Uint8Array(n * 3).fill(255), 30, { ghosts: 0, occlusion: 0 }).map((l) => [l.i, l]));
const raw = (spec, seed) => {
  const col = new Uint8Array(n * 3);
  for (const i of litIndices(spec, n)) col.fill(120, i * 3, i * 3 + 3);
  return renderSimFrame(projectTree(tree, col, 30), W, H, { seed });
};
// what an unlocked phone camera does: a different overall gain per picture plus room light (a smooth glow)
const camera = (f, gain, glow) => {
  const o = new Uint8ClampedArray(f.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = (y * W + x) * 4;
    const g = glow * (1 - Math.hypot(x - W / 2, y - H * 0.6) / (W * 0.9));
    for (let c = 0; c < 3; c++) o[p + c] = f[p + c] * gain + Math.max(0, g) + 10;
    o[p + 3] = 255;
  }
  return o;
};
const score = (points) => {
  let right = 0; let wrong = 0;
  for (const p of points) { const t = truth.get(p.i); if (Math.hypot(p.x - t.u * W, p.y - t.v * H) < 3) right++; else wrong++; }
  return { right, wrong };
};
const front = [...truth.values()].filter((l) => l.vis > 0.6).length;

test('balanced pairs decode correctly although the exposure and room light change between every picture', () => {
  const L = codeLength(n);
  const pairs = []; const old = [];
  const dark = camera(raw({ kind: 'none' }, 1), 2.2, 0); // dark room: the camera turns its gain right up
  let s = 10;
  for (let b = 0; b < L; b++) {
    const A = camera(raw({ kind: 'code', bit: b, phase: 1 }, s++), 1 + 0.25 * Math.sin(b), 30 + 10 * Math.cos(b));
    const B = camera(raw({ kind: 'code', bit: b, phase: 0 }, s++), 1 - 0.2 * Math.cos(b * 1.7), 25 + 12 * Math.sin(b));
    pairs.push(pairImages(lumaOf(A, W, H), lumaOf(B, W, H), W, H));
    old.push([lumaDiff(dark, A, W, H), lumaDiff(dark, B, W, H)]);
  }
  const r = decodeCoded(pairs, W, H, n, { minPeak: 8 });
  const sc = score(r.points);
  assert.ok(sc.right > front * 0.5, `balanced: ${sc.right} of ${front} front LEDs found`);
  assert.ok(sc.wrong <= Math.max(2, r.points.length * 0.03), `balanced: ${sc.wrong} wrong of ${r.points.length}`);
});

test('swap detection: complementary halves change in both directions; exposure drift alone does not count', () => {
  const A = lumaOf(camera(raw({ kind: 'code', bit: 0, phase: 1 }, 1), 1, 30), W, H);
  const A2 = lumaOf(camera(raw({ kind: 'code', bit: 0, phase: 1 }, 2), 1, 30), W, H);
  const B = lumaOf(camera(raw({ kind: 'code', bit: 0, phase: 0 }, 3), 1.2, 40), W, H);
  const T = dotThreshold(hpNoise(A, A2, W, H));
  const half = litIndices({ kind: 'code', bit: 0, phase: 1 }, n).length;
  const sw = swapCounts(A, B, W, H, T);
  assert.ok(swapSeen(sw, n - half, half), `real swap ${JSON.stringify(sw)}`);
  // same LEDs, camera re-adjusted brighter / darker: lopsided, not a change of pattern
  for (const [gain, glow] of [[1.35, 70], [0.7, 10], [1.8, 30]]) {
    const drift = lumaOf(camera(raw({ kind: 'code', bit: 0, phase: 1 }, 4), gain, glow), W, H);
    const d = swapCounts(A, drift, W, H, T);
    assert.equal(swapSeen(d, n - half, half), false, `exposure drift x${gain} counted as a change ${JSON.stringify(d)}`);
  }
  // a stale picture going dark (lights from before the scan switching off) is not the expected swap either
  const off = lumaOf(camera(raw({ kind: 'none' }, 6), 1, 30), W, H);
  assert.equal(swapSeen(swapCounts(A, off, W, H, T), n - half, half), false, 'all going dark is not a swap');
  const ok = assessSwap({ a1: A, a2: A2, b1: B, b2: lumaOf(camera(raw({ kind: 'code', bit: 0, phase: 0 }, 5), 1.1, 35), W, H), frameA: null }, W, H, n, T);
  assert.equal(ok.reason, 'ok', JSON.stringify(ok.stats));
  const bad = assessSwap({ a1: A, a2: B, b1: B, b2: A, frameA: null }, W, H, n, T);
  assert.equal(bad.reason, 'sync', 'the same pattern looking different twice is caught');
});
