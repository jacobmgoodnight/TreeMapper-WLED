// Layout generators, compositor blend math, DDP packet format, blob detection, palettes, power limiter.
import test from 'node:test';
import { recommendScanView } from '../shared/viewguide.js';

test('follow-up prefers a saved view with nearby LEDs and a useful second angle', () => {
  const scanned = (angleDeg, missed) => ({
    angleDeg, finishedAt: '2026-12-10',
    points: Array.from({ length: 24 }, (_, i) => ({ i, conf: missed.includes(i) ? 0 : 1 })),
  });
  const pixels = [
    { i: 5, status: 'single', height: 0.82 },
    { i: 7, status: 'interp', height: 0.88 },
    { i: 9, status: 'manual', height: 0.9 },
  ];
  const views = [scanned(0, [7]), scanned(90, [5, 7, 9]), scanned(180, [5])];
  assert.deepEqual(recommendScanView(pixels, views, 0.35), {
    view: 1, angle: 90, indices: [5, 7], region: 'top',
  });
  assert.equal(recommendScanView(pixels.slice(0, 1), [views[0], null, views[2]], 0.35), null);
});
import assert from 'node:assert/strict';
import { buildLayouts, validateLedmap, ledmapJson, frontGrid, cylinderGrid, orderHeight, orderAngle, orderSpiral, spiralCoord, bestSeam, inverseMap, viewerCoords, ledmapFileName, suggestGridSize, spanRadius } from '../shared/layouts.js';
import { blend, mixChannel, maskValue, Compositor, defaultLayer, starterScenes, BLEND_MODES } from '../shared/compositor.js';
import { EFFECTS, prepareGeometry, viewerFrame, effectList } from '../shared/effects.js';
import { buildLut, samplePal, parsePalettes, FALLBACK_PALETTES } from '../shared/palette.js';
import { finishFrame } from '../shared/power.js';
import { detectBlob } from '../shared/detect.js';
import { renderSimFrame } from '../shared/simcam.js';
import { textColumns, sprite, SPRITE_NAMES } from '../shared/font.js';
import { ddpPackets, parseDdp, nextSeq, drgbPacket, dnrgbPackets, udpExitPacket, DDP_MAX_DATA } from '../server/ddp.js';
import { assumedSpiral, derive } from '../shared/recon.js';
import { scanEntries, appendEntries, removeEntries } from '../server/presets.js';
import { makeTree } from '../server/simulator/tree.js';

function treePixels(n = 300, heightM = 1.8) {
  const t = makeTree(n, 3);
  const ys = t.pixels.map((p) => p.y); const ymin = Math.min(...ys); const span = Math.max(...ys) - ymin;
  const px = t.pixels.map((p, i) => ({ i, x: (p.x * heightM) / span, y: ((p.y - ymin) / span) * heightM, z: (p.z * heightM) / span, status: 'tri', conf: 1 }));
  return derive(px, heightM);
}

// ---------------- layouts ----------------
test('1D layouts are permutations of all pixels, in the promised order', () => {
  const px = treePixels(300);
  const { layouts } = buildLayouts(px, {});
  const byId = Object.fromEntries(layouts.map((l) => [l.id, l]));
  assert.equal(byId.L0.map, null);
  assert.equal(byId.L0.slot, null, 'Native must not use a ledmap');
  for (const id of ['L1', 'L2', 'L3', 'L6']) {
    const l = byId[id];
    assert.equal(l.map.length, 300);
    assert.deepEqual([...l.map].sort((a, b) => a - b), px.map((p) => p.i));
    assert.ok(validateLedmap(l.map, 300, { expectLength: 300 }).ok);
    assert.ok(l.valid);
  }
  const h = byId.L1.map.map((i) => px[i].height);
  for (let k = 1; k < h.length; k++) assert.ok(h[k] >= h[k - 1]);
  const start = byId.L2.params.startAngle;
  const a = byId.L2.map.map((i) => (px[i].angle - start + 360) % 360);
  for (let k = 1; k < a.length; k++) assert.ok(a[k] >= a[k - 1]);
  assert.deepEqual(layouts.filter((l) => l.slot != null).map((l) => l.slot), [1, 2, 3, 4, 5, 6]);
  assert.ok(layouts.every((l) => l.slot !== 0), 'ledmap.json (slot 0) is never used');
});

test('spiral layout climbs evenly: height rises with position, each turn sweeps the angle once', () => {
  const px = treePixels(300);
  const turns = 8;
  const order = orderSpiral(px, turns);
  const q = Math.floor(order.length / 4);
  const mean = (arr) => arr.reduce((s, i) => s + px[i].height, 0) / arr.length;
  const quarters = [0, 1, 2, 3].map((k) => mean(order.slice(k * q, (k + 1) * q)));
  for (let k = 1; k < 4; k++) assert.ok(quarters[k] > quarters[k - 1]);
  assert.ok(Math.abs(spiralCoord(0.5, 0.1, turns) - spiralCoord(0.5, 359.9, turns)) < 0.01, 'a spiral is continuous across the seam');
  assert.ok(Math.abs(spiralCoord(0.5, 180, turns) - spiralCoord(0.5 + 1 / turns, 180, turns) + 1 / (turns + 1)) < 1e-9, 'one turn higher = one turn further');
});

test('2D layouts: WLED format, -1 gaps, no pixel twice, correct size', () => {
  const px = treePixels(300);
  const { layouts } = buildLayouts(px, { gridW: 32, gridH: 64, cylW: 32, cylH: 64 });
  for (const id of ['L4', 'L5']) {
    const l = layouts.find((x) => x.id === id);
    assert.equal(l.map.length, 32 * 64);
    const v = validateLedmap(l.map, 300, { expectLength: 2048, allowGaps: true });
    assert.ok(v.ok, v.errors.join('; '));
    assert.ok(l.map.includes(-1));
    assert.equal(l.map.filter((x) => x >= 0).length, l.stats.placed);
    const json = ledmapJson(l);
    assert.ok(json.includes('"map":['), 'compact "map":[ so WLED\'s parser finds it');
    assert.ok(!/\s/.test(json.replace(/"n":"[^"]*"/, '')));
    const parsed = JSON.parse(json);
    assert.deepEqual(Object.keys(parsed), ['n', 'map']);
    assert.deepEqual(parsed.map, l.map);
    assert.equal(l.file, ledmapFileName(l.slot));
  }
  const cyl = layouts.find((x) => x.id === 'L5');
  assert.equal(cyl.stats.placed + cyl.stats.dropped.length, 300, 'every pixel is placed or reported');
  assert.ok(cyl.stats.placed >= 295);
});

test('front layout: rows follow height, columns follow the viewer, back pixels hidden or mirrored', () => {
  const px = treePixels(300);
  const hide = frontGrid(px, { w: 32, h: 64, viewerAngle: 30, backMode: 'hide' });
  const mirror = frontGrid(px, { w: 32, h: 64, viewerAngle: 30, backMode: 'mirror' });
  assert.ok(hide.hidden.length > 80 && hide.hidden.length < 220);
  for (const i of hide.hidden) assert.ok(viewerCoords(px[i], 30).vz < 0);
  assert.ok(!hide.map.some((v) => hide.hidden.includes(v)));
  assert.ok(mirror.placed > hide.placed);
  assert.equal(mirror.hidden.length, 0);
  const R = spanRadius(px);
  hide.map.forEach((phys, cell) => {
    if (phys < 0) return;
    const row = Math.floor(cell / 32); const col = cell % 32;
    const want = { row: (1 - px[phys].height) * 64, col: Math.min(31.5, Math.max(0.5, ((viewerCoords(px[phys], 30).vx / R + 1) / 2) * 32)) };
    assert.ok(Math.abs(row + 0.5 - want.row) <= 3.2 && Math.abs(col + 0.5 - want.col) <= 3.2, `pixel ${phys} landed far from its projection`);
  });
  const top = hide.map.findIndex((v) => v >= 0);
  assert.ok(px[hide.map[top]].height > 0.8, 'row 0 is the top of the tree');
  // one stray pixel far from the trunk goes to the edge instead of squeezing the tree into the middle
  const stray = px.map((p) => (p.i === 5 ? { ...p, x: p.x * 3, z: p.z * 3, radius: p.radius * 3 } : p));
  const cols = (g) => { const c = new Set(); g.map.forEach((v, k) => { if (v >= 0) c.add(k % 32); }); return c.size; };
  assert.ok(cols(frontGrid(stray, { w: 32, h: 64, viewerAngle: 30 })) >= cols(hide) - 2, 'columns still used across the width');
});

test('cylinder layout: seam position rotates the unwrap and wraps around', () => {
  const px = treePixels(300);
  const a = cylinderGrid(px, { w: 32, h: 16, seamAngle: 180 });
  const b = cylinderGrid(px, { w: 32, h: 16, seamAngle: 0 });
  const colOf = (g, phys) => g.map.indexOf(phys) % 32;
  let shifted = 0; let total = 0;
  for (const p of px) {
    if (a.map.indexOf(p.i) < 0 || b.map.indexOf(p.i) < 0) continue;
    total++;
    const d = (colOf(a, p.i) - colOf(b, p.i) + 32) % 32;
    if (d >= 14 && d <= 18) shifted++;
  }
  assert.ok(shifted / total > 0.9, 'moving the seam by 180 degrees shifts columns by half the width');
  // a pixel just before the seam and one just after it are at opposite edges
  const near = px.filter((p) => Math.abs(((p.angle - 180 + 540) % 360) - 180) < 4);
  for (const p of near) { const c = colOf(a, p.i); if (c >= 0) assert.ok(c <= 2 || c >= 29, `column ${c} for a pixel at the seam`); }
  // crowded cells spill sideways across the seam instead of being dropped
  const crowd = Array.from({ length: 6 }, (_, i) => ({ i, x: 0, y: 0.5, z: -1, height: 0.5, angle: 180.5, radius: 1, conf: 1 }));
  const g = cylinderGrid(crowd, { w: 8, h: 1, seamAngle: 180 });
  assert.equal(g.placed, 6, 'every pixel finds the nearest free cell (nothing dropped while there is room)');
  assert.ok(g.map[7] >= 0 || g.map[6] >= 0, 'used a cell on the other side of the seam');
  const full = cylinderGrid([...crowd, ...crowd.map((p) => ({ ...p, i: p.i + 6 }))], { w: 8, h: 1, seamAngle: 180 });
  assert.equal(full.placed, 8); assert.equal(full.dropped.length, 4, 'only a full grid drops pixels');
  const seam = bestSeam(px, 180);
  assert.ok(Math.abs(((seam - 180 + 540) % 360) - 180) <= 50);
});

test('grid size fitted to the tree: ~3 cells per front LED, tree proportions, nothing dropped', () => {
  const px = treePixels(300);
  const s = suggestGridSize(px, { viewerAngle: 0 });
  assert.ok(s.front > 100 && s.front < 220, `front ${s.front}`);
  assert.ok(s.h > s.w, 'a tree is taller than wide');
  const cells = s.w * s.h;
  assert.ok(cells >= Math.max(s.front * 3, 300 * 2) * 0.85 && cells <= Math.max(s.front * 3.2, 600) * 1.2, `${s.w} x ${s.h} for ${s.front} front LEDs`);
  const { layouts } = buildLayouts(px, { gridW: s.w, gridH: s.h, cylW: s.w, cylH: s.h });
  for (const id of ['L4', 'L5']) {
    const l = layouts.find((x) => x.id === id);
    assert.equal(l.stats.dropped.length, 0, `${id} drops nothing`);
    assert.ok(l.valid, l.errors.join('; '));
  }
  assert.equal(layouts.find((x) => x.id === 'L5').stats.placed, 300);
});

test('ledmap validation catches broken maps', () => {
  assert.ok(!validateLedmap([0, 1, 1], 3, { expectLength: 3 }).ok);
  assert.ok(!validateLedmap([0, 1], 3, { expectLength: 3 }).ok);
  assert.ok(!validateLedmap([0, 1, 5], 3, { expectLength: 3 }).ok);
  assert.ok(!validateLedmap([0, -1, 2], 3, { expectLength: 3 }).ok);
  assert.ok(validateLedmap([0, -1, 2, -1], 3, { expectLength: 4, allowGaps: true }).ok);
  assert.ok(!validateLedmap([0, 1.5, 2], 3, {}).ok);
  assert.deepEqual([...inverseMap([2, -1, 0], 3)], [2, -1, 0]);
  assert.deepEqual(orderHeight(treePixels(10)).length, 10);
  assert.deepEqual(orderAngle(treePixels(10), 90).length, 10);
});

// ---------------- compositor ----------------
test('blend modes', () => {
  assert.equal(blend('normal', 0.2, 0.7), 0.7);
  assert.ok(Math.abs(blend('add', 0.2, 0.7) - 0.9) < 1e-12);
  assert.equal(blend('add', 0.6, 0.7), 1);
  assert.ok(Math.abs(blend('screen', 0.5, 0.5) - 0.75) < 1e-12);
  assert.ok(Math.abs(blend('screen', 0, 0.3) - 0.3) < 1e-12);
  assert.ok(Math.abs(blend('multiply', 0.5, 0.4) - 0.2) < 1e-12);
  assert.equal(blend('multiply', 1, 0.4), 0.4);
  assert.equal(blend('max', 0.2, 0.7), 0.7);
  assert.equal(blend('max', 0.9, 0.7), 0.9);
  assert.deepEqual(BLEND_MODES, ['normal', 'add', 'screen', 'multiply', 'max']);
  // opacity mixes between "underneath" and the blended result
  assert.ok(Math.abs(mixChannel('normal', 0.2, 1, 0.5) - 0.6) < 1e-12);
  assert.equal(mixChannel('add', 0.2, 0.5, 0), 0.2);
  assert.ok(Math.abs(mixChannel('multiply', 0.8, 0.5, 0.5) - 0.6) < 1e-12);
});

function miniGeometry() {
  // four pixels: front, right, back, left of the trunk, at increasing heights
  const px = [
    { i: 0, x: 0, y: 0.0, z: 0.3 }, { i: 1, x: 0.3, y: 0.6, z: 0 }, { i: 2, x: 0, y: 1.2, z: -0.3 }, { i: 3, x: -0.3, y: 1.8, z: 0 },
  ].map((p) => ({ ...p, status: 'tri' }));
  derive(px, 1.8);
  return prepareGeometry(px, 1.8);
}

test('layer stack: opacity, blend, masks and viewer direction', () => {
  const G = miniGeometry();
  const comp = new Compositor(G, FALLBACK_PALETTES, { viewerAngle: 0 });
  const solid = (rgb, over = {}) => ({ ...defaultLayer('solid'), colors: [rgb, [0, 0, 0], [0, 0, 0]], ...over });
  const out = new Float32Array(12);
  comp.setScene({ id: 's', layers: [solid([255, 0, 0], { id: 'a' }), solid([0, 0, 255], { id: 'b', opacity: 0.5 })] });
  comp.render(0.03, out);
  assert.deepEqual([...out.slice(0, 3)].map((v) => +v.toFixed(3)), [0.5, 0, 0.5]);
  comp.setScene({ id: 's', layers: [solid([255, 0, 0], { id: 'a' }), solid([0, 0, 255], { id: 'b', blend: 'add' })] });
  comp.render(0.03, out);
  assert.deepEqual([...out.slice(0, 3)], [1, 0, 1]);
  comp.setScene({ id: 's', layers: [solid([255, 0, 0], { id: 'a' }), solid([0, 0, 255], { id: 'b', blend: 'multiply' })] });
  comp.render(0.03, out);
  assert.deepEqual([...out.slice(0, 3)], [0, 0, 0]);
  // front mask: blue only on the viewer's side, red stays on the back
  comp.setScene({ id: 's', layers: [solid([255, 0, 0], { id: 'a' }), solid([0, 0, 255], { id: 'b', mask: { type: 'front', a: 0, feather: 0.05 } })] });
  comp.render(0.03, out);
  assert.deepEqual([...out.slice(0, 3)], [0, 0, 1], 'pixel 0 faces the viewer');
  assert.deepEqual([...out.slice(6, 9)], [1, 0, 0], 'pixel 2 is on the back');
  comp.setViewer(180);
  comp.render(0.03, out);
  assert.deepEqual([...out.slice(0, 3)], [1, 0, 0], 'after walking round the tree pixel 0 is the back');
  assert.deepEqual([...out.slice(6, 9)], [0, 0, 1]);
  // height band
  comp.setScene({ id: 's', layers: [solid([0, 255, 0], { id: 'c', mask: { type: 'band', a: 0.2, b: 0.8, feather: 0.01 } })] });
  comp.render(0.03, out);
  assert.deepEqual([out[1], out[4], out[7], out[10]].map((v) => Math.round(v)), [0, 1, 1, 0]);
  // disabled layers and invert
  comp.setScene({ id: 's', layers: [solid([0, 255, 0], { id: 'c', enabled: false })] });
  comp.render(0.03, out);
  assert.equal(out.reduce((a, b) => a + b, 0), 0);
  const V = viewerFrame(G, 0);
  assert.equal(maskValue({ type: 'above', a: 0.5, feather: 0.01, invert: true }, 3, G, V), 0);
  assert.equal(maskValue({ type: 'sector', a: 0, b: 60, feather: 0.01 }, 0, G, V), 1);
  assert.equal(maskValue({ type: 'sector', a: 0, b: 60, feather: 0.01 }, 2, G, V), 0);
});

test('every effect renders finite colours in 0..1 for every pixel, and starter scenes are valid', () => {
  const px = assumedSpiral(150, 1.8).pixels;
  const G = prepareGeometry(px, 1.8);
  const out = new Float32Array(G.n * 3);
  for (const fx of effectList()) {
    // interactive effects (wand, painting) need someone to point or paint
    const input = { wand: { x: 0, y: 0.5, on: true, burst: 1, color: null }, paint: new Float32Array(G.n * 3).fill(0.5) };
    const comp = new Compositor(G, FALLBACK_PALETTES, { viewerAngle: 20, input });
    for (const variant of [{ live: true }, { order: 'spiral', domain: 'cylinder', live: true }]) {
      comp.setScene({ id: 'x', layers: [{ ...defaultLayer(fx.id), id: `v${JSON.stringify(variant)}`, params: { ...defaultLayer(fx.id).params, ...variant } }] });
      let lit = 0;
      for (let k = 0; k < 40; k++) {
        comp.render(1 / 30, out);
        for (let i = 0; i < out.length; i++) { assert.ok(Number.isFinite(out[i]) && out[i] >= 0 && out[i] <= 1.0001, `${fx.id} produced ${out[i]}`); if (out[i] > 0.02) lit++; }
      }
      assert.ok(lit > 0, `${fx.id} never lit a pixel`);
    }
  }
  for (const s of starterScenes()) for (const l of s.layers) assert.ok(EFFECTS[l.effect], `scene ${s.id} uses unknown effect ${l.effect}`);
  assert.equal(textColumns('Hi').length, 12);
  assert.equal(textColumns('I')[2], 0x7f, 'the stem of the letter I');
  for (const n of SPRITE_NAMES) { const s = sprite(n); assert.equal(s.rgb.length, s.w * s.h * 3); }
});

test('palettes: WLED palx parsing and cyclic lookup', () => {
  const names = ['Default', '* Random Cycle', '* Color 1', '* Colors 1&2'];
  const palx = { 0: [[0, 255, 0, 0], [255, 0, 0, 255]], 1: ['r', 'r', 'r', 'r'], 2: ['c1'], 3: ['c1', 'c1', 'c2', 'c2'] };
  const list = parsePalettes(names, palx);
  assert.equal(list.length, 4);
  const lut = buildLut(list[2].def, [[10, 200, 30], [0, 0, 0], [0, 0, 0]]);
  const c = [0, 0, 0];
  samplePal(lut, 0.37, c);
  assert.deepEqual(c.map((v) => Math.round(v * 255)), [10, 200, 30]);
  const grad = buildLut(list[0].def);
  samplePal(grad, 0, c);
  assert.ok(c[0] > 0.95 && c[2] < 0.05);
  samplePal(grad, 0.5, c);
  assert.ok(Math.abs(c[0] - c[2]) < 0.1);
  samplePal(grad, 1.25, c);
  const d = [0, 0, 0];
  samplePal(grad, 0.25, d);
  assert.deepEqual(c, d, 'wraps');
});

test('brightness cap and current limiter', () => {
  const frame = new Float32Array(300 * 3).fill(1);
  const out = new Uint8Array(900);
  let r = finishFrame(frame, out, { brightness: 1, brightnessCap: 1, gamma: 1, maxCurrentmA: 0, mAPerPixel: 60 });
  assert.equal(out[0], 255);
  assert.ok(Math.abs(r.mA - (300 + 300 * 60)) < 1);
  r = finishFrame(frame, out, { brightness: 1, brightnessCap: 0.5, gamma: 1, maxCurrentmA: 0, mAPerPixel: 60 });
  assert.ok(out[0] >= 127 && out[0] <= 128, 'cap wins over the brightness setting');
  r = finishFrame(frame, out, { brightness: 1, brightnessCap: 1, gamma: 1, maxCurrentmA: 3000, mAPerPixel: 60 });
  assert.ok(r.limited && r.mA <= 3000.5);
  assert.ok(out[0] < 50 && out[0] > 30);
  r = finishFrame(frame, out, { brightness: 1, brightnessCap: 1, gamma: 2.2, maxCurrentmA: 0, deviceBri: 128, mAPerPixel: 60 });
  assert.ok(r.mA < 300 + 300 * 60 * 0.51);
  const half = new Float32Array(3).fill(0.5);
  finishFrame(half, out.subarray(0, 3), { gamma: 2.2 });
  assert.ok(out[0] > 50 && out[0] < 60, 'gamma 2.2 of 0.5 is about 55');
});

// ---------------- DDP ----------------
test('DDP packet format', () => {
  const rgb = new Uint8Array(300 * 3).map((_, i) => i & 255);
  const [p] = ddpPackets(rgb, 5);
  assert.equal(p.length, 10 + 900);
  assert.equal(p[0], 0x41, 'version 1 + PUSH');
  assert.equal(p[1], 5, 'sequence');
  assert.equal(p[2], 0x0b, 'RGB, 8 bit');
  assert.equal(p[3], 1, 'default output id');
  assert.equal(p.readUInt32BE(4), 0, 'offset');
  assert.equal(p.readUInt16BE(8), 900, 'length');
  assert.deepEqual([...p.subarray(10, 16)], [0, 1, 2, 3, 4, 5]);
  const parsed = parseDdp(p);
  assert.ok(parsed.push);
  assert.equal(parsed.length, 900);
  assert.deepEqual([...parsed.data], [...rgb]);
});

test('DDP splits large frames, PUSH only on the last packet, sequence wraps 15 -> 1', () => {
  const rgb = new Uint8Array(1000 * 3).fill(7);
  const packets = ddpPackets(rgb, 14);
  assert.equal(packets.length, 3);
  assert.deepEqual(packets.map((p) => p[0]), [0x40, 0x40, 0x41]);
  assert.deepEqual(packets.map((p) => p[1]), [14, 15, 1]);
  assert.deepEqual(packets.map((p) => p.readUInt32BE(4)), [0, DDP_MAX_DATA, DDP_MAX_DATA * 2]);
  assert.deepEqual(packets.map((p) => p.readUInt16BE(8)), [1440, 1440, 120]);
  assert.equal(packets.reduce((s, p) => s + p.length - 10, 0), 3000);
  assert.equal(nextSeq(15), 1);
  assert.equal(nextSeq(1), 2);
  assert.equal(parseDdp(Buffer.from([0, 1, 2])), null);
});

test('WLED UDP realtime packets', () => {
  const rgb = new Uint8Array([1, 2, 3, 4, 5, 6]);
  assert.deepEqual([...drgbPacket(rgb, 2)], [2, 2, 1, 2, 3, 4, 5, 6]);
  const big = dnrgbPackets(new Uint8Array(600 * 3), 3);
  assert.equal(big.length, 2);
  assert.deepEqual([big[0][0], big[0][1], big[0].readUInt16BE(2), big[1].readUInt16BE(2)], [4, 3, 0, 489]);
  assert.equal(big[1].length, 4 + 111 * 3);
  assert.deepEqual([...udpExitPacket()], [2, 0]);
});

// ---------------- detection ----------------
test('blob detection finds the lit pixel with subpixel accuracy and ignores a dim reflection', () => {
  const w = 480; const h = 640;
  const dark = renderSimFrame([], w, h, { seed: 1 });
  const led = { u: 0.3127, v: 0.6211, r: 255, g: 255, b: 255, vis: 1 };
  const ghost = { u: 0.7, v: 0.2, r: 255, g: 255, b: 255, vis: 0.25 };
  const lit = renderSimFrame([led, ghost], w, h, { seed: 2 });
  const r = detectBlob(dark, lit, w, h);
  assert.ok(Math.abs(r.x - led.u * w) < 0.6, `x ${r.x} vs ${led.u * w}`);
  assert.ok(Math.abs(r.y - led.v * h) < 0.6, `y ${r.y} vs ${led.v * h}`);
  assert.ok(r.conf > 0.6, `confidence ${r.conf}`);
  const none = detectBlob(dark, renderSimFrame([], w, h, { seed: 5 }), w, h);
  assert.ok(none.conf < 0.1, `noise-only confidence ${none.conf}`);
  const faint = detectBlob(dark, renderSimFrame([{ ...led, vis: 0.12 }], w, h, { seed: 6 }), w, h);
  assert.ok(faint.conf < r.conf);
  const twin = detectBlob(dark, renderSimFrame([led, { ...ghost, vis: 1 }], w, h, { seed: 7 }), w, h);
  assert.ok(twin.conf < r.conf * 0.6, 'two equally bright blobs are ambiguous');
});

// ---------------- presets.json text editing ----------------
test('presets.json is edited as text: existing bytes are preserved, entries are found despite padding and tricky strings', () => {
  const text = '{"0":{},"1":{"n":"Odd } name \\" {","seg":[{"id":0,"col":[[1,2,3]]},{"stop":0}]}        ,"23":{"playlist":{"ps":[1,2],"dur":[10,10]},"on":true,"n":"Xmas"},"7":{"n":"x"}     }';
  const e = scanEntries(text);
  assert.deepEqual(e.map((x) => x.id), ['0', '1', '23', '7']);
  for (const x of e) assert.doesNotThrow(() => JSON.parse(text.slice(text.indexOf(':', x.start) + 1, x.end + 1)));
  const added = appendEntries(text, [{ id: 100, json: { n: 'TM a', ledmap: 1 } }, { id: 101, json: { n: 'TM b' } }]);
  assert.ok(added.startsWith(text.replace(/\s*}\s*$/, '')), 'everything that was there is still there, byte for byte');
  const parsed = JSON.parse(added);
  assert.deepEqual(parsed[100], { n: 'TM a', ledmap: 1 });
  assert.deepEqual(parsed[1], JSON.parse(text)[1]);
  const removed = removeEntries(added, [100, 101]);
  assert.deepEqual(JSON.parse(removed), JSON.parse(text));
  assert.ok(removed.includes('}        ,"23"'), 'padding untouched');
  assert.deepEqual(Object.keys(JSON.parse(removeEntries(text, [1]))), ['0', '7', '23']);
  assert.deepEqual(JSON.parse(removeEntries(text, [0, 1, 23, 7])), {});
  assert.deepEqual(JSON.parse(appendEntries('', [{ id: 5, json: { n: 'a' } }])), { 0: {}, 5: { n: 'a' } });
  assert.deepEqual(JSON.parse(appendEntries('{}', [{ id: 5, json: { n: 'a' } }])), { 5: { n: 'a' } });
});
