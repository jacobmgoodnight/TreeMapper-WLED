// Reconstruction math on synthetic data: a known cone-shaped tree projected from several angles
// with noise, per-view offsets, hidden pixels and wrong detections, then compared to the truth.
import test from 'node:test';
import assert from 'node:assert/strict';
import { reconstruct, viewAngles, applyEdits, pixelsToCsv, assumedSpiral } from '../shared/recon.js';
import { makeTree } from '../server/simulator/tree.js';
import { mulberry32, gauss, median, percentile, DEG, smoothstep } from '../shared/util.js';

const W = 480; const H = 640;

/** Orthographic synthetic scan. opts: noisePx, hideBack, offsets, scales, wrong (count of bad detections). */
function synthScan(tree, angles, opts = {}) {
  const rnd = mulberry32(opts.seed ?? 3);
  const noise = opts.noisePx ?? 1;
  const pxPerUnit = H / 1.25;
  return angles.map((angleDeg, k) => {
    const c = Math.cos(angleDeg * DEG); const s = Math.sin(angleDeg * DEG);
    const scale = opts.scales?.[k] ?? 1;
    const ox = opts.offsets?.[k]?.[0] ?? 0; const oy = opts.offsets?.[k]?.[1] ?? 0;
    const points = [];
    tree.pixels.forEach((p, i) => {
      const u = p.x * c + p.z * s;
      const d = -p.x * s + p.z * c;
      const facing = d / (Math.hypot(p.x, p.z) || 1e-6);
      let conf = 0.1 + 0.9 * smoothstep(-0.3, 0.3, facing);
      if (opts.hideBack && facing < opts.hideBack) conf = 0;
      if (opts.missing?.has(i)) conf = 0;
      let x = W / 2 + ox + u * pxPerUnit * scale + gauss(rnd) * noise;
      let y = H / 2 + oy - (p.y - 0.5) * pxPerUnit * scale + gauss(rnd) * noise;
      if (opts.wrong?.[k]?.has(i)) { x = rnd() * W; y = rnd() * H; conf = 0.5; }
      points.push({ i, x, y, conf: +conf.toFixed(3) });
    });
    return { view: k, angleDeg, w: W, h: H, points };
  });
}

/** Ground truth in the same normalised frame the reconstruction uses. */
function truth(tree, heightM) {
  const ys = tree.pixels.map((p) => p.y);
  const ymin = Math.min(...ys); const span = Math.max(...ys) - ymin;
  const k = heightM / span; // the trunk axis of the synthetic tree is x = z = 0
  return tree.pixels.map((p) => ({ x: p.x * k, y: (p.y - ymin) * k, z: p.z * k }));
}

function errors(pixels, gt, filter = () => true) {
  return pixels.filter(filter).map((p) => Math.hypot(p.x - gt[p.i].x, p.y - gt[p.i].y, p.z - gt[p.i].z));
}

test('3 views at 120 degrees with noise reconstruct the cone', () => {
  const tree = makeTree(300, 11);
  const heightM = 1.8;
  const views = synthScan(tree, viewAngles(3, 'right'), { noisePx: 1.2, offsets: [[6, -4], [-9, 3], [4, 8]] });
  const r = reconstruct(views, { n: 300, heightM });
  const gt = truth(tree, heightM);
  const e = errors(r.pixels, gt);
  assert.equal(r.pixels.length, 300);
  assert.ok(median(e) < 0.02 * heightM, `median error ${median(e).toFixed(4)} m`);
  assert.ok(percentile(e, 0.95) < 0.11 * heightM, `95th percentile ${percentile(e, 0.95).toFixed(4)} m`);
  const tri = errors(r.pixels, gt, (p) => p.status === 'tri');
  assert.ok(tri.length > 150 && percentile(tri, 0.95) < 0.03 * heightM, `triangulated 95th percentile ${percentile(tri, 0.95).toFixed(4)} m`);
  assert.equal(r.meta.mirrored, false);
  assert.ok(r.meta.handednessScore > 0.2);
  assert.ok(r.meta.rmsPx < 4, `rms ${r.meta.rmsPx}`);
  // normalisation: centred, height 0..1 scaled by the estimate
  const mx = r.pixels.reduce((a, p) => a + p.x, 0) / 300;
  assert.ok(Math.abs(mx) < 0.04);
  assert.ok(Math.min(...r.pixels.map((p) => p.height)) === 0 && Math.max(...r.pixels.map((p) => p.height)) === 1);
  assert.ok(Math.abs(Math.max(...r.pixels.map((p) => p.y)) - heightM) < 1e-6);
});

test('derived fields: angle, radius, height are consistent with x/y/z', () => {
  const tree = makeTree(120, 5);
  const r = reconstruct(synthScan(tree, viewAngles(4), { noisePx: 0.5 }), { n: 120, heightM: 2 });
  for (const p of r.pixels) {
    assert.ok(p.angle >= 0 && p.angle < 360);
    assert.ok(Math.abs(p.radius - Math.hypot(p.x, p.z)) < 1e-3);
    assert.ok(Math.abs(p.height - p.y / 2) < 1e-3);
    const back = [p.radius * Math.sin(p.angle * DEG), p.radius * Math.cos(p.angle * DEG)];
    assert.ok(Math.hypot(back[0] - p.x, back[1] - p.z) < 2e-3);
  }
});

test('per-view scale differences (camera moved) are absorbed', () => {
  const tree = makeTree(240, 2);
  const views = synthScan(tree, viewAngles(3), { noisePx: 1, scales: [1, 1.08, 0.94], offsets: [[0, 0], [15, -10], [-12, 6]] });
  const r = reconstruct(views, { n: 240, heightM: 1.8 });
  const e = errors(r.pixels, truth(tree, 1.8));
  assert.ok(median(e) < 0.025 * 1.8, `median error ${median(e).toFixed(4)} m`);
});

test('tree turned the other way is detected from visibility and un-mirrored', () => {
  const tree = makeTree(300, 4);
  // The tree was really turned "left", but the app was told "right".
  const real = synthScan(tree, viewAngles(3, 'left'), { noisePx: 1 });
  const assumed = viewAngles(3, 'right');
  const views = real.map((v, k) => ({ ...v, angleDeg: assumed[k] }));
  const r = reconstruct(views, { n: 300, heightM: 1.8 });
  assert.equal(r.meta.mirrored, true);
  const e = errors(r.pixels, truth(tree, 1.8));
  assert.ok(median(e) < 0.02 * 1.8, `median error ${median(e).toFixed(4)} m`);
  // and with auto-detection off the result is the mirror image (large error)
  const m = reconstruct(views, { n: 300, heightM: 1.8, handedness: 'keep' });
  assert.ok(median(errors(m.pixels, truth(tree, 1.8))) > 0.05 * 1.8);
});

test('two views are enough', () => {
  const tree = makeTree(200, 9);
  const views = synthScan(tree, [0, 90], { noisePx: 1 });
  const r = reconstruct(views, { n: 200, heightM: 1.8 });
  const gt = truth(tree, 1.8);
  const tri = errors(r.pixels, gt, (p) => p.status === 'tri');
  assert.ok(tri.length > 40 && median(tri) < 0.02 * 1.8, `triangulated median error ${median(tri).toFixed(4)} m`);
  const e = errors(r.pixels, gt);
  // two cameras 90 degrees apart cannot see a quarter of the tree: those pixels are interpolated
  assert.ok(median(e) < 0.05 * 1.8, `median error ${median(e).toFixed(4)} m`);
  assert.throws(() => reconstruct([views[0]], { n: 200 }), /at least 2/);
});

test('pixels hidden from all but one camera, and pixels never seen, are filled along the chain', () => {
  const tree = makeTree(300, 6);
  const missing = new Set([40, 41, 42, 150, 299]);
  const views = synthScan(tree, viewAngles(3), { noisePx: 1, hideBack: -0.05, missing });
  const r = reconstruct(views, { n: 300, heightM: 1.8 });
  const gt = truth(tree, 1.8);
  for (const i of missing) assert.equal(r.pixels[i].status, 'interp');
  assert.ok(r.meta.counts.single > 20, `single-view pixels: ${r.meta.counts.single}`);
  const spacing = r.meta.medianSpacingM;
  const eInterp = errors(r.pixels, gt, (p) => p.status === 'interp');
  assert.ok(Math.max(...eInterp) < 4 * spacing + 0.05, `interpolated max error ${Math.max(...eInterp).toFixed(3)} m (spacing ${spacing})`);
  const eSingle = errors(r.pixels, gt, (p) => p.status === 'single');
  assert.ok(median(eSingle) < 0.06 * 1.8, `single-view median error ${median(eSingle).toFixed(3)} m`);
  const eTri = errors(r.pixels, gt, (p) => p.status === 'tri');
  assert.ok(median(eTri) < 0.02 * 1.8);
});

test('wrong detections are flagged as outliers, auto-fixed, and reversible', () => {
  const tree = makeTree(300, 8);
  const bad = [60, 61, 180, 250];
  const wrong = [new Set(bad), new Set(bad), new Set()];
  const views = synthScan(tree, viewAngles(3), { noisePx: 1, wrong });
  const r = reconstruct(views, { n: 300, heightM: 1.8 });
  const gt = truth(tree, 1.8);
  const handled = bad.filter((i) => r.pixels[i].status !== 'tri' || r.pixels[i].flag === 'outlier');
  assert.ok(handled.length >= 3, `only ${handled.length} of ${bad.length} bad pixels were caught`);
  for (const i of bad) {
    const e = Math.hypot(r.pixels[i].x - gt[i].x, r.pixels[i].y - gt[i].y, r.pixels[i].z - gt[i].z);
    assert.ok(e < 0.25, `pixel ${i} ended ${e.toFixed(3)} m from the truth`);
  }
  const falseFlags = r.pixels.filter((p) => p.flag === 'outlier' && !bad.includes(p.i)).length;
  assert.ok(falseFlags <= 3, `${falseFlags} good pixels were flagged`);
  const flagged = r.pixels.find((p) => p.flag === 'outlier');
  if (flagged) {
    const kept = applyEdits(r, { decisions: { [flagged.i]: 'keep' } });
    assert.equal(kept.pixels[flagged.i].x, flagged.orig.x);
    assert.equal(kept.pixels[flagged.i].flag, 'kept');
  }
});

test('glows (a hidden LED lighting up a branch far off) are dropped before solving; front+back-only LEDs keep their measured position', () => {
  const n = 300; const tree = makeTree(n, 12); const heightM = 1.8;
  const rnd = mulberry32(77);
  // in every view, 12% of the LEDs facing away "glow" 70-150 px above or below where they really are
  const glow = [0, 1, 2, 3].map(() => new Map());
  const views = synthScan(tree, viewAngles(4), { noisePx: 1.2, offsets: [[0, 0], [8, -12], [-6, 9], [4, 5]], scales: [1, 1.04, 0.97, 1.02] }).map((v, k) => ({
    ...v,
    points: v.points.map((p) => {
      const t = tree.pixels[p.i]; const a = viewAngles(4)[k] * DEG;
      const facing = (-t.x * Math.sin(a) + t.z * Math.cos(a)) / (Math.hypot(t.x, t.z) || 1e-6);
      if (facing < 0 && rnd() < 0.12) { const dy = (rnd() < 0.5 ? -1 : 1) * (70 + rnd() * 80); glow[k].set(p.i, dy); return { ...p, y: p.y + dy, conf: 0.8 }; }
      return p;
    }),
  }));
  // front and back only (the two side views missed it): cannot be triangulated, but is measured
  const sideMissed = [33, 150, 222];
  for (const i of sideMissed) { views[1].points[i].conf = 0; views[3].points[i].conf = 0; views[0].points[i].conf = 0.9; views[2].points[i].conf = 0.9; glow[0].delete(i); glow[2].delete(i); }
  const glows = glow.reduce((s, m) => s + m.size, 0);
  const r = reconstruct(views, { n, heightM });
  const hc = r.meta.heightCheck;
  assert.ok(hc && hc.perView.length === 4);
  const dropped = r.pixels.flatMap((p) => [0, 1, 2, 3].filter((k) => (p.glowViews || 0) & (1 << k)).map((view) => ({ i: p.i, view })));
  assert.equal(dropped.length, hc.dropped);
  const caught = dropped.filter((d) => glow[d.view].has(d.i)).length;
  assert.ok(caught >= glows * 0.9, `${caught} of ${glows} glows caught`);
  assert.ok(dropped.length - caught <= n * 0.01, `${dropped.length - caught} good detections dropped`);
  const gt = truth(tree, heightM);
  const affected = [...new Set(glow.flatMap((m) => [...m.keys()]))];
  const withCheck = median(affected.map((i) => errors([r.pixels[i]], gt)[0]));
  const without = reconstruct(views, { n, heightM, heightCheck: false });
  const noCheck = median(affected.map((i) => errors([without.pixels[i]], gt)[0]));
  assert.ok(withCheck < noCheck, `LEDs with a glow: median error ${withCheck.toFixed(3)} m with the check, ${noCheck.toFixed(3)} m without`);
  for (const i of sideMissed) {
    // its left-right position as seen from the front is measured (depth is a guess, as for one view)
    assert.equal(r.pixels[i].status, 'single', `LED ${i} seen from front and back`);
    assert.ok(Math.abs(r.pixels[i].x - gt[i].x) < 0.04, `LED ${i}: x ${r.pixels[i].x.toFixed(3)} vs ${gt[i].x.toFixed(3)} m`);
    assert.ok(Math.abs(r.pixels[i].y - gt[i].y) < 0.04, `LED ${i}: height ${r.pixels[i].y.toFixed(3)} vs ${gt[i].y.toFixed(3)} m`);
  }
  // two views: nothing to compare against, so no check
  assert.equal(reconstruct(views.slice(0, 2), { n, heightM }).meta.heightCheck, null);
});

test('manual overrides, mirroring and CSV export', () => {
  const tree = makeTree(60, 1);
  const r = reconstruct(synthScan(tree, viewAngles(3), {}), { n: 60, heightM: 1.5 });
  const e = applyEdits(r, { overrides: { 5: { x: 0.1, y: 0.5, z: -0.2 } }, mirror: true });
  assert.equal(e.pixels[5].status, 'manual');
  assert.equal(e.pixels[5].z, 0.2);
  // mirroring swaps front and back; left/right as seen from view 1 (measured in its picture) stays
  assert.equal(e.pixels[7].x, r.pixels[7].x);
  assert.equal(e.pixels[7].z, -r.pixels[7].z);
  for (const i of [7, 20, 41]) {
    const d = (((e.pixels[i].angle - (180 - r.pixels[i].angle)) % 360) + 540) % 360 - 180;
    assert.ok(Math.abs(d) < 0.05, `pixel ${i}: angle ${r.pixels[i].angle} -> ${e.pixels[i].angle}`);
  }
  // the mirrored map is the true tree again when the views were turned the other way than assumed
  const real = synthScan(tree, viewAngles(3, 'left'), {});
  const wrongWay = reconstruct(real.map((v, k) => ({ ...v, angleDeg: viewAngles(3, 'right')[k] })), { n: 60, heightM: 1.5, handedness: 'keep' });
  const fixed = applyEdits(wrongWay, { mirror: true });
  const gt = truth(tree, 1.5);
  assert.ok(median(errors(fixed.pixels, gt)) < 0.06, `mirrored map error ${median(errors(fixed.pixels, gt)).toFixed(3)} m`);
  assert.ok(median(errors(wrongWay.pixels, gt)) > 0.1, 'before mirroring it is clearly wrong');
  const csv = pixelsToCsv(e.pixels).trim().split('\n');
  assert.equal(csv.length, 61);
  assert.equal(csv[0].split(',').length, csv[1].split(',').length);
  const a = assumedSpiral(100, 2);
  assert.equal(a.pixels.length, 100);
  assert.ok(a.meta.assumed);
});
