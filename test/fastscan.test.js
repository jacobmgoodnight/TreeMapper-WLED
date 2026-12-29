// Fast coded scan, follow-up selection, position guide and view-angle solving.
import test from 'node:test';
import assert from 'node:assert/strict';
import { codeBit, codeLength, dataBits, framePlan, litIndices, lumaDiff, decodeCoded, followUpList } from '../shared/codescan.js';
import { singleViewModel, estimateView, adviseView, sameAsView } from '../shared/viewguide.js';
import { reconstruct, refineAngles } from '../shared/recon.js';
import { renderSimFrame } from '../shared/simcam.js';
import { detectBlob } from '../shared/detect.js';
import { makeTree, projectTree } from '../server/simulator/tree.js';
import { mulberry32, gauss, median, DEG, smoothstep } from '../shared/util.js';

test('codes: every LED gets a distinct codeword with a checksum; each frame pair lights every LED exactly once', () => {
  for (const n of [1, 2, 50, 300, 373, 1024]) {
    const L = codeLength(n);
    assert.equal(L, dataBits(n) + 2);
    assert.ok(2 ** dataBits(n) >= n);
    const words = new Set();
    for (let i = 0; i < n; i++) words.add(Array.from({ length: L }, (_, b) => codeBit(i, b, n)).join(''));
    assert.equal(words.size, n);
    const plan = framePlan(n);
    assert.equal(plan.length, 1 + 2 * L);
    assert.equal(plan[0].kind, 'none');
    for (let b = 0; b < L; b++) {
      const ones = litIndices({ kind: 'code', bit: b, phase: 1 }, n);
      const zeros = litIndices({ kind: 'code', bit: b, phase: 0 }, n);
      assert.equal(ones.length + zeros.length, n);
      assert.ok(!ones.some((i) => zeros.includes(i)));
    }
  }
  assert.equal(codeLength(373), 11, '373 LEDs: 9 index bits + 2 check bits = 23 frames per view');
});

function codedFrames(tree, n, angle, W, H, seed = 1) {
  const rnd = mulberry32(seed);
  const frame = (spec) => {
    const col = new Uint8Array(n * 3);
    for (const i of litIndices(spec, n)) col.fill(80, i * 3, i * 3 + 3);
    return renderSimFrame(projectTree(tree, col, angle), W, H, { seed: (rnd() * 1e9) | 0 });
  };
  const dark = frame({ kind: 'none' });
  const pairs = [];
  for (let b = 0; b < codeLength(n); b++) pairs.push([lumaDiff(dark, frame({ kind: 'code', bit: b, phase: 1 }), W, H), lumaDiff(dark, frame({ kind: 'code', bit: b, phase: 0 }), W, H)]);
  return pairs;
}

test('decoding simulated coded frames: LEDs found where they really are, almost no wrong reads', () => {
  const n = 200; const W = 300; const H = 400;
  const tree = makeTree(n, 5);
  const r = decodeCoded(codedFrames(tree, n, 30, W, H), W, H, n);
  const truth = new Map(projectTree(tree, new Uint8Array(n * 3).fill(255), 30, { ghosts: 0, occlusion: 0 }).map((l) => [l.i, l]));
  let right = 0; let wrong = 0;
  for (const p of r.points) {
    const t = truth.get(p.i);
    if (Math.hypot(p.x - t.u * W, p.y - t.v * H) < 3) right++; else wrong++;
  }
  const front = [...truth.values()].filter((l) => l.vis > 0.6).length;
  assert.ok(right > front * 0.55, `decoded ${right} of ${front} front-facing LEDs`);
  assert.ok(wrong <= Math.max(2, r.points.length * 0.02), `${wrong} wrong reads out of ${r.points.length}`);
  assert.equal(r.points.length + r.unresolved.length, n);
  assert.ok(r.points.every((p) => p.via === 'code' && p.conf >= 0 && p.conf <= 1));
});

test('nothing lit decodes to nothing; follow-up picks misses next to decoded LEDs only', () => {
  const W = 120; const H = 160; const n = 40;
  const blank = lumaDiff(null, new Uint8ClampedArray(W * H * 4), W, H);
  const pairs = Array.from({ length: codeLength(n) }, () => [blank, blank]);
  const r = decodeCoded(pairs, W, H, n);
  assert.equal(r.points.length, 0);
  assert.equal(r.unresolved.length, n);
  assert.throws(() => decodeCoded(pairs.slice(1), W, H, n), /frame pairs/);
  assert.deepEqual(followUpList([3, 4, 10, 11, 12, 13, 14, 30], new Set([2, 5, 16, 29]), 2), [3, 4, 14, 30]);
  assert.deepEqual(followUpList([7], [], 2), []);
});

const W = 480; const H = 640;
function orthoViews(tree, angles, noise = 1, seed = 3) {
  const rnd = mulberry32(seed); const k = H / 1.25;
  return angles.map((a) => {
    const c = Math.cos(a * DEG); const s = Math.sin(a * DEG);
    return { angleDeg: a, w: W, h: H, points: tree.pixels.map((p, i) => {
      const u = p.x * c + p.z * s; const d = -p.x * s + p.z * c; const f = d / (Math.hypot(p.x, p.z) || 1e-6);
      return { i, x: W / 2 + u * k + gauss(rnd) * noise, y: H / 2 - (p.y - 0.5) * k + gauss(rnd) * noise, conf: f < -0.1 ? 0 : 0.1 + 0.9 * smoothstep(-0.3, 0.3, f) };
    }) };
  });
}
function triError(tree, r) {
  const ys = tree.pixels.map((p) => p.y); const ymin = Math.min(...ys); const k = 1.8 / (Math.max(...ys) - ymin);
  return median(r.pixels.filter((p) => p.status === 'tri').map((p) => Math.hypot(p.x - tree.pixels[p.i].x * k, p.y - (tree.pixels[p.i].y - ymin) * k, p.z - tree.pixels[p.i].z * k)));
}

test('view angles: the search can find off-plan turns, but only answers it can repeat are used', () => {
  const tree = makeTree(300, 11);
  const opts = { n: 300, heightM: 1.8 };
  const off = orthoViews(tree, [0, 98, 172, 276]).map((v, k) => ({ ...v, angleDeg: [0, 90, 180, 270][k] }));
  // the raw search moves toward the truth...
  const raw = refineAngles(off, { ...opts, splitCheck: false });
  assert.ok(raw.solved, raw.reason);
  const before = triError(tree, reconstruct(off, opts));
  const after = triError(tree, reconstruct(off.map((v, k) => ({ ...v, angleDeg: raw.angles[k] })), opts));
  assert.ok(after < before * 0.8, `error ${before.toFixed(3)} -> ${after.toFixed(3)} m`);
  // ...but is noisy (two halves of the string land several degrees apart), so the guarded search either
  // keeps the plan or returns an answer both halves agree on; it never makes the map clearly worse
  const ra = refineAngles(off, opts);
  assert.equal(ra.halves.length, 2);
  const guarded = triError(tree, reconstruct(off.map((v, k) => ({ ...v, angleDeg: ra.angles[k] })), opts));
  assert.ok(guarded <= before * 1.05, `guarded search: ${before.toFixed(3)} -> ${guarded.toFixed(3)} m`);
  const exact = orthoViews(tree, [0, 120, 240]);
  const rb = refineAngles(exact, opts);
  assert.deepEqual(rb.angles, [0, 120, 240], 'correct angles are not "improved" away');
  assert.equal(refineAngles(exact.slice(0, 2), opts).solved, false, 'two views carry no angle information');
});

test('view angles with glows (hidden LEDs lighting up elsewhere): the guarded search does not wreck the map', () => {
  // Realistic case from a real tree: every LED is "found" in every view, the hidden ones as a glow
  // somewhere nearby, and the tree was turned by hand a few degrees off the plan. The unguarded search
  // made this map 2.5x worse (it wandered to 100/196/274); the guarded one keeps the plan.
  const rnd = mulberry32(106); const tree = makeTree(300, 26);
  const truth = [0, 90 + (rnd() - 0.5) * 18, 180 + (rnd() - 0.5) * 18, 270 + (rnd() - 0.5) * 18];
  const k = H / 1.25;
  const views = truth.map((a, v) => {
    const c = Math.cos(a * DEG); const s = Math.sin(a * DEG);
    return { angleDeg: [0, 90, 180, 270][v], w: W, h: H, points: tree.pixels.map((p, i) => {
      const u = p.x * c + p.z * s; const d = -p.x * s + p.z * c; const f = d / (Math.hypot(p.x, p.z) || 1e-6);
      let x = W / 2 + u * k + gauss(rnd) * 1.5; let y = H / 2 - (p.y - 0.5) * k + gauss(rnd) * 1.5;
      let conf = f < -0.1 ? 0 : 0.1 + 0.9 * smoothstep(-0.3, 0.3, f);
      if (f < 0 && rnd() < 0.3) { x += (rnd() - 0.5) * 80; y += (rnd() - 0.5) * 80; conf = 0.8; }
      return { i, x, y, conf };
    }) };
  });
  const opts = { n: 300, heightM: 1.8 };
  const planned = triError(tree, reconstruct(views, opts));
  const err = (r) => triError(tree, reconstruct(views.map((v, j) => ({ ...v, angleDeg: r.angles[j] })), opts));
  const unguarded = err(refineAngles(views, { ...opts, splitCheck: false }));
  const guarded = err(refineAngles(views, opts));
  assert.ok(unguarded > planned * 1.5, `this case is meant to fool the unguarded search (${planned.toFixed(3)} -> ${unguarded.toFixed(3)} m)`);
  assert.ok(guarded <= planned * 1.15, `guarded search: ${planned.toFixed(3)} -> ${guarded.toFixed(3)} m`);
});

test('position guide: catches a missed or wrong-way turn, reads distance', () => {
  const n = 300; const w = 360; const h = 480;
  const tree = makeTree(n, 7);
  const dark = renderSimFrame([], w, h, { seed: 1 });
  const view1 = { w, h, points: [] };
  for (let i = 0; i < n; i++) {
    const col = new Uint8Array(n * 3); col.fill(255, i * 3, i * 3 + 3);
    const r = detectBlob(dark, renderSimFrame(projectTree(tree, col, 0), w, h, { seed: 100 + i }), w, h);
    view1.points.push({ i, x: r.x, y: r.y, conf: r.conf });
  }
  const base = singleViewModel(view1);
  assert.ok(base);
  const current = (angle) => ({ w, h, points: decodeCoded(codedFrames(tree, n, angle, w, h, angle + 7), w, h, n).points });
  for (const t of [60, 120, -90]) {
    const e = estimateView(base, current(t));
    let d = e.angleDeg - t; while (d > 180) d -= 360; while (d <= -180) d += 360;
    assert.ok(Math.abs(d) <= 20, `turned ${t}°, measured ${e.angleDeg}°`);
    assert.ok(Math.abs(e.scale - 1) < 0.08, `scale ${e.scale}`);
  }
  // forgot to turn / turned the wrong way: the advice says so
  const cur0 = current(0);
  const none = adviseView({ ...estimateView(base, cur0), still: sameAsView(view1, cur0.points) }, 120, { turn: 'right' });
  assert.equal(none.angleOk, false);
  assert.match(none.lines[0], /not been turned/);
  const wrong = adviseView(estimateView(base, current(-100)), 120, { turn: 'right' });
  assert.equal(wrong.angleOk, false);
  assert.match(wrong.lines[0], /other way/);
  assert.match(adviseView({ matched: 3 }, 120).lines[0], /Only 3 LEDs/);
});
