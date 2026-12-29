// Turn meter (phone gyro) maths, and using its readings for the map.
import test from 'node:test';
import assert from 'node:assert/strict';
import { yawFromEuler, YawTracker, yawToViewAngle, aimCorrectionDeg, chooseStartAngles, trunkX, wrap180, meterPlausible } from '../shared/turnmeter.js';
import { sameAsView, adviseView } from '../shared/viewguide.js';
import { reconstruct, refineAngles } from '../shared/recon.js';
import { makeTree } from '../server/simulator/tree.js';
import { mulberry32, gauss, median, DEG, smoothstep } from '../shared/util.js';

const near = (a, b, tol = 1e-6) => Math.abs(wrap180(a - b)) <= tol;

test('yaw: same answer flat, upright portrait and upright landscape; no gimbal lock when upright', () => {
  for (const a of [0, 30, 135, -100]) {
    assert.ok(near(yawFromEuler(a, 0, 0), a), `flat, alpha ${a}`);
    assert.ok(near(yawFromEuler(a, 90, 0), a), `portrait upright, alpha ${a}`);
    assert.ok(near(yawFromEuler(a, 80, 0), a), `portrait tilted back, alpha ${a}`);
  }
  // upright: alpha and gamma both turn about the vertical, so only their sum matters
  assert.ok(near(yawFromEuler(10, 90, 20), yawFromEuler(30, 90, 0)));
  // landscape upright (x axis vertical): the camera axis carries the yaw; turning about vertical adds up
  const l0 = yawFromEuler(0, 0, 90); const l1 = yawFromEuler(25, 0, 90);
  assert.ok(near(l1 - l0, 25, 1e-6), `landscape ${l0} -> ${l1}`);
  assert.equal(yawFromEuler(null, 0, 0), null);
});

test('tracker: adds turns across the +-180 wrap, ignores slow drift while the phone is still', () => {
  const t = new YawTracker({ stillRate: 0.8 });
  t.update(170, 0); t.update(178, 20); t.update(-176, 20); t.update(-170, 20);
  assert.ok(Math.abs(t.value - 20) < 1e-9, `${t.value}`);
  for (let k = 0; k < 600; k++) t.update(-170 + k * 0.01, 0.05); // 6 degrees of drift over 10 minutes, still
  assert.ok(Math.abs(t.value - 20) < 1e-9, 'drift while still ignored');
  t.zero();
  t.update(-164, 30);
  assert.ok(Math.abs(t.value - 0.01) < 0.02, `${t.value}`);
});

test('meter readings are converted to the map angle convention and corrected for camera aim', () => {
  assert.equal(yawToViewAngle(90, 'tree'), 90);
  assert.equal(yawToViewAngle(-90, 'camera'), 90);
  // trunk 50 px right of centre, 640 px long side, 66 degree field of view: about 5.6 degrees
  assert.ok(Math.abs(aimCorrectionDeg(50, 640) - 5.6) < 0.2);
  const pts = (cx) => Array.from({ length: 40 }, (_, i) => ({ i, x: cx - 60 + (i % 20) * 6, y: i * 10, conf: 0.9 }));
  assert.ok(Math.abs(trunkX(pts(240)) - 237) < 8);
  const scans = [
    { angleDeg: 0, w: 480, h: 640, points: pts(240), turn: { deg: 0, mode: 'camera' } },
    { angleDeg: 90, w: 480, h: 640, points: pts(290), turn: { deg: 84, mode: 'camera' } },
    { angleDeg: 180, w: 480, h: 640, points: pts(240) },
    { angleDeg: 270, w: 480, h: 640, points: pts(240), turn: { deg: -88, mode: 'tree' } },
  ];
  const r = chooseStartAngles(scans);
  assert.deepEqual(r.source, ['reference', 'meter', 'planned', 'meter']);
  assert.ok(Math.abs(r.start[1] - (84 + aimCorrectionDeg(50, 640))) < 1.2, `${r.start[1]}`);
  assert.equal(r.start[2], 180);
  assert.equal(r.start[3], 272, '-88 is written on the planned scale');
  assert.equal(r.range, 25, 'one view without a reading: wide refinement');
  assert.equal(chooseStartAngles(scans.map((s) => ({ ...s, turn: { deg: s.angleDeg + 1, mode: 'tree' } }))).range, 0);
});

test('a turn reading far from the plan is ignored (phone left on the tripod while the tree turned)', () => {
  // the real case: the tree was turned by quarter-turns, but the phone stayed on the tripod and the
  // meter recorded 0.2 and 0.1 degrees; trusting them put views 2 and 3 in front of the tree
  const pts = Array.from({ length: 40 }, (_, i) => ({ i, x: 200 + (i % 20) * 4, y: i * 10, conf: 0.9 }));
  const scans = [0, 90, 180, 270].map((a) => ({ angleDeg: a, w: 480, h: 853, points: pts }));
  scans[1].turn = { deg: 0.2, mode: 'tree', by: 'this phone' };
  scans[2].turn = { deg: 0.1, mode: 'tree', by: 'this phone' };
  scans[3].turn = { deg: 262, mode: 'tree', by: 'this phone' }; // a real, slightly short turn is kept
  const r = chooseStartAngles(scans);
  assert.deepEqual(r.source, ['reference', 'ignored', 'ignored', 'meter']);
  assert.deepEqual(r.start, [0, 90, 180, 262]);
  assert.deepEqual(r.ignored.map((g) => [g.view, g.readingDeg, g.plannedDeg]), [[1, 0.2, 90], [2, 0.1, 180]]);
  assert.equal(r.range, 25, 'views without a usable reading: the data may still refine them');
  assert.equal(meterPlausible(0.2, 90), false);
  assert.equal(meterPlausible(-88, 270), true, '-88 is 272 on the planned scale');
  assert.equal(meterPlausible(118, 90), true);
  assert.equal(meterPlausible(130, 90), false);
  assert.equal(meterPlausible(null, 90), false);
});

test('check position: "not turned" is detected from the LEDs, the angle comes from the meter', () => {
  const prev = { w: 480, h: 640, points: Array.from({ length: 60 }, (_, i) => ({ i, x: 100 + i * 4, y: 50 + i * 9, conf: 0.9 })) };
  const same = prev.points.map((p) => ({ ...p, x: p.x + 0.8, y: p.y - 0.5 }));
  const moved = prev.points.map((p) => ({ ...p, i: (p.i + 7) % 60 }));
  assert.equal(sameAsView(prev, same), true);
  assert.equal(sameAsView(prev, moved), false);
  const est = { angleDeg: 40, scale: 1, aimDxPx: 0, aimDyPx: 0, matched: 50 };
  const viaMeter = adviseView(est, 90, { meterDeg: 89 });
  assert.equal(viaMeter.angleOk, true);
  assert.match(viaMeter.lines[0], /Turn meter: 89/);
  const short = adviseView(est, 90, { meterDeg: 70 });
  assert.equal(short.angleOk, false);
  assert.match(short.lines[0], /20° further/);
  const noMeter = adviseView({ ...est, still: true }, 90, {});
  assert.equal(noMeter.angleOk, false);
  assert.match(noMeter.lines[0], /not been turned/);
  assert.equal(adviseView(est, 90, {}).angleOk, true, 'without a meter the rough LED angle never fails a turn');
});

test('map with meter readings: turns that were 9-13 degrees off plan, meter within ~1.5 degrees: angles used are the meter readings', () => {
  const W = 480; const H = 640; const n = 373;
  const tree = makeTree(n, 31);
  const truth = [0, 103, 169, 279];
  const rnd = mulberry32(9);
  const views = truth.map((a, k) => {
    const c = Math.cos(a * DEG); const s = Math.sin(a * DEG); const kk = H / 1.25;
    return { angleDeg: [0, 90, 180, 270][k], w: W, h: H, turn: { deg: a + (k ? gauss(rnd) * 1.5 : 0), mode: 'tree' }, points: tree.pixels.map((p, i) => {
      const u = p.x * c + p.z * s; const d = -p.x * s + p.z * c; const f = d / (Math.hypot(p.x, p.z) || 1e-6);
      return { i, x: W / 2 + u * kk + gauss(rnd) * 1.5, y: H / 2 - (p.y - 0.5) * kk + gauss(rnd) * 1.5, conf: f > 0.05 && rnd() > 0.15 ? 0.3 + 0.7 * smoothstep(0, 0.5, f) : 0 };
    }) };
  });
  const opts = { n, heightM: 1.8 };
  const { start, range } = chooseStartAngles(views);
  const solved = refineAngles(views.map((v, k) => ({ ...v, angleDeg: start[k] })), { ...opts, range });
  for (let k = 1; k < 4; k++) assert.ok(Math.abs(solved.angles[k] - truth[k]) <= 5, `view ${k + 1}: ${solved.angles[k]} vs ${truth[k]}`);
  const err = (angs) => {
    const r = reconstruct(views.map((v, k) => ({ ...v, angleDeg: angs[k] })), opts);
    const ys = tree.pixels.map((p) => p.y); const ymin = Math.min(...ys); const s = 1.8 / (Math.max(...ys) - ymin);
    return median(r.pixels.filter((p) => p.status === 'tri').map((p) => Math.hypot(p.x - tree.pixels[p.i].x * s, p.y - (tree.pixels[p.i].y - ymin) * s, p.z - tree.pixels[p.i].z * s)));
  };
  const planned = err([0, 90, 180, 270]); const metered = err(solved.angles);
  assert.ok(metered < planned * 0.7, `median error with planned angles ${planned.toFixed(3)} m, with meter ${metered.toFixed(3)} m`);
});
