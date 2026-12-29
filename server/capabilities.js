// Phase 0: find out what THIS controller can do before choosing how to mix looks.
// Passive part = read-only GETs. Active part = flashes test patterns, writes two temporary ledmap
// files, then removes them and restores the previous state. It never writes to presets.json.
import fs from 'node:fs';
import path from 'node:path';
import { sleep } from './wled.js';
import { snapshot, restore, soloSegment, stopPlaylist } from './wledstate.js';
import { RealtimeSender } from './ddp.js';
import * as store from './store.js';
import { median } from '../shared/util.js';

const ON = 14; // a channel counts as lit above this (test brightness is 64/255)
const TEST_BRI = 64;

class Peek {
  constructor(wled) {
    this.frames = [];
    this.last = null;
    this.gaps = [];
    this.live = wled.openLive((f) => {
      if (this.last) this.gaps.push({ at: f.at, gap: f.at - this.last.at });
      if (this.gaps.length > 600) this.gaps.shift();
      this.last = { ...f, rgb: Uint8Array.from(f.rgb) };
    });
  }
  async ready() { return (await Promise.race([this.live.ready, sleep(2500).then(() => false)])) === true; }
  /** First frame that arrives at least settleMs from now. */
  async fresh(settleMs = 350) {
    const after = Date.now() + settleMs;
    for (let k = 0; k < 60; k++) {
      await sleep(50);
      if (this.last && this.last.at >= after) return this.last;
    }
    return this.last;
  }
  maxGapSince(t) { return Math.max(0, ...this.gaps.filter((g) => g.at >= t).map((g) => g.gap)); }
  baseline() { return median(this.gaps.map((g) => g.gap)); }
  close() { this.live.close(); }
}

/** Colour of logical pixel (x[,y]) in a live frame, allowing for WLED's sub-sampling. */
function pick(frame, info, x, y = 0) {
  if (!frame) return [0, 0, 0];
  const m = info.leds.matrix;
  let idx;
  if (frame.width && m) {
    const step = Math.max(1, Math.round(m.w / frame.width));
    idx = Math.min(frame.height - 1, Math.floor(y / step)) * frame.width + Math.min(frame.width - 1, Math.floor(x / step));
  } else {
    const total = m ? m.w * m.h : info.leds.count;
    const step = Math.max(1, Math.ceil(total / frame.count));
    idx = Math.min(frame.count - 1, Math.floor((m ? y * m.w + x : x) / step));
  }
  return [frame.rgb[idx * 3], frame.rgb[idx * 3 + 1], frame.rgb[idx * 3 + 2]];
}
const lit = (c) => ({ r: c[0] > ON, g: c[1] > ON, b: c[2] > ON });
const hex = (c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');

function versionInfo(info) {
  const ver = String(info.ver || '');
  const major = parseInt(ver.split('.')[0], 10) || 0;
  const minor = parseInt(ver.split('.')[1], 10) || 0;
  return { ver, vid: info.vid, modern: major >= 16 || (major === 0 && minor >= 16), major, minor };
}

async function passive(wled) {
  const info = await wled.info();
  const state = await wled.state();
  const cfg = await wled.cfg().catch(() => null);
  const files = await wled.listFiles();
  const effects = await wled.effects().catch(() => []);
  const fxdata = await wled.fxdata();
  const palettes = await wled.paletteNames().catch(() => []);
  const flags = (i) => String(fxdata[i] || '').split(';')[3] || '';
  const fx2d = effects.map((n, i) => i).filter((i) => flags(i).includes('2'));
  const ledmapFiles = [];
  if (files) for (const f of files) if (/^ledmap\d*\.json$/.test(f.name)) ledmapFiles.push(f.name);
  if (!files) for (let i = 0; i <= 15; i++) { const name = i ? `ledmap${i}.json` : 'ledmap.json'; if ((await wled.readFile(name)) !== null) ledmapFiles.push(name); }
  const seg0 = state.seg?.[0] || {};
  const live = cfg?.if?.live || {};
  return {
    info, state, cfg,
    summary: {
      name: info.name, ...versionInfo(info), arch: info.arch,
      ledCount: info.leds?.count, maxSegments: info.leds?.maxseg, fpsNow: info.leds?.fps, maxPowermA: info.leds?.maxpwr,
      matrix: info.leds?.matrix || null,
      effects: effects.length, effects2D: fx2d.length, compiledWith2D: fx2d.length > 0, palettes: palettes.length,
      stateHasLedmapKey: 'ledmap' in state, currentLedmap: state.ledmap ?? null, mapsListed: info.maps || null,
      segmentHasBlendMode: 'bm' in seg0, segmentKeys: Object.keys(seg0),
      fileListApi: !!files, ledmapFiles, presetsFileBytes: files?.find((f) => f.name === 'presets.json')?.size ?? null,
      fsUsedKb: info.fs?.u, fsTotalKb: info.fs?.t,
      realtime: {
        udpEnabled: live.en ?? null, timeoutMs: live.timeout != null ? live.timeout * 100 : null, respectsLedmap: live.rlm ?? null,
        mainSegmentOnly: live.mso ?? null, forceMaxBrightness: live.maxbri ?? null, gammaDisabled: live['no-gc'] ?? null,
        liveNow: info.live, udpPort: info.udpport,
      },
      mAPerLed: cfg?.hw?.led?.ins?.[0]?.ledma ?? null, gammaColor: cfg?.light?.gc?.col ?? null,
    },
  };
}

async function pollUntil(fn, timeoutMs, everyMs = 40) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    if (await fn()) return performance.now() - t0;
    await sleep(everyMs);
  }
  return null;
}

async function testLedmaps(ctx, R) {
  const { wled, info, log } = ctx;
  const total = info.leds.matrix ? info.leds.matrix.w * info.leds.matrix.h : info.leds.count;
  const used = new Set(R.passive.ledmapFiles);
  const free = [];
  for (let i = 9; i >= 1; i--) if (!used.has(`ledmap${i}.json`)) free.push(i);
  const out = { tested: false };
  if (free.length < 2) return { ...out, note: 'Fewer than two free ledmap slots in 1..9; nothing was written.' };
  const [a, b] = free;
  const mapA = Array.from({ length: total }, (_, i) => total - 1 - i);
  const mapB = Array.from({ length: total }, (_, i) => (i + (total >> 1)) % total);
  const fileA = `ledmap${a}.json`; const fileB = `ledmap${b}.json`;
  ctx.tempFiles.push(fileA, fileB);
  log(`Uploading temporary ${fileA} and ${fileB}`);
  let t0 = performance.now();
  await wled.upload(fileA, JSON.stringify({ n: 'TM test A', map: mapA }));
  out.uploadMs = Math.round(performance.now() - t0);
  await wled.upload(fileB, JSON.stringify({ n: 'TM test B', map: mapB }));
  out.readBackOk = (await wled.readFile(fileA)) === JSON.stringify({ n: 'TM test A', map: mapA });
  const infoAfter = await wled.info();
  out.listedWithoutReboot = Array.isArray(infoAfter.maps) ? [a, b].every((id) => infoAfter.maps.some((m) => (m.id ?? m) === id)) : null;
  out.slotsUsed = [a, b];

  await wled.setState({ seg: soloSegment(info, await wled.state(), { col: [[255, 140, 40], [0, 0, 0], [0, 0, 0]] }) });
  const seq = [a, b, a, 0, b, 0];
  const switches = [];
  const tStart = Date.now();
  for (const id of seq) {
    t0 = performance.now();
    await wled.setState({ ledmap: id });
    const httpMs = performance.now() - t0;
    const applied = await pollUntil(async () => (await wled.state()).ledmap === id, 1500);
    switches.push({ to: id, httpMs: Math.round(httpMs), confirmedMs: applied === null ? null : Math.round(httpMs + applied) });
    await sleep(150);
  }
  out.tested = true;
  out.switches = switches;
  out.switchOk = switches.every((s) => s.confirmedMs !== null);
  out.httpMsMedian = Math.round(median(switches.map((s) => s.httpMs)));
  out.httpMsMax = Math.max(...switches.map((s) => s.httpMs));
  if (ctx.peek) { out.liveGapMaxMs = ctx.peek.maxGapSince(tStart); out.liveGapBaselineMs = Math.round(ctx.peek.baseline()); }

  // Switching from inside a preset is deliberately NOT tested here. It would mean writing to the
  // user's presets.json, and on WLED 0.15.1 the in-place save/delete calls ("psave" with "o", "pdel")
  // damaged bytes in unrelated presets when this test used them. The preset path is checked when a
  // show is saved instead (whole-file write, verified byte for byte). A result measured by an earlier
  // run on this controller is carried over so the report keeps it.
  if (ctx.previous?.ledmaps?.preset) out.preset = { ...ctx.previous.ledmaps.preset, carriedOver: true };
  await wled.setState({ ledmap: 0 });
  await sleep(150);

  out.deleted = [];
  out.leftover = [];
  for (const f of [fileA, fileB]) ((await wled.deleteFile(f)) ? out.deleted : out.leftover).push(f);
  ctx.tempFiles = out.leftover.slice();
  out.deleteWorks = out.leftover.length === 0;

  // How many slots really work: tiny probe files, only when we know we can remove them again.
  if (ctx.probeSlots && out.deleteWorks) {
    const probe = [];
    for (let i = 1; i <= 17; i++) if (!used.has(`ledmap${i}.json`)) probe.push(i);
    const okSlots = [];
    for (const i of probe) {
      await wled.upload(`ledmap${i}.json`, JSON.stringify({ n: 'TM probe', map: [0] }));
      ctx.tempFiles.push(`ledmap${i}.json`);
    }
    for (const i of probe) {
      await wled.setState({ ledmap: i });
      await sleep(60);
      if ((await wled.state()).ledmap === i) okSlots.push(i);
    }
    await wled.setState({ ledmap: 0 });
    const listed = (await wled.info()).maps;
    for (const i of probe) if (await wled.deleteFile(`ledmap${i}.json`)) ctx.tempFiles = ctx.tempFiles.filter((f) => f !== `ledmap${i}.json`);
    out.slotProbe = { tried: probe, accepted: okSlots, highestAccepted: Math.max(0, ...okSlots), listedCount: Array.isArray(listed) ? listed.length : null };
  }
  return out;
}

async function testSegments(ctx) {
  const { wled, info, peek, log } = ctx;
  const m = info.leds.matrix;
  const N = m ? m.w : info.leds.count;
  const out = { tested: false };
  if (!peek) return { ...out, note: 'Live view websocket not available, so segment output cannot be read back.' };
  if (N < 8 || (info.leds.maxseg ?? 2) < 2) return { ...out, note: 'Needs at least 8 pixels and 2 segments.' };
  const half = N >> 1;
  const y = m ? m.h >> 1 : 0;
  const xa = half >> 1; const xb = half + ((N - half) >> 1);
  const yr = m ? { startY: 0, stopY: m.h } : {};
  const state = await wled.state();
  const hasBm = 'bm' in (state.seg?.[0] || {});
  const base = soloSegment(info, state, { col: [[255, 0, 0], [0, 0, 0], [0, 0, 0]] });
  const top = (over) => ({ id: 1, start: half, stop: N, ...yr, grp: 1, spc: 0, of: 0, on: true, frz: false, bri: 255, fx: 0, col: [[0, 0, 255], [0, 0, 0], [0, 0, 0]], sel: false, ...(hasBm ? { bm: 0 } : {}), ...over });
  const read = async (label) => {
    const f = await peek.fresh(400);
    const a = pick(f, info, xa, y); const b = pick(f, info, xb, y);
    out.evidence.push(`${label}: lower-only ${hex(a)}, overlap ${hex(b)}`);
    return lit(b);
  };
  out.evidence = [];
  out.hasBlendModeKey = hasBm;
  log('Overlapping segments: red underneath, blue on top');
  await wled.setState({ seg: [...base, top({})] });
  let o = await read('blue over red, full opacity');
  out.tested = true;
  out.overlapAllowed = o.b || o.r;
  out.topCoversBottom = o.b && !o.r;
  await wled.setState({ seg: [top({ bri: 128 })] });
  o = await read('blue over red, top segment opacity 50%');
  out.opacityBlends = o.b && o.r;
  if (hasBm) {
    out.modes = {};
    for (const [name, bm, expect] of [['add', 2, (c) => c.r && c.b], ['multiply', 6, (c) => !c.r && !c.b], ['lighten', 8, (c) => c.r && c.b], ['screen', 10, (c) => c.r && c.b]]) {
      await wled.setState({ seg: [top({ bm })] });
      out.modes[name] = expect(await read(`blend mode ${name} (bm ${bm})`));
    }
    await wled.setState({ seg: [top({ bm: 0, col: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] })] });
    o = await read('black top segment, mode Top');
    out.blackIsOpaqueInTop = !o.r;
    await wled.setState({ seg: [top({ bm: 2, col: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] })] });
    o = await read('black top segment, mode Add');
    out.blackIsTransparentInAdd = o.r;
  }
  if (!m) {
    log('Interleaved segments (grouping 1, spacing 1)');
    await wled.setState({ seg: [{ ...base[0], grp: 1, spc: 1 }, top({ start: 1, stop: N, grp: 1, spc: 1 })] });
    const f = await peek.fresh(400);
    const even = lit(pick(f, info, 10)); const odd = lit(pick(f, info, 11));
    out.evidence.push(`interleave: pixel 10 ${hex(pick(f, info, 10))}, pixel 11 ${hex(pick(f, info, 11))}`);
    out.interleaveOk = even.r && !even.b && odd.b && !odd.r;
  }
  await wled.setState({ seg: [{ id: 1, stop: 0 }, { ...base[0], grp: 1, spc: 0 }] });
  return out;
}

async function testMatrixLines(ctx) {
  const { wled, info, peek, log } = ctx;
  const m = info.leds.matrix;
  if (!m) return { tested: false, note: 'No 2D matrix is configured on the controller. Enabling one changes how the default segment behaves, so this test never turns it on by itself.' };
  if (!peek) return { tested: false, note: 'Live view websocket not available.' };
  const out = { tested: true, evidence: [] };
  const state = await wled.state();
  const pct = (effects) => effects.indexOf('Percent');
  const fx = pct(await wled.effects());
  if (fx < 0) return { tested: false, note: 'Effect "Percent" not found.' };
  const black = soloSegment(info, state, {});
  const white = [[255, 255, 255], [0, 0, 0], [0, 0, 0]];
  const grid = async () => {
    const f = await peek.fresh(1500);
    const step = Math.max(1, Math.round(m.w / (f.width || m.w)));
    const rows = [];
    for (let y = 0; y < m.h; y += step) { let c = 0; for (let x = 0; x < m.w; x += step) if (pick(f, info, x, y).some((v) => v > ON)) c++; rows.push(c); }
    const cols = [];
    for (let x = 0; x < m.w; x += step) { let c = 0; for (let y = 0; y < m.h; y += step) if (pick(f, info, x, y).some((v) => v > ON)) c++; cols.push(c); }
    return { rows, cols, step, perRow: Math.ceil(m.w / step), perCol: Math.ceil(m.h / step), f };
  };
  const row = (m.h >> 1) & ~1;
  log('1D effect on a single row');
  await wled.setState({ seg: [black[0], { id: 1, start: 0, stop: m.w, startY: row, stopY: row + 1, on: true, bri: 255, fx, sx: 255, ix: 50, col: white }] });
  let g = await grid();
  const litRows = g.rows.map((c, i) => (c ? i : -1)).filter((i) => i >= 0);
  out.rowSegment = { onlyThatRow: litRows.length === 1 && litRows[0] === row / g.step, litCells: g.rows[row / g.step], cellsInRow: g.perRow,
    firstHalf: lit(pick(g.f, info, 2, row)).r && !lit(pick(g.f, info, m.w - 2, row)).r };
  out.evidence.push(`row ${row}: lit cells per sampled row ${JSON.stringify(g.rows)}`);
  const col = (m.w >> 1) & ~1;
  log('1D effect on a single column');
  await wled.setState({ seg: [{ id: 1, start: col, stop: col + 1, startY: 0, stopY: m.h, on: true, bri: 255, fx, sx: 255, ix: 50, col: white }] });
  g = await grid();
  const litCols = g.cols.map((c, i) => (c ? i : -1)).filter((i) => i >= 0);
  out.columnSegment = { onlyThatColumn: litCols.length === 1 && litCols[0] === col / g.step, litCells: g.cols[col / g.step], cellsInColumn: g.perCol,
    startsAtTop: lit(pick(g.f, info, col, 2)).r && !lit(pick(g.f, info, col, m.h - 2)).r };
  out.evidence.push(`column ${col}: lit cells per sampled column ${JSON.stringify(g.cols)}`);
  log('1D effect on the whole matrix (Pixels and Bar expansion)');
  await wled.setState({ seg: [{ id: 1, start: 0, stop: m.w, startY: 0, stopY: m.h, on: true, bri: 255, fx, sx: 255, ix: 50, col: white, m12: 0 }] });
  g = await grid();
  out.fullMatrixPixels = { topHalfLit: g.rows[1] === g.perRow && g.rows[g.rows.length - 2] === 0, rows: g.rows };
  await wled.setState({ seg: [{ id: 1, m12: 1 }] });
  g = await grid();
  out.fullMatrixBar = { bottomHalfLit: g.rows[g.rows.length - 2] === g.perRow && g.rows[1] === 0, rows: g.rows };
  await wled.setState({ seg: [{ id: 1, stop: 0 }] });
  return out;
}

async function streamFor(sender, n, ms, fps, paint) {
  const frame = new Uint8Array(n * 3);
  const t0 = performance.now();
  let k = 0;
  while (performance.now() - t0 < ms) {
    paint(frame, k);
    await sender.send(frame);
    k++;
    const next = t0 + (k * 1000) / fps;
    const wait = next - performance.now();
    if (wait > 0) await sleep(wait);
  }
  return { frames: k, fps: (k * 1000) / (performance.now() - t0) };
}

async function testRealtime(ctx) {
  const { wled, info, peek, log, target } = ctx;
  const n = info.leds.matrix ? info.leds.matrix.w * info.leds.matrix.h : info.leds.count;
  const out = { tested: true, evidence: [] };
  const baseState = await wled.state();
  await wled.setState({ seg: soloSegment(info, baseState, { col: [[255, 0, 0], [0, 0, 0], [0, 0, 0]] }) });
  await sleep(300);
  const before = await wled.state();
  const solid = (r, g, b) => (f) => { for (let i = 0; i < f.length; i += 3) { f[i] = r; f[i + 1] = g; f[i + 2] = b; } };
  const dot = (f, k) => { f.fill(0); const p = (k % n) * 3; f[p] = 255; f[p + 1] = 255; f[p + 2] = 255; };
  const waitNotLive = (ms) => pollUntil(async () => !(await wled.info()).live, ms, 80);

  // --- DDP ---
  log('DDP: streaming solid green');
  const ddp = new RealtimeSender({ ...target, protocol: 'ddp' });
  try {
    const run = streamFor(ddp, n, 1300, 25, solid(0, 255, 0));
    await sleep(800);
    const li = await wled.info();
    const px = peek ? lit(pick(await peek.fresh(100), info, n >> 1)) : null;
    await run;
    out.ddp = { live: !!li.live, mode: li.lm || '', source: li.lip || '', pixelsGreen: px ? px.g && !px.r : null };
    out.ddp.ok = out.ddp.live && String(li.lm).toUpperCase().includes('DDP') && px !== null ? px.g && !px.r : out.ddp.live;
    out.evidence.push(`DDP: info.live=${li.live} lm="${li.lm}" lip=${li.lip ? 'set' : 'empty'}`);

    out.ddp.rates = [];
    for (const fps of [15, 30, 45, 60]) {
      log(`DDP: ${fps} fps for 2.5 s`);
      const r = streamFor(ddp, n, 2500, fps, dot);
      await sleep(2100);
      const reported = (await wled.info()).leds?.fps ?? null;
      const sent = await r;
      out.ddp.rates.push({ target: fps, sent: +sent.fps.toFixed(1), reportedByWled: reported });
    }
    const good = out.ddp.rates.filter((r) => r.reportedByWled != null && r.reportedByWled >= r.target * 0.85);
    out.ddp.maxConfirmedFps = good.length ? Math.max(...good.map((r) => r.target)) : null;

    log('DDP: stopped, waiting for WLED to fall back');
    const fell = await waitNotLive(8000);
    out.ddp.returnAfterStopMs = fell === null ? null : Math.round(fell);
    await sleep(250);
    const after = await wled.state();
    const sameState = after.ps === before.ps && after.on === before.on && after.bri === before.bri && JSON.stringify(after.seg?.[0]?.col) === JSON.stringify(before.seg?.[0]?.col) && after.seg?.[0]?.fx === before.seg?.[0]?.fx;
    const back = peek ? lit(pick(await peek.fresh(300), info, n >> 1)) : null;
    out.ddp.returnsToPrevious = fell !== null && sameState && (back ? back.r && !back.g : true);

    log('Realtime exit: UDP "timeout 0" packet');
    await streamFor(ddp, n, 600, 25, solid(0, 255, 0));
    await ddp.exit();
    const ex1 = await pollUntil(async () => !(await wled.info()).live, 1200, 50);
    out.exitByUdpPacketMs = ex1 === null ? null : Math.round(ex1);
    if (ex1 === null) await waitNotLive(6000);
    log('Realtime exit: JSON {"live":false}');
    await streamFor(ddp, n, 600, 25, solid(0, 255, 0));
    await wled.setState({ live: false });
    const ex2 = await pollUntil(async () => !(await wled.info()).live, 1200, 50);
    out.exitByJsonMs = ex2 === null ? null : Math.round(ex2);
    if (ex2 === null) await waitNotLive(6000);
  } finally { ddp.close(); }

  // --- WLED UDP realtime (DRGB / DNRGB) ---
  log('UDP realtime: streaming solid magenta');
  const udp = new RealtimeSender({ ...target, protocol: 'udp', timeoutS: 2 });
  try {
    const run = streamFor(udp, n, 1300, 25, solid(255, 0, 255));
    await sleep(800);
    const li = await wled.info();
    const px = peek ? lit(pick(await peek.fresh(100), info, n >> 1)) : null;
    await run;
    out.udp = { live: !!li.live, mode: li.lm || '', pixelsMagenta: px ? px.r && px.b && !px.g : null };
    out.udp.ok = out.udp.live && (px ? px.r && px.b && !px.g : true);
    const fell = await waitNotLive(8000);
    out.udp.returnAfterStopMs = fell === null ? null : Math.round(fell);
    out.evidence.push(`UDP: info.live=${li.live} lm="${li.lm}"`);
  } finally { udp.close(); }
  return out;
}

function deriveStrategies(R) {
  const s = R.segments || {};
  const rt = R.realtime || {};
  const lm = R.ledmaps || {};
  const modes = s.modes || {};
  const blending = !!(s.opacityBlends || modes.add || modes.screen || modes.lighten);
  return {
    A_presetSwitching: {
      viable: lm.tested ? !!lm.switchOk : null,
      viaPreset: lm.preset?.switchOk ?? null,
      switchMs: lm.httpMsMedian ?? null,
      note: lm.tested ? `Layout switch takes about ${lm.httpMsMedian} ms (max ${lm.httpMsMax} ms).` : 'Not tested yet.',
    },
    B_segmentLayering: {
      level: !s.tested ? 'unknown' : blending ? 'blend' : s.interleaveOk ? 'interleave' : s.overlapAllowed ? 'cover' : 'none',
      opacity: !!s.opacityBlends, blendModes: Object.entries(modes).filter(([, v]) => v).map(([k]) => k), interleave: s.interleaveOk ?? null,
    },
    C_realtime: {
      viable: rt.tested ? !!(rt.ddp?.ok || rt.udp?.ok) : null,
      protocol: rt.ddp?.ok ? 'ddp' : rt.udp?.ok ? 'udp' : null,
      maxConfirmedFps: rt.ddp?.maxConfirmedFps ?? null,
      safeHandoff: rt.ddp ? !!rt.ddp.returnsToPrevious : null,
      fastExit: rt.exitByJsonMs != null ? 'json' : rt.exitByUdpPacketMs != null ? 'udp' : null,
    },
    native2D: { matrixConfigured: !!R.passive?.matrix, compiledIn: !!R.passive?.compiledWith2D },
  };
}

/**
 * ctx: { wled, target:{host,ddpPort,udpPort}, simulated, probeSlots, log }
 * Returns the results object (also saved to data/capabilities.json and data/docs/wled-capabilities.md).
 */
export async function runPhase0(ctx, { active = true } = {}) {
  const log = ctx.log || (() => {});
  const R = { at: new Date().toISOString(), source: ctx.simulated ? 'simulator' : 'controller', host: ctx.simulated ? 'simulated' : ctx.target.host, active, errors: [] };
  log('Reading /json/info, /json/state, /json/cfg, effect and palette lists');
  const p = await passive(ctx.wled);
  R.passive = p.summary;
  if (active) {
    const snap = await snapshot(ctx.wled);
    const info = p.info;
    const earlier = store.readJson('capabilities.json', null);
    const previous = earlier && earlier.source === R.source && earlier.host === R.host ? earlier : null;
    const c = { ...ctx, info, log, tempFiles: [], peek: null, previous };
    try {
      if (await stopPlaylist(ctx.wled, snap.state)) { R.playlistPaused = snap.state.pl; log(`Pausing playlist ${snap.state.pl} for the test (it is loaded again afterwards)`); }
      await ctx.wled.setState({ on: true, bri: TEST_BRI, transition: 0, lor: 0 });
      const peek = new Peek(ctx.wled);
      if (await peek.ready()) c.peek = peek; else { peek.close(); R.errors.push('Live view websocket did not deliver frames; read-back checks were skipped.'); }
      R.liveView = !!c.peek;
      for (const [key, fn] of [['ledmaps', testLedmaps], ['segments', testSegments], ['matrixLines', testMatrixLines], ['realtime', testRealtime]]) {
        try { R[key] = await fn(c, R); } catch (e) { R[key] = { tested: false, error: e.message }; R.errors.push(`${key}: ${e.message}`); }
      }
    } finally {
      log('Restoring the previous state');
      c.peek?.close();
      for (const f of c.tempFiles) { try { await ctx.wled.deleteFile(f); } catch { /* reported below */ } }
      const r = await restore(ctx.wled, snap, { extraSegIds: [1] });
      R.restored = r.ok;
      if (!r.ok) R.errors.push(`Restore failed: ${r.reason}`);
      const filesNow = await ctx.wled.listFiles().catch(() => null);
      R.leftoverFiles = filesNow ? filesNow.map((f) => f.name).filter((n) => /^ledmap\d+\.json$/.test(n) && !p.summary.ledmapFiles.includes(n)) : null;
    }
  }
  const prev = store.readJson('capabilities.json', null);
  R.visual = prev && prev.source === R.source && prev.host === R.host ? prev.visual || {} : {};
  R.strategies = deriveStrategies(R);
  save(R);
  return R;
}

export function save(R) {
  R.strategies = deriveStrategies(R);
  store.writeJson('capabilities.json', R);
  writeDoc(R);
}

export function load() { return store.readJson('capabilities.json', null); }

/** Results that apply to what the app is talking to right now (never simulator results for a real controller). */
export function loadFor(ctx) {
  const R = load();
  if (!R) return null;
  const sim = !!ctx.sim;
  if ((R.source === 'simulator') !== sim) return null;
  const t = typeof ctx.target === 'function' ? ctx.target() : ctx.target;
  if (!sim && R.host !== t?.host) return null;
  return R;
}

// ---------------- visual confirmations (a person, or the simulator, looks at the tree) ----------------
export const VISUAL_TESTS = {
  'ledmap-order': {
    title: 'Ledmap really re-orders pixels',
    question: 'Ten pixels are lit white through a reversed test map. Which end of the string is lit?',
    options: [['end', 'The far end (last pixels)'], ['start', 'The start (next to the controller)'], ['other', 'Something else / nothing']],
    expect: 'end',
  },
  'ledmap-flicker': {
    title: 'Flicker when switching ledmaps',
    question: 'The tree is a steady dim amber while the map is switched 6 times. What did you see?',
    options: [['none', 'Steady, no flicker'], ['brief', 'A brief flicker'], ['blackout', 'It went dark for a moment']],
    expect: 'none',
  },
  overlap: {
    title: 'Overlapping segments',
    question: 'First half is red. The second half has a blue segment at 50% opacity on top of the red. What colour is the second half?',
    options: [['purple', 'Purple / magenta (blended)'], ['blue', 'Blue (top segment covers)'], ['red', 'Red (top segment not shown)']],
    expect: null,
  },
  realtime: {
    title: 'Realtime stream and hand-back',
    question: 'A white dot runs along the string for 6 seconds, then streaming stops. What happened?',
    options: [['ok', 'Saw the dot, then the tree returned to its normal look'], ['stuck', 'Saw the dot, but the tree did not return'], ['nothing', 'No dot']],
    expect: 'ok',
  },
};

const visualRun = { snap: null, kind: null, temp: [] };

export async function startVisual(ctx, kind) {
  const def = VISUAL_TESTS[kind];
  if (!def) throw new Error(`Unknown visual test ${kind}`);
  if (visualRun.kind) await finishVisual(ctx, visualRun.kind, null);
  const { wled } = ctx;
  const info = await wled.info();
  const state = await wled.state();
  visualRun.snap = { state, at: Date.now() };
  visualRun.kind = kind;
  visualRun.temp = [];
  const m = info.leds.matrix;
  const total = m ? m.w * m.h : info.leds.count;
  const N = m ? m.w : info.leds.count;
  await stopPlaylist(wled, state);
  await wled.setState({ on: true, bri: 96, transition: 0, lor: 0 });
  let auto = null;
  if (kind === 'ledmap-order' || kind === 'ledmap-flicker') {
    const files = (await wled.listFiles()) || [];
    let slot = 9;
    while (slot > 0 && files.some((f) => f.name === `ledmap${slot}.json`)) slot--;
    if (!slot) throw new Error('No free ledmap slot in 1..9 for the test map.');
    const name = `ledmap${slot}.json`;
    // reversed order over the PHYSICAL pixels (a matrix can have more cells than LEDs)
    const phys = m ? (await wled.cfg().catch(() => null))?.hw?.led?.total || total : total;
    await wled.upload(name, JSON.stringify({ n: 'TM test', map: Array.from({ length: total }, (_, i) => (i < phys ? phys - 1 - i : -1)) }));
    visualRun.temp.push(name);
    if (kind === 'ledmap-order') {
      await wled.setState({ seg: soloSegment(info, state, {}) });
      await wled.setState({ ledmap: slot });
      await sleep(200);
      await wled.setState({ seg: [{ id: 0, i: [0, 10, 'FFFFFF'] }] });
      await sleep(250);
      if (ctx.sim) {
        const p = ctx.sim.physical();
        const n = ctx.sim.ledCount;
        const on = (i) => p[i * 3] + p[i * 3 + 1] + p[i * 3 + 2] > 0;
        auto = on(n - 1) && !on(0) ? 'end' : on(0) && !on(n - 1) ? 'start' : 'other';
      }
    } else {
      await wled.setState({ seg: soloSegment(info, state, { col: [[255, 140, 40], [0, 0, 0], [0, 0, 0]] }) });
      await sleep(400);
      let dark = false;
      for (let k = 0; k < 6; k++) {
        await wled.setState({ ledmap: k % 2 ? 0 : slot });
        for (let j = 0; j < 7; j++) {
          await sleep(100);
          if (ctx.sim) { const p = ctx.sim.physical(); let s = 0; for (let i = 0; i < p.length; i++) s += p[i]; if (s === 0) dark = true; }
        }
      }
      if (ctx.sim) auto = dark ? 'blackout' : 'none';
    }
  } else if (kind === 'overlap') {
    const half = N >> 1;
    const base = soloSegment(info, state, { col: [[255, 0, 0], [0, 0, 0], [0, 0, 0]] });
    await wled.setState({ seg: [...base, { id: 1, start: half, stop: N, ...(m ? { startY: 0, stopY: m.h } : {}), on: true, bri: 128, fx: 0, col: [[0, 0, 255], [0, 0, 0], [0, 0, 0]], ...('bm' in (state.seg?.[0] || {}) ? { bm: 0 } : {}) }] });
    await sleep(300);
    if (ctx.sim) {
      const p = ctx.sim.physical();
      const i = Math.min(ctx.sim.ledCount - 1, half + ((N - half) >> 1)) * 3;
      auto = p[i] > 8 && p[i + 2] > 8 ? 'purple' : p[i + 2] > 8 ? 'blue' : 'red';
    }
  } else if (kind === 'realtime') {
    const sender = new RealtimeSender({ ...ctx.target, protocol: 'ddp' });
    let sawDot = false;
    try {
      await streamFor(sender, total, 6000, 25, (f, k) => {
        f.fill(0); const q = (k % total) * 3; f[q] = 255; f[q + 1] = 255; f[q + 2] = 255;
        if (ctx.sim && k % 10 === 5) { const p = ctx.sim.physical(); let c = 0; for (let i = 0; i < p.length; i += 3) if (p[i] > 20) c++; if (c >= 1 && c <= 3) sawDot = true; }
      });
    } finally { sender.close(); }
    if (ctx.sim) {
      await sleep(3200);
      const live = (await wled.info()).live;
      auto = !sawDot ? 'nothing' : live ? 'stuck' : 'ok';
    }
  }
  if (auto !== null) { await finishVisual(ctx, kind, auto, true); return { ...def, kind, auto }; }
  return { ...def, kind, auto: null };
}

export async function finishVisual(ctx, kind, answer, auto = false) {
  const { wled } = ctx;
  try {
    await wled.setState({ ledmap: 0 }).catch(() => {});
    for (const f of visualRun.temp) await wled.deleteFile(f).catch(() => {});
    if (visualRun.snap) await restore(wled, visualRun.snap, { extraSegIds: [1] });
  } finally {
    visualRun.kind = null; visualRun.snap = null; visualRun.temp = [];
  }
  if (answer === null || answer === undefined) return null;
  const R = loadFor(ctx);
  if (!R) return null; // no matching run to attach the answer to
  R.visual = R.visual || {};
  R.visual[kind] = { answer, by: auto ? 'simulator (automatic)' : 'you (by eye)', at: new Date().toISOString(), expected: VISUAL_TESTS[kind].expect };
  save(R);
  return R;
}

// ---------------- markdown report ----------------
const yn = (v) => (v === true ? 'yes' : v === false ? 'no' : 'not tested');

export function renderDoc(R, known = null) {
  const p = R.passive || {};
  const L = [];
  const sim = R.source === 'simulator';
  L.push('# WLED capabilities (Phase 0)', '');
  L.push(`Generated ${R.at} from **${sim ? 'the built-in simulator' : `the controller at ${R.host}`}**.`);
  if (sim) {
    L.push('', '> **These active-test results come from the simulator.** Its API shapes were copied from a real WLED 16.0.1',
      '> controller, but its rendering behaviour (blending, timing, flicker) is a model. Open the app, enter your tree',
      '> controller on the Setup tab and press **Run capability test** - this file is rewritten with real measurements.');
  }
  L.push('', '## 1. Controller', '');
  L.push('| | |', '|---|---|');
  L.push(`| Name / version | ${p.name ?? '?'} / ${p.ver ?? '?'} (vid ${p.vid ?? '?'}, ${p.arch ?? '?'}) |`);
  L.push(`| LED count | ${p.ledCount ?? '?'} |`);
  L.push(`| Max segments | ${p.maxSegments ?? '?'} |`);
  L.push(`| 2D support compiled in | ${yn(p.compiledWith2D)} (${p.effects2D ?? 0} of ${p.effects ?? 0} effects are 2D-capable) |`);
  L.push(`| 2D matrix configured | ${p.matrix ? `${p.matrix.w} x ${p.matrix.h}` : 'no (plain 1D strip)'} |`);
  L.push(`| Palettes | ${p.palettes ?? '?'} |`);
  L.push(`| Segment blend-mode key (\`bm\`) | ${yn(p.segmentHasBlendMode)} |`);
  L.push(`| \`ledmap\` key in /json/state | ${yn(p.stateHasLedmapKey)} (currently ${p.currentLedmap ?? '?'}) |`);
  L.push(`| Ledmap files present | ${p.ledmapFiles?.length ? p.ledmapFiles.join(', ') : 'none'} |`);
  L.push(`| File list API (/edit?list=/) | ${yn(p.fileListApi)} |`);
  const rt = p.realtime || {};
  L.push(`| UDP realtime enabled | ${yn(rt.udpEnabled)} (port ${rt.udpPort ?? '?'}) |`);
  L.push(`| Realtime timeout setting | ${rt.timeoutMs ?? '?'} ms |`);
  L.push(`| Realtime respects ledmap | ${yn(rt.respectsLedmap)} |`);
  L.push(`| Realtime gamma correction disabled | ${yn(rt.gammaDisabled)} |`);
  L.push(`| Power limit / per-LED estimate | ${p.maxPowermA ?? '?'} mA / ${p.mAPerLed ?? '?'} mA |`);

  if (!R.active) {
    L.push('', '_Only the read-only part was run. The sections below need the active test (it flashes patterns and restores the previous state)._');
  }

  const lm = R.ledmaps || {};
  L.push('', '## 2. Ledmaps', '');
  if (!lm.tested) L.push(`Not tested. ${lm.note || lm.error || ''}`);
  else {
    L.push(`- Two temporary maps were uploaded to slots ${lm.slotsUsed.join(' and ')} (upload ${lm.uploadMs} ms, read-back ${lm.readBackOk ? 'identical' : 'DIFFERENT'}).`);
    L.push(`- New maps listed in /json/info without a reboot: **${yn(lm.listedWithoutReboot)}**.`);
    L.push(`- Runtime switching with \`{"ledmap":N}\`: **${lm.switchOk ? 'works' : 'FAILED'}** (confirmed by reading \`ledmap\` back from /json/state).`);
    L.push(`- Switch time: median **${lm.httpMsMedian} ms**, max ${lm.httpMsMax} ms for the HTTP call to return.`);
    L.push('', '| switch to | HTTP ms | confirmed after ms |', '|---|---|---|');
    for (const s of lm.switches) L.push(`| ${s.to} | ${s.httpMs} | ${s.confirmedMs ?? 'not confirmed'} |`);
    if (lm.liveGapMaxMs != null) L.push('', `- Longest pause between live-view frames while switching: ${lm.liveGapMaxMs} ms (normal interval ${lm.liveGapBaselineMs} ms).`);
    if (lm.preset) {
      L.push(`- Switching from inside a preset (\`"ledmap": N\` in the preset): **${lm.preset.switchOk ? 'works' : 'FAILED'}**${lm.preset.carriedOver ? ' (measured in an earlier run)' : ''}.`);
      if (lm.preset.presetsFileUnchanged === false) L.push(`- **That measurement damaged presets.json.** It saved and deleted a temporary preset with WLED's in-place API calls, and afterwards the file differed from the backup (data/${lm.preset.backup}). The capability test no longer writes presets at all; see the appendix.`);
    } else {
      L.push('- Switching from inside a preset is not part of this test, because it would have to write presets.json. Saving a show (Show tab) writes the file as a whole, verifies it byte for byte and is where the preset path gets checked.');
    }
    L.push(`- Temporary files removed: ${lm.deleteWorks ? 'yes' : `**no - still on the controller: ${lm.leftover.join(', ')}**`}.`);
    if (lm.slotProbe) L.push(`- Slot probe: tried ${lm.slotProbe.tried.length} free slots, the controller accepted a switch to ${lm.slotProbe.accepted.length} of them; highest working slot **ledmap${lm.slotProbe.highestAccepted}.json**${lm.slotProbe.listedCount != null ? `, /json/info listed ${lm.slotProbe.listedCount} maps in total` : ''}.`);
    else L.push('- How many slots can coexist was not probed in this run (it writes up to 17 tiny files; tick "probe slot limit" to include it). TreeMapper needs 6.');
  }
  const v = R.visual || {};
  const vis = (k) => (v[k] ? `**${v[k].answer}** - confirmed by ${v[k].by}` : '_not confirmed by eye yet (Setup > Run capability test > visual checks)_');
  L.push(`- Map really re-orders the physical pixels: ${vis('ledmap-order')}`);
  L.push(`- Visible flicker on a switch: ${vis('ledmap-flicker')}`);

  const s = R.segments || {};
  L.push('', '## 3. Overlapping segments', '');
  if (!s.tested) L.push(`Not tested. ${s.note || s.error || ''}`);
  else {
    L.push(`- Two overlapping segments render at once: **${yn(s.overlapAllowed)}**; at full opacity the upper segment ${s.topCoversBottom ? 'covers the lower one' : 'does NOT simply cover the lower one'}.`);
    L.push(`- Segment opacity (segment brightness) blends with the layer underneath: **${yn(s.opacityBlends)}**${s.opacityBlends ? '' : ' (it only dims the segment)'}.`);
    if (s.hasBlendModeKey) {
      L.push(`- Per-segment blend modes (\`bm\`): ${Object.entries(s.modes).map(([k, ok]) => `${k} ${ok ? 'works' : 'no effect'}`).join(', ')}.`);
      L.push(`- A black pixel in the upper segment is ${s.blackIsOpaqueInTop ? 'opaque' : 'transparent'} in mode Top and ${s.blackIsTransparentInAdd ? 'transparent' : 'opaque'} in mode Add.`);
    } else L.push('- No per-segment blend mode key in this firmware.');
    if (s.interleaveOk != null) L.push(`- Interleaved segments (grouping 1 / spacing 1, offset by one pixel) show two effects on alternating pixels: **${yn(s.interleaveOk)}**.`);
    L.push('', 'Read back from the live view:', '', ...s.evidence.map((e) => `    ${e}`));
  }
  L.push(`- By eye: ${vis('overlap')}`);

  const ml = R.matrixLines || {};
  L.push('', '## 4. 1D effects on a row or column of a 2D matrix', '');
  if (!ml.tested) L.push(`Not tested. ${ml.note || ml.error || ''}`);
  else {
    L.push(`- Single-row segment: the 1D effect ran as a line along that row only: **${yn(ml.rowSegment.onlyThatRow)}** (${ml.rowSegment.litCells} of ${ml.rowSegment.cellsInRow} sampled cells lit at 50%, starting at x=0: ${yn(ml.rowSegment.firstHalf)}).`);
    L.push(`- Single-column segment: line along that column only: **${yn(ml.columnSegment.onlyThatColumn)}** (starting at the top: ${yn(ml.columnSegment.startsAtTop)}).`);
    L.push(`- Whole matrix, expansion "Pixels": effect runs row by row from the top: ${yn(ml.fullMatrixPixels.topHalfLit)}.`);
    L.push(`- Whole matrix, expansion "Bar": pixel 0 is the bottom row: ${yn(ml.fullMatrixBar.bottomHalfLit)}.`);
    L.push('', 'So on the Cylinder layout a one-row segment is a ring around the tree and a one-column segment is a vertical line; on the Front layout they are a horizontal and a vertical line.');
  }

  const r = R.realtime || {};
  L.push('', '## 5. Realtime streaming', '');
  if (!r.tested) L.push(`Not tested. ${r.note || r.error || ''}`);
  else {
    L.push(`- DDP (port 4048): **${r.ddp?.ok ? 'works' : 'FAILED'}** (info.live=${r.ddp?.live}, mode "${r.ddp?.mode}", pixels read back green: ${yn(r.ddp?.pixelsGreen)}).`);
    if (r.ddp?.rates) {
      L.push('', '| target fps | sent fps | fps reported by WLED |', '|---|---|---|');
      for (const x of r.ddp.rates) L.push(`| ${x.target} | ${x.sent} | ${x.reportedByWled ?? '?'} |`);
      L.push('', `- Highest rate WLED confirmed (reported >= 85% of target): **${r.ddp.maxConfirmedFps ?? 'none'} fps**.`);
    }
    L.push(`- After the stream stops WLED left realtime mode after **${r.ddp?.returnAfterStopMs ?? '?'} ms** and returned to its previous state: **${yn(r.ddp?.returnsToPrevious)}**.`);
    L.push(`- Immediate exit with a UDP "timeout 0" packet: ${r.exitByUdpPacketMs != null ? `works (${r.exitByUdpPacketMs} ms)` : 'no effect'}; with JSON \`{"live":false}\`: ${r.exitByJsonMs != null ? `works (${r.exitByJsonMs} ms)` : 'no effect'}.`);
    L.push(`- WLED UDP realtime (DRGB, port 21324): **${r.udp?.ok ? 'works' : 'FAILED'}** (mode "${r.udp?.mode}"), fell back ${r.udp?.returnAfterStopMs ?? '?'} ms after the last packet (timeout byte was 2 s).`);
  }
  L.push(`- By eye: ${vis('realtime')}`);

  const st = R.strategies || {};
  L.push('', '## 6. Which mixing strategies are viable', '');
  L.push('| Strategy | Verdict |', '|---|---|');
  const A = st.A_presetSwitching || {};
  L.push(`| A. Preset switching between layouts | ${A.viable === null || A.viable === undefined ? 'not tested' : A.viable ? `**viable** - ${A.note}${A.viaPreset === false ? ' Switching from a preset failed, shows are disabled.' : ''}` : '**not viable** - ledmap switch could not be confirmed'} |`);
  const B = st.B_segmentLayering || {};
  const bText = { blend: `**full layering** - opacity ${B.opacity ? 'blends' : 'does not blend'}, blend modes: ${B.blendModes?.join(', ') || 'none'}`, interleave: '**interleave only** - overlapping segments cover each other, but alternating-pixel segments mix two effects', cover: '**no real mixing** - the upper segment just covers the lower one', none: '**not available**', unknown: 'not tested' }[B.level || 'unknown'];
  L.push(`| B. Segment layering inside one layout | ${bText} |`);
  const C = st.C_realtime || {};
  L.push(`| C. Realtime engine | ${C.viable === null || C.viable === undefined ? 'not tested' : C.viable ? `**viable** over ${String(C.protocol).toUpperCase()}${C.maxConfirmedFps ? `, up to ${C.maxConfirmedFps} fps confirmed` : ''}; hand-back ${C.safeHandoff ? 'verified' : 'NOT verified'}; fast exit via ${C.fastExit || 'timeout only'}` : '**not viable** - neither DDP nor UDP realtime was accepted'} |`);
  L.push(`| WLED-native 2D layouts (Front / Cylinder ledmaps) | ${st.native2D?.matrixConfigured ? '**ready** - a 2D matrix is configured' : `needs a 2D matrix configured in WLED (opt-in on the Layouts tab; firmware ${st.native2D?.compiledIn ? 'supports' : 'does not support'} 2D)`} |`);
  L.push('', 'The app reads these results at runtime: the Show tab is disabled if A fails, the layer editor only offers opacity / blend modes that passed, and the Live tab picks DDP or UDP accordingly.');

  if (R.errors?.length) L.push('', '## Problems during the run', '', ...R.errors.map((e) => `- ${e}`));
  if (R.leftoverFiles?.length) L.push('', `**Files left on the controller:** ${R.leftoverFiles.join(', ')}`);
  if (R.active) L.push('', `State restored after the tests: ${yn(R.restored)}.`);

  if (known) {
    L.push('', '---', '', known.trim());
  }
  L.push('');
  return L.join('\n');
}

export function writeDoc(R) {
  const md = renderDoc(R);
  const dir = store.docsDir();
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'wled-capabilities.md'), md);
  }
  return md;
}
