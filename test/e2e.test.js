// The whole pipeline without hardware: simulated WLED + simulated camera, driven through the same
// HTTP API the phone uses. Scan -> reconstruct -> layouts -> upload -> preset show -> layers -> realtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../server/store.js';
import { createApp, createContext } from '../server/app.js';
import { viewAngles } from '../shared/recon.js';
import { renderSimFrame } from '../shared/simcam.js';
import { detectBlob } from '../shared/detect.js';
import { median } from '../shared/util.js';
import { framePlan, lumaDiff, decodeCoded, followUpList, litIndices } from '../shared/codescan.js';

const N = 150;
const W = 300; const H = 400;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'treemapper-test-'));
store.setDataDir(tmp);
store.setDocsDir(path.join(tmp, 'docs'));
store.saveConfig({ ...structuredClone(store.DEFAULT_CONFIG), pixelCount: N, treeHeightM: 1.8, views: 3 });

let ctx; let server; let base;
const api = async (method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, body: j };
};
const ok = async (method, url, body) => { const r = await api(method, url, body); assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const physLit = () => { const p = ctx.sim.physical(); const out = []; for (let i = 0; i < N; i++) if (p[i * 3] + p[i * 3 + 1] + p[i * 3 + 2] > 0) out.push(i); return out; };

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

test('connection test and simulated controller identity', async () => {
  const t = await ok('POST', '/api/wled/test');
  assert.equal(t.leds, N);
  assert.ok(t.simulated);
  const lists = await ok('GET', '/api/wled/lists');
  assert.ok(lists.effects.length > 150 && lists.palettes.length > 60);
  assert.equal(lists.effects.find((e) => e.id === 9).name, 'Rainbow');
});

test('Phase 0 capability tests run, restore the state and leave no files behind', async () => {
  const before = await (await fetch(`http://${ctx.sim.host}/json/state`)).json();
  const presetsBefore = ctx.sim.files.get('presets.json');
  await ok('POST', '/api/caps/run', { probeSlots: true });
  let run;
  for (let k = 0; k < 400; k++) { await sleep(250); run = (await ok('GET', '/api/caps')).run; if (!run.running) break; }
  assert.equal(run.error, null);
  const { results } = await ok('GET', '/api/caps');
  assert.deepEqual(results.errors, []);
  assert.ok(results.ledmaps.switchOk && results.ledmaps.deleteWorks);
  assert.equal(results.ledmaps.preset, undefined, 'the capability test must not write presets');
  assert.ok(results.ledmaps.slotProbe.highestAccepted >= 9);
  assert.ok(results.segments.topCoversBottom && results.segments.opacityBlends && results.segments.modes.add && results.segments.interleaveOk);
  assert.ok(results.realtime.ddp.ok && results.realtime.udp.ok && results.realtime.ddp.returnsToPrevious);
  assert.ok(results.realtime.ddp.returnAfterStopMs > 1500 && results.realtime.ddp.returnAfterStopMs < 4500);
  assert.equal(results.strategies.C_realtime.protocol, 'ddp');
  assert.equal(results.strategies.B_segmentLayering.level, 'blend');
  assert.ok(results.restored);
  const after = await (await fetch(`http://${ctx.sim.host}/json/state`)).json();
  assert.deepEqual(after.seg, before.seg);
  assert.equal(after.bri, before.bri);
  assert.equal(after.ledmap, 0);
  assert.deepEqual([...ctx.sim.files.keys()].filter((f) => f.startsWith('ledmap')), []);
  assert.equal(ctx.sim.files.get('presets.json'), presetsBefore, 'presets.json is byte-identical after the capability test');
  const v = await ok('POST', '/api/caps/visual/start', { kind: 'ledmap-order' });
  assert.equal(v.auto, 'end');
  assert.ok(fs.readFileSync(path.join(tmp, 'docs', 'wled-capabilities.md'), 'utf8').includes('simulator'));
});

test('scan three views with the simulated camera, reconstruct, compare with the simulated tree', async () => {
  const angles = viewAngles(3, 'right');
  const begin = await ok('POST', '/api/scan/begin');
  assert.equal(begin.method, 'ddp');
  for (let k = 0; k < 3; k++) {
    await ok('POST', '/api/scan/pixel', { i: -1 });
    const dark = renderSimFrame((await ok('GET', `/api/sim/camera?angle=${angles[k]}`)).leds, W, H, { seed: k + 1 });
    const points = [];
    for (let i = 0; i < N; i++) {
      await ok('POST', '/api/scan/pixel', { i });
      if (k === 0 && i === 7) assert.deepEqual(physLit(), [7], 'exactly one pixel is lit');
      const leds = (await ok('GET', `/api/sim/camera?angle=${angles[k]}`)).leds;
      const r = detectBlob(dark, renderSimFrame(leds, W, H, { seed: 1000 + k * 500 + i }), W, H);
      points.push({ i, x: +r.x.toFixed(2), y: +r.y.toFixed(2), conf: +r.conf.toFixed(3), peak: Math.round(r.peak) });
    }
    await ok('PUT', `/api/scans/${k}`, { angleDeg: angles[k], w: W, h: H, points, finishedAt: new Date().toISOString() });
  }
  await ok('POST', '/api/scan/end');
  assert.deepEqual(physLit().length > 100, true, 'the previous effect is back after the scan');

  const res = await ok('POST', '/api/reconstruct', { resetEdits: true });
  assert.equal(res.pixels.length, N);
  assert.ok(res.meta.counts.tri > N * 0.4, `only ${res.meta.counts.tri} triangulated`);
  assert.equal(res.meta.mirrored, false);
  const t = ctx.sim.tree.pixels;
  const ys = t.map((p) => p.y); const ymin = Math.min(...ys); const k = 1.8 / (Math.max(...ys) - ymin);
  const err = res.pixels.map((p) => Math.hypot(p.x - t[p.i].x * k, p.y - (t[p.i].y - ymin) * k, p.z - t[p.i].z * k));
  const tri = res.pixels.filter((p) => p.status === 'tri').map((p) => err[p.i]);
  assert.ok(median(tri) < 0.035 * 1.8, `triangulated median error ${median(tri).toFixed(3)} m`);
  assert.ok(median(err) < 0.06 * 1.8, `overall median error ${median(err).toFixed(3)} m`);
  assert.ok(fs.existsSync(path.join(tmp, 'pixels.json')) && fs.existsSync(path.join(tmp, 'pixels.csv')));
  assert.equal(fs.readFileSync(path.join(tmp, 'pixels.csv'), 'utf8').trim().split('\n').length, N + 1);

  // review edits survive a re-run of the reconstruction
  await ok('POST', '/api/pixels/edit', { overrides: { 3: { x: 0.11, y: 0.22, z: 0.33 } } });
  const again = await ok('POST', '/api/reconstruct', {});
  assert.equal(again.pixels[3].status, 'manual');
  await ok('POST', '/api/pixels/edit', { overrides: { 3: null } });
});

test('fast scan: coded frames through the API, follow-up for overlapped LEDs, 4 views, accurate map', async () => {
  await ok('POST', '/api/config', { views: 4 });
  const angles = viewAngles(4, 'right');
  const turnedBy = [0, 6, -5, 4]; // the tree was not turned exactly as planned
  await ok('POST', '/api/scan/begin');
  // the pattern endpoint lights exactly the LEDs whose code bit matches, dimmed to stay within the current limit
  const lit = await ok('POST', '/api/scan/pattern', { kind: 'code', bit: 0, phase: 1 });
  assert.deepEqual(physLit(), litIndices({ kind: 'code', bit: 0, phase: 1 }, N));
  assert.equal(lit.on, physLit().length);
  assert.ok(lit.level < 255 || lit.on * 55 < 3200);
  let timeFrames = 0; let timeSingles = 0;
  for (let k = 0; k < 4; k++) {
    const angle = angles[k] + turnedBy[k];
    const grab = async (seed) => renderSimFrame((await ok('GET', `/api/sim/camera?angle=${angle}`)).leds, W, H, { seed });
    let dark = null; const lumas = [];
    for (const [f, spec] of framePlan(N).entries()) {
      await ok('POST', '/api/scan/pattern', spec);
      const img = await grab(5000 + k * 100 + f);
      timeFrames++;
      if (f === 0) dark = img; else lumas.push(lumaDiff(dark, img, W, H));
    }
    const pairs = []; for (let b = 0; b < lumas.length; b += 2) pairs.push([lumas[b], lumas[b + 1]]);
    const res = decodeCoded(pairs, W, H, N);
    const goodSet = new Set(res.points.filter((p) => p.conf >= 0.35).map((p) => p.i));
    const points = res.points.filter((p) => p.conf >= 0.35);
    const missed = [...res.unresolved, ...res.points.filter((p) => p.conf < 0.35).map((p) => p.i)];
    const todo = followUpList(missed, goodSet, 2);
    await ok('POST', '/api/scan/pattern', { kind: 'none' });
    const dk = await grab(9000 + k);
    for (const i of todo) {
      await ok('POST', '/api/scan/pixel', { i });
      const r = detectBlob(dk, await grab(9100 + k * 1000 + i), W, H);
      timeSingles++;
      points.push({ i, x: r.x, y: r.y, conf: +r.conf.toFixed(3) });
    }
    assert.ok(res.points.length > N * 0.25, `view ${k + 1}: only ${res.points.length} LEDs decoded`);
    assert.ok(todo.length < N * 0.45, `view ${k + 1}: ${todo.length} LEDs needed one at a time`);
    await ok('PUT', `/api/scans/${k}`, { angleDeg: angles[k], w: W, h: H, points, mode: 'fast', finishedAt: new Date().toISOString() });
  }
  await ok('POST', '/api/scan/end');
  // a thorough scan would light 4 x N LEDs one at a time; the fast one did 4 x 23 frames plus follow-ups
  assert.ok(timeFrames + timeSingles < 4 * N * 0.6, `${timeFrames} coded frames + ${timeSingles} single LEDs vs ${4 * N}`);
  const res = await ok('POST', '/api/reconstruct', { resetEdits: true });
  assert.equal(res.pixels.length, N);
  assert.equal(res.meta.angles.used.length, 4);
  const t = ctx.sim.tree.pixels;
  const ys = t.map((p) => p.y); const ymin = Math.min(...ys); const kk = 1.8 / (Math.max(...ys) - ymin);
  const err = res.pixels.map((p) => Math.hypot(p.x - t[p.i].x * kk, p.y - (t[p.i].y - ymin) * kk, p.z - t[p.i].z * kk));
  const tri = res.pixels.filter((p) => p.status === 'tri').map((p) => err[p.i]);
  assert.ok(tri.length > N * 0.5, `only ${tri.length} LEDs triangulated`);
  assert.ok(median(tri) < 0.04 * 1.8, `triangulated median error ${median(tri).toFixed(3)} m`);
  assert.ok(median(err) < 0.06 * 1.8, `overall median error ${median(err).toFixed(3)} m`);
  await ok('POST', '/api/config', { views: 3 });
});

test('layouts: generate, upload with backup + confirmation, never touch ledmap.json', async () => {
  const built = await ok('POST', '/api/layouts/generate', { gridW: 16, gridH: 32, cylW: 16, cylH: 32 });
  assert.deepEqual(built.layouts.map((l) => l.id), ['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6']);
  assert.ok(built.layouts.every((l) => l.id === 'L0' || l.valid));
  assert.ok(fs.existsSync(path.join(tmp, 'layouts.json')) && fs.existsSync(path.join(tmp, 'ledmaps', 'ledmap1.json')));
  // somebody else's map already sits in slot 2
  ctx.sim.files.set('ledmap2.json', '{"n":"Mine","map":[2,1,0]}');
  const dev = await ok('GET', '/api/layouts/device');
  assert.equal(dev.items.find((i) => i.file === 'ledmap2.json').status, 'exists');
  let up = await ok('POST', '/api/layouts/upload', {});
  assert.equal(up.results.find((r) => r.file === 'ledmap2.json').result, 'needs-confirmation');
  assert.equal(ctx.sim.files.get('ledmap2.json'), '{"n":"Mine","map":[2,1,0]}', 'not overwritten without confirmation');
  assert.equal(up.results.find((r) => r.file === 'ledmap1.json').result, 'uploaded');
  up = await ok('POST', '/api/layouts/upload', { ids: ['L2'], overwrite: ['ledmap2.json'] });
  const r2 = up.results[0];
  assert.equal(r2.result, 'uploaded');
  assert.equal(fs.readFileSync(path.join(tmp, r2.backup), 'utf8'), '{"n":"Mine","map":[2,1,0]}', 'old file backed up first');
  assert.ok(!ctx.sim.files.has('ledmap.json'));
  const again = await ok('POST', '/api/layouts/upload', {});
  assert.ok(again.results.every((r) => r.result === 'already-there'));
  const l1 = built.layouts.find((l) => l.id === 'L1');
  assert.deepEqual(JSON.parse(ctx.sim.files.get('ledmap1.json')).map, l1.map);

  // activating Height really re-orders the string: logical pixel 0 is the lowest physical pixel
  await ok('POST', '/api/layouts/activate', { id: 'L1', effect: 'Solid' });
  await fetch(`http://${ctx.sim.host}/json/state`, { method: 'POST', body: JSON.stringify({ seg: { id: 0, i: [0, N, '000000', 0, 'FFFFFF'] } }) });
  assert.deepEqual(physLit(), [l1.map[0]]);
  const back = await ok('POST', '/api/native');
  assert.equal(back.ledmap, 0);
  const st = await (await fetch(`http://${ctx.sim.host}/json/state`)).json();
  assert.equal(st.seg[0].fx, 9, 'the effect that ran before is back');
  // 2D layouts are refused while WLED has no matrix
  const no = await api('POST', '/api/layouts/activate', { id: 'L4' });
  assert.equal(no.status, 500);
  assert.match(no.body.error, /2D matrix/);
});

test('2D physical preview sweeps an unuploaded grid and restores the controller', async () => {
  const built = await ok('GET', '/api/layouts');
  const l4 = built.layouts.find((layout) => layout.id === 'L4');
  ctx.sim.files.delete(l4.file);
  const files = [...ctx.sim.files];
  const before = await ctx.wled.state();
  const hardware = await ctx.wled.cfg();
  const planned = new Set(l4.map.filter((i) => i >= 0));
  const pixels = new Set();
  let green = false;
  let amber = false;
  let completed = false;
  const run = ok('POST', '/api/layouts/preview', { id: 'L4' }).finally(() => { completed = true; });
  while (!completed) {
    const physical = ctx.sim.physical();
    if (ctx.scan.active && ctx.sim.rt.active) {
      for (let i = 0; i < N; i++) {
        const r = physical[i * 3];
        const g = physical[i * 3 + 1];
        const b = physical[i * 3 + 2];
        if (r || g || b) pixels.add(i);
        if (g > r && g > b) green = true;
        if (r > g && g > b) amber = true;
      }
    }
    await sleep(40);
  }
  assert.equal((await run).cancelled, false);
  assert.ok(green && amber, 'both axes showed on the physical LEDs');
  assert.ok(pixels.size > 10 && [...pixels].every((i) => planned.has(i)), 'only mapped physical LEDs lit');
  assert.deepEqual([...ctx.sim.files], files, 'no device files were uploaded or replaced');
  assert.deepEqual((await ctx.wled.cfg()).hw, hardware.hw);
  const after = await ctx.wled.state();
  assert.deepEqual({ on: after.on, bri: after.bri, ledmap: after.ledmap, fx: after.seg[0].fx },
    { on: before.on, bri: before.bri, ledmap: before.ledmap, fx: before.seg[0].fx });
  assert.equal(ctx.scan.active, false);

  const again = ok('POST', '/api/layouts/preview', { id: 'L4' });
  for (let i = 0; i < 100 && !ctx.scan.preview; i++) await sleep(10);
  assert.ok(ctx.scan.preview);
  assert.equal((await api('POST', '/api/scan/pixel', { i: 0 })).status, 409);
  await ok('POST', '/api/layouts/preview/stop');
  assert.equal((await again).cancelled, true);
  assert.equal(ctx.scan.active, false);
});

test('Mode A: a show is planned on unused preset ids, written with a backup, existing presets untouched', async () => {
  // WLED pads its presets file with spaces; every one of those bytes must survive
  ctx.sim.files.set('presets.json', ctx.sim.files.get('presets.json').replace(',"2":', '      ,"2":').replace(/}$/, '          }'));
  const beforeText = ctx.sim.files.get('presets.json');
  const before = JSON.parse(beforeText);
  const show = { name: 'Test', fade: true, fadeTenths: 5, repeat: 0, steps: [
    { layout: 'L0', effect: 'Rainbow', seconds: 20 }, { layout: 'L1', effect: 'Fire 2012', palette: 'Fire', seconds: 20 }, { layout: 'L3', effect: 'Chase', seconds: 20 },
    { layout: 'L0', copyPreset: 1, seconds: 10 },
  ] };
  const plan = await ok('POST', '/api/shows/plan', { show, startId: 1 });
  assert.deepEqual(plan.blockers, []);
  const ids = plan.diff.map((d) => d.id);
  assert.ok(!ids.includes(1) && !ids.includes(2), 'ids 1 and 2 belong to the user');
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(plan.diff.length, 4 + 1 + 1 + 1);
  assert.deepEqual(plan.items.filter((i) => i.role === 'step').map((i) => i.json.ledmap), [0, 1, 3, 0], 'every step names its ledmap; Native is 0');
  assert.equal(plan.items[3].json.seg[0].fx, 0, 'copied from the user preset "Warm glow"');
  const pl = plan.playlist.json.playlist;
  assert.equal(pl.ps.length, 8);
  assert.equal(pl.dur[0], 200);
  const bad = await api('POST', '/api/shows/write', { playlistId: 999 });
  assert.equal(bad.status, 400);
  const w = await ok('POST', '/api/shows/write', { playlistId: plan.playlistId });
  assert.ok(w.ok, JSON.stringify(w));
  assert.deepEqual(w.existingChanged, []);
  const afterText = ctx.sim.files.get('presets.json');
  assert.ok(afterText.startsWith(beforeText.replace(/\s*}\s*$/, '')), 'the existing part of the file is byte-identical; new presets are appended');
  const after = JSON.parse(afterText);
  assert.deepEqual(after[1], before[1]);
  assert.deepEqual(after[2], before[2]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, w.backup), 'utf8')), before);
  for (const id of ids) assert.ok(after[id]?.n.startsWith('TM '));
  // a second plan must not reuse the ids just written
  const plan2 = await ok('POST', '/api/shows/plan', { show, startId: 1 });
  assert.ok(plan2.diff.every((d) => !ids.includes(d.id)));
  // playing the show switches layouts; a 2D step is blocked without a matrix
  await ok('POST', '/api/shows/play', { id: plan.items[1].id });
  await sleep(120);
  assert.equal((await (await fetch(`http://${ctx.sim.host}/json/state`)).json()).ledmap, 1);
  await ok('POST', '/api/shows/play', { id: plan.nativeId });
  await sleep(120);
  assert.equal((await (await fetch(`http://${ctx.sim.host}/json/state`)).json()).ledmap, 0);
  const plan3 = await ok('POST', '/api/shows/plan', { show: { name: 'x', steps: [{ layout: 'L4', effect: 'Matrix', seconds: 5 }] }, startId: 50 });
  assert.ok(plan3.blockers.some((b) => /2D matrix/.test(b)));
  const rm = await ok('POST', '/api/shows/remove', { index: 0 });
  assert.deepEqual(rm.removed.sort((a, b) => a - b), [...ids].sort((a, b) => a - b));
  assert.deepEqual(JSON.parse(ctx.sim.files.get('presets.json')), before);
  assert.ok(ctx.sim.files.get('presets.json').includes('      ,"2":'), 'padding around the remaining presets is untouched');
});

test('presets safety net: a damaged presets.json is detected and restored from the backup, byte for byte', async () => {
  const good = ctx.sim.files.get('presets.json');
  const backups = (await ok('GET', '/api/presets/health')).backups;
  assert.ok(backups.length >= 1 && backups.every((b) => b.valid));
  // the oldest backup is the file as it was before any write
  const first = backups[backups.length - 1].file;
  const original = fs.readFileSync(path.join(tmp, 'backups', first), 'utf8');
  // damage two bytes the way the real controller's file was damaged
  const pos = good.indexOf('"mainseg":0,') + 11;
  ctx.sim.files.set('presets.json', good.slice(0, pos) + '9' + good.slice(pos + 1));
  const h1 = await ok('GET', '/api/presets/health');
  assert.equal(h1.valid, false);
  assert.equal(h1.compare.identical, false);
  const plan = await api('POST', '/api/shows/plan', { show: { name: 'x', steps: [{ layout: 'L0', effect: 'Rainbow', seconds: 5 }] }, startId: 60 });
  assert.equal(plan.status, 500, 'no show is planned on top of a damaged file');
  const refused = await api('POST', '/api/presets/restore', { file: first });
  assert.equal(refused.status, 400, 'restore needs an explicit confirmation');
  assert.ok(first.includes('__simulator__'), 'backups are tagged with the controller they came from');
  // a backup from another controller is never offered or uploaded here
  fs.copyFileSync(path.join(tmp, 'backups', first), path.join(tmp, 'backups', '2000-01-01T00-00-00-000Z__10.0.0.9__presets.json'));
  assert.ok(!(await ok('GET', '/api/presets/health')).backups.some((b) => b.file.includes('10.0.0.9')));
  const foreign = await api('POST', '/api/presets/restore', { file: '2000-01-01T00-00-00-000Z__10.0.0.9__presets.json', confirm: 'RESTORE' });
  assert.equal(foreign.status, 500);
  assert.match(foreign.body.error, /not taken from this controller/);
  const r = await ok('POST', '/api/presets/restore', { file: first, confirm: 'RESTORE' });
  assert.ok(r.ok);
  assert.equal(ctx.sim.files.get('presets.json'), original);
  const h2 = await ok('GET', '/api/presets/health');
  assert.ok(h2.valid && h2.compare.identical);
  assert.ok(fs.existsSync(path.join(tmp, r.replacedCopy)), 'the damaged file was kept too');
});

test('Mode B: segment layers are gated by the capability results', async () => {
  const meta = await ok('GET', '/api/layers');
  assert.equal(meta.support.level, 'blend');
  assert.ok(meta.support.blendModes.some((m) => m.name === 'Add'));
  const r = await ok('POST', '/api/layers/apply', { layout: 'L3', layers: [
    { effect: 'Solid', colors: [[255, 0, 0], [0, 0, 0], [0, 0, 0]] }, { effect: 'Solid', colors: [[0, 0, 255], [0, 0, 0], [0, 0, 0]], blend: 2, opacity: 255 },
  ] });
  assert.equal(r.state.ledmap, 3);
  assert.equal(r.state.seg[1].bm, 2);
  await sleep(80);
  const p = ctx.sim.physical();
  assert.ok(p[0] > 0 && p[2] > 0 && p[1] === 0, 'red + blue added = magenta');
  const combo = await ok('POST', '/api/layers/preview', { combo: 'mix-native-height' });
  assert.equal(combo.state.ledmap, 6);
  assert.deepEqual([combo.state.seg[0].start, combo.state.seg[0].stop, combo.state.seg[1].start, combo.state.seg[1].stop], [0, 75, 75, 150]);
  await ok('POST', '/api/native');
});

test('Mode C: realtime engine streams, limits power, switches scenes and hands the tree back', async () => {
  const scenes = await ok('GET', '/api/scenes');
  assert.ok(scenes.scenes.length >= 5);
  const before = await (await fetch(`http://${ctx.sim.host}/json/state`)).json();
  await ok('POST', '/api/engine/settings', { fps: 30, brightness: 1, brightnessCap: 1, maxCurrentmA: 1500, returnPreset: 0 });
  const solidWhite = { id: 'white', name: 'white', layers: [{ id: 'w', effect: 'solid', params: {}, palette: '* Color 1', colors: [[255, 255, 255], [0, 0, 0], [0, 0, 0]], speed: 1, opacity: 1, blend: 'normal', mask: { type: 'none' }, enabled: true }] };
  const st = await ok('POST', '/api/engine/start', { scene: solidWhite });
  assert.ok(st.running);
  assert.equal(st.protocol, 'ddp');
  await sleep(700);
  let info = await (await fetch(`http://${ctx.sim.host}/json/info`)).json();
  assert.ok(info.live && info.lm === 'DDP');
  let s = await ok('GET', '/api/engine/status');
  assert.ok(s.stats.limited && s.stats.mA <= 1501, `estimated ${s.stats.mA} mA`);
  assert.ok(s.stats.fps > 22 && s.stats.fps < 36, `engine fps ${s.stats.fps}`);
  assert.ok(info.leds.fps >= 20, `simulator saw ${info.leds.fps} fps`);
  // masks: blue only on the half of the tree facing the viewer
  const split = { id: 'split', name: 'split', layers: [
    { ...solidWhite.layers[0], id: 'r', colors: [[255, 0, 0], [0, 0, 0], [0, 0, 0]] },
    { ...solidWhite.layers[0], id: 'b', colors: [[0, 0, 255], [0, 0, 0], [0, 0, 0]], mask: { type: 'front', a: 0, feather: 0.02 } },
  ] };
  await ok('POST', '/api/engine/settings', { maxCurrentmA: 0, gamma: 1, viewerAngle: 0 });
  await ok('POST', '/api/engine/scene', { scene: split, fade: 0 });
  await sleep(300);
  const p = ctx.sim.physical();
  const t = ctx.sim.tree.pixels;
  let right = 0; let checked = 0;
  for (let i = 0; i < N; i++) {
    const facing = t[i].z / Math.hypot(t[i].x, t[i].z);
    if (Math.abs(facing) < 0.5) continue;
    checked++;
    const blue = p[i * 3 + 2] > p[i * 3];
    if (blue === facing > 0) right++;
  }
  assert.ok(right / checked > 0.9, `${right}/${checked} pixels on the correct side (map quality + mask)`);
  await ok('POST', '/api/verify', { kind: 'vertical' });
  await ok('POST', '/api/locate', { i: 5 });
  await sleep(250);
  const hl = ctx.sim.physical();
  assert.ok(hl[15] > 100 && hl[30] < 20, 'locator pixel is bright (at WLED master brightness 128) and the rest is dimmed');
  const stopped = await ok('POST', '/api/engine/stop');
  assert.equal(stopped.running, false);
  await sleep(250);
  info = await (await fetch(`http://${ctx.sim.host}/json/info`)).json();
  assert.equal(info.live, false, 'WLED left realtime mode right away');
  const after = await (await fetch(`http://${ctx.sim.host}/json/state`)).json();
  assert.deepEqual(after.seg, before.seg);
  assert.equal(after.ledmap, 0);
  // "return to preset X on stop"
  await ok('POST', '/api/engine/settings', { returnPreset: 1 });
  await ok('POST', '/api/engine/start', { sceneId: scenes.scenes[0].id });
  await sleep(200);
  await ok('POST', '/api/engine/stop');
  await sleep(150);
  assert.equal((await (await fetch(`http://${ctx.sim.host}/json/state`)).json()).ps, 1);
  await ok('POST', '/api/engine/settings', { returnPreset: 0 });
});

test('a dropped stream times out on the WLED side and it returns to normal by itself', async () => {
  await ok('POST', '/api/engine/start', {});
  await sleep(300);
  // simulate the app dying: stop the loop without the hand-back
  clearTimeout(ctx.engine.timer); clearInterval(ctx.engine.watch);
  ctx.engine.running = false; ctx.engine.sender.close(); ctx.engine.sender = null;
  let live = true;
  const t0 = Date.now();
  while (live && Date.now() - t0 < 5000) { await sleep(200); live = (await (await fetch(`http://${ctx.sim.host}/json/info`)).json()).live; }
  assert.equal(live, false);
  assert.ok(Date.now() - t0 > 1500, 'fell back on the realtime timeout, not instantly');
});

test('errors are reported clearly when WLED is unreachable', async () => {
  const sim = ctx.sim;
  ctx.sim = null;
  store.patchConfig({ wled: { host: '127.0.0.1:9', timeoutMs: 600 } });
  const realForce = ctx.forceSim; ctx.forceSim = false;
  const r = await api('POST', '/api/wled/test');
  assert.equal(r.status, 502);
  assert.match(r.body.error, /unreachable|did not answer/i);
  store.patchConfig({ wled: { host: '' } });
  const r2 = await api('POST', '/api/wled/test');
  assert.equal(r2.status, 400);
  assert.match(r2.body.error, /No WLED address/);
  ctx.sim = sim; ctx.forceSim = realForce;
});
