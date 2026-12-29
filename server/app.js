// Express app: serves the phone UI and proxies everything WLED-related (the page is HTTPS, WLED is HTTP).
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import * as store from './store.js';
import { Wled, WledError, sleep } from './wled.js';
import { discoverWled } from './discovery.js';
import { startSimulator } from './simulator/wled-sim.js';
import { ScanController } from './scan.js';
import { decodeVideo, findTools, assessVideo } from './video.js';
import { Engine, loadPixels, loadScenes, loadPalettes } from './engine.js';
import * as caps from './capabilities.js';
import { planShow, writeShow, removeShow, SHOW_TEMPLATES, parsePresets, usedIds, listPresetBackups, comparePresetsBackup, restorePresetsBackup } from './presets.js';
import { buildLayerState, layeringSupport, LAYER_COMBOS } from './layering.js';
import { snapshot, restore, soloSegment, stopPlaylist } from './wledstate.js';
import { reconstruct, applyEdits, pixelsToCsv, viewAngles, refineAngles } from '../shared/recon.js';
import { chooseStartAngles } from '../shared/turnmeter.js';
import { recommendScanView } from '../shared/viewguide.js';
import { buildLayouts, ledmapJson, scanFrontGrid, validateLedmap } from '../shared/layouts.js';
import { effectList, prepareGeometry } from '../shared/effects.js';
import { paintStroke, encodeBrushes, encodePaint, projectPainting } from '../shared/interactive.js';
import { looksStatus, planOnDevice, applyOnDevice } from './wledlooks.js';
import { listRecordings, recordingPath, makeRecording, deleteRecording, imageSupport, putOnWled, playOnWled, removeFromWled, filesOnWled, sendFavourites, sceneHash } from './recordings.js';
import { BLEND_MODES, MASK_TYPES, defaultLayer, wandScene } from '../shared/compositor.js';

export async function createContext({ forceSim = false } = {}) {
  const ctx = { sim: null, forceSim, log: [] };
  ctx.simActive = () => forceSim || store.loadConfig().sim.wled;
  ctx.ensureSim = async () => {
    const cfg = store.loadConfig();
    const want = ctx.simActive();
    const matrix = cfg.sim.matrix ? { w: cfg.layouts.gridW, h: cfg.layouts.gridH } : null;
    const key = `${cfg.pixelCount}|${cfg.sim.profile}|${cfg.sim.seed}|${JSON.stringify(matrix)}`;
    if (ctx.sim && (!want || ctx.simKey !== key)) {
      if (ctx.engine?.running) await ctx.engine.stop('simulator restarted');
      await ctx.sim.stop(); ctx.sim = null;
    }
    if (want && !ctx.sim) {
      ctx.sim = await startSimulator({ ledCount: cfg.pixelCount, profile: cfg.sim.profile, seed: cfg.sim.seed, matrix });
      ctx.simKey = key;
    }
    return ctx.sim;
  };
  ctx.target = () => {
    const cfg = store.loadConfig();
    if (ctx.sim) return { host: ctx.sim.host, ddpPort: ctx.sim.ddpPort, udpPort: ctx.sim.udpPort, timeoutMs: 4000 };
    return cfg.wled;
  };
  ctx.wled = new Wled(() => ctx.target());
  ctx.scan = new ScanController(ctx);
  ctx.engine = new Engine(ctx);
  ctx.capsCtx = (extra = {}) => ({ wled: ctx.wled, target: ctx.target(), sim: ctx.sim, simulated: !!ctx.sim, ...extra });
  ctx.shutdown = async () => {
    try { await ctx.engine.stop('server shutting down'); } catch { /* best effort */ }
    try { await ctx.scan.end(); } catch { /* best effort */ }
    try { await ctx.sim?.stop(); } catch { /* best effort */ }
  };
  await ctx.ensureSim();
  return ctx;
}

// A Christmas setup can stay up into January. The next scan season starts July 1.
function scanSeason(date = new Date()) {
  return date.getFullYear() - (date.getMonth() < 6 ? 1 : 0);
}

function mapSeason(meta) {
  return meta?.scanSeason ?? scanSeason(new Date(meta?.createdAt));
}

// The browser may leave a replacement preview open while another device changes the setup.
function videoSetup(cfg, season = scanSeason()) {
  return JSON.stringify([season, cfg.pixelCount, cfg.views, cfg.rotation, cfg.scan.minConfidence]);
}

function scanFile(view, season = scanSeason()) {
  const name = `view${view}.json`;
  const current = path.join('scans', String(season), name);
  if (store.exists(current)) return current;
  // Existing installations stored all views directly in scans/. Keep this season's progress.
  const legacy = path.join('scans', name);
  const scan = store.readJson(legacy);
  return scan && scanSeason(new Date(scan.startedAt || scan.finishedAt || scan.savedAt)) === season ? legacy : current;
}

function loadScans(cfg, season = scanSeason()) {
  const out = [];
  for (let k = 0; k < cfg.views; k++) out.push(store.readJson(scanFile(k, season), null));
  return out;
}

function savePixels(result) {
  const edits = store.readJson('edits.json', { decisions: {}, overrides: {}, mirror: false });
  const final = applyEdits(result, edits);
  store.writeJson('pixels.json', final);
  store.writeText('pixels.csv', pixelsToCsv(final.pixels));
  return final;
}

function saveLayoutFiles(built) {
  const cfg = store.loadConfig();
  for (const l of built.layouts) if (l.map) store.writeText(path.join('ledmaps', l.file), ledmapJson(l, { includeDims: cfg.layouts.includeDims }));
  store.writeJson('layouts.json', { ...built, generatedAt: new Date().toISOString() }, false);
}

function makeLayouts(cfg, frontView, map = loadPixels(), slots) {
  const built = buildLayouts(map.pixels, cfg.layouts);
  built.assumedMap = !!map.meta.assumed;
  if (frontView == null) return built;

  const season = scanSeason();
  const scan = Number.isInteger(frontView) && (slots || loadScans(cfg, season))[frontView];
  if (!scan?.finishedAt) {
    throw Object.assign(new Error('Finish this camera view before building its 2D layout.'), { status: 409 });
  }
  const layout = built.layouts.find((l) => l.id === 'L4');
  const grid = scanFrontGrid(scan, cfg.pixelCount, { w: layout.w, h: layout.h, minConfidence: cfg.scan.minConfidence });
  if (!grid) throw Object.assign(new Error('At least six visible LEDs are needed to build a grid from a camera view.'), { status: 409 });
  const validity = validateLedmap(grid.map, cfg.pixelCount, { expectLength: layout.count, allowGaps: true });
  layout.map = grid.map;
  layout.valid = validity.ok;
  layout.errors = validity.errors;
  layout.params = { sourceView: frontView };
  layout.stats = {
    placed: grid.placed, dropped: grid.dropped, moved: grid.moved, maxShift: grid.maxShift,
    fill: grid.placed / layout.count, omitted: grid.omitted,
  };
  layout.desc = `Directly from camera view ${frontView + 1}. Only LEDs visible in that picture are included.`;
  built.frontView = frontView;
  built.frontScanSeason = season;
  built.assumedMap = false;
  if (map.meta.assumed || mapSeason(map.meta) !== season || map.pixels.length !== cfg.pixelCount) {
    built.layouts = built.layouts.filter((l) => l.id === 'L0' || l.id === 'L4');
  }
  return built;
}

export function createApp(ctx) {
  const app = express();
  app.use(express.json({ limit: '8mb' }));
  const wrap = (fn) => (req, res) => {
    Promise.resolve(fn(req, res)).then((out) => { if (out !== undefined && !res.headersSent) res.json(out); }).catch((e) => {
      const status = e instanceof WledError ? (e.kind === 'config' ? 400 : 502) : e.status || 500;
      if (!res.headersSent) res.status(status).json({ error: e.message, kind: e.kind || 'error' });
    });
  };
  const wled = ctx.wled;

  // ---------- static ----------
  app.use(['/shared', '/studio/shared'], express.static(path.join(store.ROOT, 'shared')));
  app.use('/vendor/three', express.static(path.join(store.ROOT, 'node_modules', 'three')));
  app.use(express.static(path.join(store.ROOT, 'public')));

  // ---------- config / status ----------
  const { version } = JSON.parse(fs.readFileSync(path.join(store.ROOT, 'package.json'), 'utf8'));
  app.get('/api/version', wrap(() => ({ version, desktop: ctx.desktop || null })));
  app.get('/api/config', wrap(() => ({ config: store.loadConfig(), forceSim: ctx.forceSim, simActive: !!ctx.sim })));
  app.post('/api/config', wrap(async (req) => {
    const cfg = store.patchConfig(req.body || {});
    await ctx.ensureSim();
    return { config: cfg, simActive: !!ctx.sim };
  }));
  app.get('/api/status', wrap(async () => {
    const cfg = store.loadConfig();
    const scans = loadScans(cfg).map((s, k) => (s ? { view: k, found: s.points.filter((p) => p.conf >= cfg.scan.minConfidence).length, total: s.points.length, done: !!s.finishedAt, angleDeg: s.angleDeg } : null));
    const px = store.readJson('pixels.json', null);
    return {
      simActive: !!ctx.sim, simCamera: ctx.forceSim || cfg.sim.camera, scans, hasPixels: !!px, pixelMeta: px?.meta || null,
      hasLayouts: store.exists('layouts.json'), capabilities: caps.loadFor(ctx)?.strategies || null, capsSource: caps.loadFor(ctx)?.source || null,
      engine: ctx.engine.status(), scan: ctx.scan.status(),
    };
  }));
  app.post('/api/wled/test', wrap(async () => {
    const t0 = performance.now();
    const info = await wled.info();
    const state = await wled.state();
    return { ok: true, ms: Math.round(performance.now() - t0), name: info.name, ver: info.ver, leds: info.leds.count, matrix: info.leds.matrix || null, live: info.live, ledmap: state.ledmap ?? null, simulated: !!ctx.sim };
  }));
  app.get('/api/discover', wrap(async () => ({ found: await discoverWled({ timeoutMs: 2500 }) })));
  app.get('/api/wled/lists', wrap(async () => {
    const [effects, palettes, fxdata] = await Promise.all([wled.effects(), wled.paletteNames(), wled.fxdata()]);
    const flag = (i) => String(fxdata[i] || '').split(';')[3] || '1';
    return { effects: effects.map((name, id) => ({ id, name, d2: flag(id).includes('2'), d1: !flag(id).includes('2') || flag(id).includes('1'), audio: /[vf]/.test(flag(id)) })).filter((e) => e.name !== 'RSVD' && e.name !== '-'), palettes: palettes.map((name, id) => ({ id, name })) };
  }));
  app.get('/api/palettes', wrap(async () => ({ palettes: await loadPalettes(wled) })));

  // Raw pass-through for anything else the UI wants to read from WLED (same target only).
  app.all('/wled/*', wrap(async (req, res) => {
    const sub = req.originalUrl.replace(/^\/wled/, '');
    const r = await wled.request(sub, { method: req.method, raw: true, body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body || {}), headers: { 'Content-Type': 'application/json' } });
    res.status(r.status).type(r.headers.get('content-type') || 'text/plain').send(Buffer.from(await r.arrayBuffer()));
  }));

  // ---------- Phase 0 ----------
  let capsRun = { running: false, log: [], error: null };
  app.get('/api/caps', wrap(() => ({ results: caps.loadFor(ctx), other: caps.load() && !caps.loadFor(ctx) ? { source: caps.load().source, host: caps.load().host } : null, run: capsRun, visualTests: caps.VISUAL_TESTS })));
  app.post('/api/caps/run', wrap(async (req) => {
    if (capsRun.running) return { started: false, run: capsRun };
    if (ctx.engine.running) await ctx.engine.stop('capability test');
    if (ctx.scan.active) await ctx.scan.end();
    capsRun = { running: true, log: [], error: null };
    const c = ctx.capsCtx({ probeSlots: !!req.body?.probeSlots, log: (m) => capsRun.log.push(m) });
    caps.runPhase0(c, { active: req.body?.active !== false })
      .catch((e) => { capsRun.error = e.message; })
      .finally(() => { capsRun.running = false; });
    return { started: true };
  }));
  app.post('/api/caps/visual/start', wrap(async (req) => {
    if (ctx.engine.running) await ctx.engine.stop('capability test');
    return caps.startVisual(ctx.capsCtx(), req.body.kind);
  }));
  app.post('/api/caps/visual/answer', wrap(async (req) => ({ results: await caps.finishVisual(ctx.capsCtx(), req.body.kind, req.body.answer ?? null) })));

  // ---------- scanning ----------
  app.post('/api/scan/begin', wrap(async () => { if (ctx.engine.running) await ctx.engine.stop('scan'); return ctx.scan.begin(); }));
  app.post('/api/scan/pixel', wrap((req) => ctx.scan.pixel(Number(req.body.i))));
  app.post('/api/scan/guide', wrap((req) => ctx.scan.guide(!!req.body.on)));
  app.post('/api/scan/show', wrap(async (req) => { if (ctx.engine.running) await ctx.engine.stop('scan'); return ctx.scan.show(req.body?.groups); }));
  // Turn meter: a phone lying on the tree stand (turn.html) reports how far the tree has turned, so the
  // scanning phone can record it with each view. Kept in memory only.
  let turn = null;
  app.get('/api/turn', (req, res) => res.json({ turn: turn && Date.now() - turn.at < 30 * 60e3 ? { ...turn, ageS: Math.round((Date.now() - turn.at) / 1000) } : null }));
  app.post('/api/turn', (req, res) => {
    const deg = Number(req.body?.deg);
    if (req.body?.clear) { turn = null; return res.json({ ok: true }); }
    if (!Number.isFinite(deg) || Math.abs(deg) > 3600) return res.status(400).json({ error: 'deg must be a number of degrees' });
    turn = { deg: +deg.toFixed(1), at: Date.now(), still: !!req.body?.still, mode: 'tree' };
    res.json({ ok: true });
  });
  app.post('/api/scan/pattern', wrap((req) => {
    const b = req.body || {};
    const spec = b.kind === 'code' ? { kind: 'code', bit: Number(b.bit) | 0, phase: Number(b.phase) ? 1 : 0 } : { kind: b.kind === 'all' ? 'all' : 'none' };
    return ctx.scan.pattern(spec);
  }));
  app.post('/api/scan/end', wrap(() => ctx.scan.end()));

  // ---------- video scan: the tree loops a light sequence, the phone's Camera app records it ----------
  app.get('/api/scan/sequence', wrap(() => ({ ...ctx.scan.sequenceStatus(), videoSupported: !!findTools() })));
  app.post('/api/scan/sequence', wrap(async (req) => {
    if (!req.body?.on) { await ctx.scan.end(); return ctx.scan.sequenceStatus(); }
    if (ctx.engine.running) await ctx.engine.stop('scan');
    return ctx.scan.startSequence({ slotMs: Math.max(250, Math.min(1500, Number(req.body.slotMs) || 500)) });
  }));
  // the video file itself as the request body (any video type); decoded on this computer with ffmpeg
  app.post('/api/scan/video', async (req, res) => {
    const dir = store.dataPath('videos');
    fs.mkdirSync(dir, { recursive: true });
    const ext = /quicktime/.test(req.headers['content-type'] || '') ? 'mov' : /webm/.test(req.headers['content-type'] || '') ? 'webm' : 'mp4';
    const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}__view${Number(req.query.view) + 1 || 0}.${ext}`);
    try {
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(file);
        let bytes = 0;
        req.on('data', (c) => { bytes += c.length; if (bytes > 1.5e9) { req.destroy(); reject(Object.assign(new Error('The video is too large (over 1.5 GB). Record about 30 seconds.'), { status: 413 })); } });
        req.pipe(out);
        out.on('finish', resolve); out.on('error', reject); req.on('error', reject);
      });
      const cfg = store.loadConfig();
      const last = ctx.scan.lastSequence || { n: cfg.pixelCount, slotMs: 500 };
      console.log(`[video] ${path.basename(file)}: ${(fs.statSync(file).size / 1e6).toFixed(1)} MB, decoding…`);
      const view = Number(req.query.view ?? 0);
      if (!Number.isInteger(view) || view < 0 || view >= cfg.views || last.n !== cfg.pixelCount) {
        throw Object.assign(new Error('View or LED count changed. Restart the light sequence and record this view again.'), { status: 409 });
      }
      const season = scanSeason();
      const previous = store.readJson(scanFile(view, season));
      const r = await decodeVideo(file, { n: last.n, slotMs: last.slotMs, short: cfg.scan.procWidth || 480, log: (m) => console.log(`[video] ${m}`) });
      const setup = videoSetup(cfg, season);
      if (setup !== videoSetup(store.loadConfig()) || store.readJson(scanFile(view))?.savedAt !== previous?.savedAt) {
        throw Object.assign(new Error('The saved view or setup changed during decoding. No view was replaced.'), { status: 409 });
      }
      r.quality = assessVideo(r, cfg.pixelCount, cfg.scan.minConfidence, previous);
      r.quality.savedAt = previous?.savedAt ?? null;
      r.quality.setup = setup;
      if (req.query.save === '1') {
        if (r.quality.weaker) {
          throw Object.assign(new Error('The saved view has ' + r.quality.prior + ' reliable LEDs and this video has ' + r.quality.found +
            '. The original was kept. Check framing and exposure, or review the video in the browser.'), { status: 409 });
        }
        const now = new Date().toISOString();
        const scan = {
          view, angleDeg: viewAngles(cfg.views, cfg.rotation === 'left' ? 'left' : 'right')[view] ?? 0, w: r.w, h: r.h, mode: 'video', source: String(req.query.source || 'app').slice(0, 20),
          points: [...r.points.map((p) => ({ ...p, via: 'video' })), ...r.unresolved.map((i) => ({ i, x: 0, y: 0, conf: 0, skipped: true }))],
          coded: r.stats, settings: { ...cfg.scan }, startedAt: now, finishedAt: now,
        };
        store.writeJson(scanFile(view), { ...scan, savedAt: now }, false);
        r.saved = { view, found: r.points.filter((p) => p.conf >= (cfg.scan.minConfidence ?? 0.35)).length };
        console.log(`[video] saved as view ${view + 1}: ${r.saved.found} LEDs`);
      }
      // keep the newest few videos for diagnostics
      const old = fs.readdirSync(dir).sort();
      for (const f of old.slice(0, Math.max(0, old.length - 6))) fs.rmSync(path.join(dir, f), { force: true });
      res.json(r);
    } catch (e) {
      console.log(`[video] failed: ${e.message}`);
      res.status(e.status || 500).json({ error: e.message });
    }
  });
  // Diagnostics: the phone sends the frames of its "can the camera see the LEDs?" check, saved in
  // data/debug (newest 40 kept) with what the camera reported, so a failed scan can be looked at.
  app.post('/api/debug/frame', wrap((req) => {
    const b = req.body || {};
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.dataUrl || ''));
    if (!m) throw Object.assign(new Error('dataUrl must be a JPEG data URL'), { status: 400 });
    const dir = store.dataPath('debug');
    fs.mkdirSync(dir, { recursive: true });
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}__${String(b.name || 'frame').replace(/[^a-z0-9_-]/gi, '').slice(0, 40)}`;
    fs.writeFileSync(path.join(dir, `${name}.jpg`), Buffer.from(m[1], 'base64'));
    fs.appendFileSync(path.join(dir, 'log.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), file: `${name}.jpg`, info: b.info ?? null })}\n`);
    const old = fs.readdirSync(dir).filter((f) => f.endsWith('.jpg')).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 40))) fs.rmSync(path.join(dir, f), { force: true });
    if (b.info?.result) console.log(`[camera check] ${b.info.label} view ${(b.info.view ?? 0) + 1}: ${b.info.result.reason} (${b.info.result.spots} dots, max change ${b.info.result.diffMax}, dark level ${b.info.result.darkMean})`);
    return { ok: true, file: `${name}.jpg` };
  }));
  app.get('/api/scans', wrap(() => ({ scans: loadScans(store.loadConfig()) })));
  app.get('/api/scan/recommendation', wrap(() => {
    const cfg = store.loadConfig();
    const map = loadPixels();
    const season = scanSeason();
    const suggestion = map.meta.assumed || mapSeason(map.meta) !== season
      ? null : recommendScanView(map.pixels, loadScans(cfg, season), cfg.scan.minConfidence);
    return { suggestion };
  }));
  app.put('/api/scans/:view', wrap(async (req) => {
    const view = Number(req.params.view);
    const now = new Date();
    if (req.body?.startedAt && scanSeason(new Date(req.body.startedAt)) !== scanSeason(now)) {
      throw Object.assign(new Error('This view is from an earlier scan season. Reload Scan and capture a fresh view.'), { status: 409 });
    }
    const file = scanFile(view, scanSeason(now));
    const { expectedSavedAt, expectedSetup, ...scan } = req.body;
    if (expectedSetup !== undefined && expectedSetup !== videoSetup(store.loadConfig(), scanSeason(now))) {
      throw Object.assign(new Error('The scan setup changed after decoding. Reload Scan and record a fresh view.'), { status: 409 });
    }
    if (expectedSavedAt !== undefined && expectedSavedAt !== (store.readJson(file)?.savedAt ?? null)) {
      throw Object.assign(new Error('The view changed after review. Reload Scan to see the latest version.'), { status: 409 });
    }
    store.writeJson(file, { ...scan, view, savedAt: now.toISOString() }, false);
    return { ok: true };
  }));
  app.delete('/api/scans/:view', wrap((req) => { store.remove(scanFile(Number(req.params.view))); return { ok: true }; }));
  app.get('/api/sim/camera', wrap((req) => {
    if (!ctx.sim) throw Object.assign(new Error('The WLED simulator is not running; the simulated camera needs it.'), { status: 400 });
    return { leds: ctx.sim.cameraLeds(Number(req.query.angle || 0)) };
  }));

  // ---------- reconstruction ----------
  app.post('/api/reconstruct', wrap(async (req) => {
    const cfg = store.loadConfig();
    const season = scanSeason();
    const slots = loadScans(cfg, season);
    const scans = slots.filter((s) => s?.points?.length);
    if (scans.length < 2) throw Object.assign(new Error('Capture at least two views this season before building the map.'), { status: 409 });
    const previous = store.readJson('pixels.json');
    const repair = req.body?.repair;
    const revision = JSON.stringify([season, cfg.pixelCount, cfg.treeHeightM, cfg.scan.minConfidence,
      cfg.scan.refineAngles, previous?.meta?.createdAt, store.readJson('edits.json'),
      slots.map((s) => s && [s.startedAt, s.savedAt, s.finishedAt, s.angleDeg])]);
    const reject = (msg) => { throw Object.assign(new Error(msg), { status: 409 }); };
    if (req.body?.revision != null && req.body.revision !== revision) reject('The scans or map changed. Review the new results before saving.');
    let changed = [];
    let retried;
    if (repair) {
      const source = slots[repair.view];
      if (!source?.finishedAt || !previous?.meta || mapSeason(previous.meta) !== season ||
          source.savedAt !== repair.savedAt || (!req.body.preview && !req.body.revision)) {
        reject('The original view changed. Return to Check for a new suggestion.');
      }
      const target = recommendScanView(previous.pixels, slots, cfg.scan.minConfidence);
      if (target?.view !== repair.view || !Array.isArray(repair.points)) reject('Return to Check for an updated suggestion.');
      const eligible = new Set(target.indices);
      const updates = new Map(repair.points.filter((p) => eligible.has(p.i) && Number.isFinite(p.conf) &&
        p.conf >= cfg.scan.minConfidence && p.conf <= 1 && !p.skipped && Number.isFinite(p.x) && Number.isFinite(p.y) &&
        p.x >= 0 && p.x < source.w && p.y >= 0 && p.y < source.h).map((p) => [p.i, p]));
      changed = [...updates.keys()];
      if (!changed.length) reject('No usable readings. The original view was kept.');
      const originalIds = new Set(source.points.map((p) => p.i));
      retried = { ...source, points: source.points.map((p) => updates.get(p.i) || p) };
      for (const [i, p] of updates) if (!originalIds.has(i)) retried.points.push(p);
      scans[scans.indexOf(source)] = retried;
    }
    const newSeason = previous?.meta && !previous.meta.assumed && mapSeason(previous.meta) !== season;
    const opts = { n: cfg.pixelCount, heightM: cfg.treeHeightM, minConf: cfg.scan.minConfidence };
    // angle per view: what the turn meter recorded with the view, otherwise the planned one; then
    // fine-tuned from the data (only a little when the meter measured every view)
    const planned = scans.map((s) => s.angleDeg);
    const { start, source, range, ignored } = chooseStartAngles(scans, cfg.scan.minConfidence);
    for (const g of ignored) console.log(`[map] view ${g.view + 1}: turn meter read ${g.readingDeg}°, planned ${g.plannedDeg}° - reading ignored, planned angle used`);
    const solved = cfg.scan.refineAngles !== false ? refineAngles(scans.map((s, k) => ({ ...s, angleDeg: start[k] })), { ...opts, range }) : { angles: start, solved: false, reason: 'turned off' };
    const used = solved.angles;
    const result = reconstruct(scans.map((s, k) => ({ ...s, angleDeg: used[k] })), { ...opts, handedness: req.body?.handedness || 'auto' });
    result.meta.angles = { planned, metered: start.map((a, k) => (source[k] === 'meter' ? a : null)), ignored, measured: scans.map((s) => s.measuredAngleDeg ?? null), used, solved: solved.solved, note: solved.reason || null, gain: solved.gain ?? null };
    const hc = result.meta.heightCheck;
    console.log(`[map] angles ${used.map((a) => Math.round(a)).join('/')}°, fit ${result.meta.rmsPx} px, ${result.meta.counts.tri} placed from 2+ views${hc ? `, ${hc.dropped} detections ignored (height disagreed with the other views)` : ''}`);
    result.meta.scanSeason = season;
    // Keep first sightings and measured depth only when they survive the cross-view checks.
    // Recompute without failed candidates so even a mixed batch preserves the original observations.
    if (repair) {
      const bit = 1 << scans.indexOf(retried);
      const source = slots[repair.view];
      const prior = new Map(source.points.map((p) => [p.i, p]));
      let retained = new Set(changed);
      for (;;) {
        const accepted = new Set([...retained].filter((i) => {
          const p = result.pixels[i];
          const old = previous.pixels[i];
          const gainedDepth = p?.status === 'tri' && old.status !== 'tri';
          const firstSighting = old.status === 'interp' && p?.status === 'single';
          return (gainedDepth || firstSighting) && (p.views & bit) && !(p.glowViews & bit);
        }));
        if (!accepted.size) reject('No retry improved the 3D placement. The original view and map were kept.');
        if (accepted.size === retained.size) break;
        retained = accepted;
        retried.points = retried.points.map((p) => retained.has(p.i) ? p : prior.get(p.i)).filter(Boolean);
        const next = reconstruct(scans.map((s, k) => ({ ...s, angleDeg: used[k] })), opts);
        result.pixels = next.pixels;
        result.meta = { ...next.meta, angles: result.meta.angles, scanSeason: season };
      }
      changed = [...retained];
      if (previous.pixels.some((p) => p.status === 'tri' && result.pixels[p.i]?.status !== 'tri')) {
        reject('This retry would lose other 3D positions. The original view and map were kept.');
      }
    }
    const candidate = newSeason || req.body?.resetEdits ? result : applyEdits(result, store.readJson('edits.json', {}));
    if (req.body?.preview) return { before: previous?.meta, after: candidate.meta, revision, recovered: changed.length };
    // Validate any camera-based layout before committing the replacement scan.
    let refreshed;
    if ((repair || newSeason) && store.exists('layouts.json')) {
      const layouts = store.readJson('layouts.json');
      if (repair) slots[repair.view] = retried;
      const front = !newSeason && layouts?.frontScanSeason === season ? layouts.frontView : null;
      refreshed = makeLayouts(cfg, front, candidate, slots);
    }
    if (repair) store.writeJson(scanFile(repair.view, season), { ...retried, savedAt: new Date().toISOString() }, false);
    store.writeJson('recon.json', result, false);
    if (newSeason || req.body?.resetEdits) store.writeJson('edits.json', { decisions: {}, overrides: {}, mirror: false });
    const final = savePixels(result);
    if (refreshed) saveLayoutFiles(refreshed);
    return final;
  }));
  app.get('/api/pixels', wrap(() => {
    const map = loadPixels();
    return { ...map, meta: { ...map.meta, rescanRequired: !map.meta.assumed && mapSeason(map.meta) !== scanSeason() } };
  }));
  app.get('/api/pixels.csv', (req, res) => { res.type('text/csv').send(store.readText('pixels.csv', '') || pixelsToCsv(loadPixels().pixels)); });
  app.post('/api/pixels/edit', wrap((req) => {
    const recon = store.readJson('recon.json', null);
    if (!recon) throw Object.assign(new Error('Run a reconstruction first.'), { status: 400 });
    const edits = store.readJson('edits.json', { decisions: {}, overrides: {}, mirror: false });
    const b = req.body || {};
    if (b.reset) { edits.decisions = {}; edits.overrides = {}; edits.mirror = false; }
    Object.assign(edits.decisions, b.decisions || {});
    for (const [i, v] of Object.entries(b.overrides || {})) { if (v === null) delete edits.overrides[i]; else edits.overrides[i] = v; }
    if (typeof b.mirror === 'boolean') edits.mirror = b.mirror;
    store.writeJson('edits.json', edits);
    return savePixels(recon);
  }));
  app.post('/api/locate', wrap((req) => ctx.scan.locate(Number(req.body.i))));

  // ---------- layouts ----------
  app.get('/api/layouts', wrap(() => store.readJson('layouts.json', null) || { layouts: null }));
  app.post('/api/layouts/generate', wrap(async (req) => {
    const { frontView, ...settings } = req.body || {};
    const previous = store.readJson('layouts.json');
    const cfg = Object.keys(settings).length ? store.patchConfig({ layouts: settings }) : store.loadConfig();
    const source = frontView !== undefined ? frontView
      : previous?.frontScanSeason === scanSeason() ? previous.frontView : null;
    const built = makeLayouts(cfg, source);
    saveLayoutFiles(built);
    return built;
  }));
  const deviceLayoutStatus = async () => {
    const data = store.readJson('layouts.json', null);
    if (!data) throw Object.assign(new Error('Generate the layouts first.'), { status: 400 });
    const cfg = store.loadConfig();
    const info = await wled.info();
    const items = [];
    for (const l of data.layouts) {
      if (!l.map) continue;
      const ours = ledmapJson(l, { includeDims: cfg.layouts.includeDims });
      const theirs = await wled.readFile(l.file);
      let status = 'new';
      if (theirs !== null) {
        let same = false;
        try { same = JSON.stringify(JSON.parse(theirs).map) === JSON.stringify(l.map); } catch { /* not ours */ }
        let name = null; try { name = JSON.parse(theirs).n || null; } catch { /* unnamed */ }
        status = same ? 'same' : 'exists';
        items.push({ id: l.id, name: l.name, file: l.file, slot: l.slot, kind: l.kind, status, existingName: name, existingBytes: theirs.length, ours: ours.length, mineBefore: String(name || '').startsWith('TM ') });
        continue;
      }
      items.push({ id: l.id, name: l.name, file: l.file, slot: l.slot, kind: l.kind, status, ours: ours.length });
    }
    const defaultMap = (await wled.readFile('ledmap.json')) !== null;
    return { items, matrix: info.leds.matrix || null, ledCount: info.leds.count, defaultMapPresent: defaultMap, fs: info.fs };
  };
  app.get('/api/layouts/device', wrap(deviceLayoutStatus));
  app.post('/api/layouts/upload', wrap(async (req) => {
    const data = store.readJson('layouts.json', null);
    const cfg = store.loadConfig();
    const status = await deviceLayoutStatus();
    const ids = req.body?.ids || status.items.map((i) => i.id);
    const overwrite = new Set(req.body?.overwrite || []);
    const results = [];
    for (const item of status.items.filter((i) => ids.includes(i.id))) {
      const l = data.layouts.find((x) => x.id === item.id);
      if (!l.valid) { results.push({ ...item, result: 'invalid', errors: l.errors }); continue; }
      if (item.status === 'same') { results.push({ ...item, result: 'already-there' }); continue; }
      if (item.status === 'exists') {
        if (!overwrite.has(item.file)) { results.push({ ...item, result: 'needs-confirmation' }); continue; }
        const old = await wled.readFile(item.file);
        item.backup = store.backup(item.file, old, ctx.sim ? 'simulator' : ctx.target().host);
      }
      const body = ledmapJson(l, { includeDims: cfg.layouts.includeDims });
      await wled.upload(l.file, body);
      await sleep(120);
      const back = await wled.readFile(l.file);
      results.push({ ...item, result: back === body ? 'uploaded' : 'verify-failed' });
    }
    return { results };
  }));
  app.post('/api/layouts/preview', wrap(async (req, res) => {
    const layout = store.readJson('layouts.json')?.layouts.find((item) => item.id === req.body?.id);
    if (!layout?.valid || layout.kind !== '2d' || !layout.map.some((i) => i >= 0)) {
      throw Object.assign(new Error('Generate a valid 2D layout before previewing it.'), { status: 400 });
    }
    if (capsRun.running) throw Object.assign(new Error('Wait for the WLED capability test to finish.'), { status: 409 });
    const connection = new AbortController();
    res.once('close', () => connection.abort());
    const result = await ctx.scan.previewLayout(layout, connection.signal);
    if (!res.destroyed) return result;
  }));
  app.post('/api/layouts/preview/stop', wrap(async () => ctx.scan.preview ? ctx.scan.end() : { ok: true }));

  /** Show a layout on the tree now with a neutral effect (or just switch the map when effect is null). */
  app.post('/api/layouts/activate', wrap(async (req) => {
    if (ctx.scan.preview) await ctx.scan.end();
    if (ctx.engine.running) await ctx.engine.stop('layout activated');
    const spec = { layout: req.body.id, layers: [{ effect: req.body.effect ?? 'Rainbow', palette: req.body.palette ?? 'Default', sx: req.body.sx ?? 128, ix: req.body.ix ?? 128 }] };
    const built = await buildLayerState(ctx, spec);
    if (built.state.ledmap) { const f = await wled.readFile(`ledmap${built.state.ledmap}.json`); if (f === null) throw Object.assign(new Error(`ledmap${built.state.ledmap}.json is not on the controller yet. Upload the layouts first.`), { status: 400 }); }
    if (!ctx.nativeSnap) ctx.nativeSnap = await snapshot(wled);
    await stopPlaylist(wled, ctx.nativeSnap.state); // a running playlist would replace the segments again
    await wled.setState(built.state);
    return { ok: true, ...built };
  }));
  /** Back to the string's own order: leave realtime, drop the ledmap, restore the segments we replaced. */
  app.post('/api/native', wrap(async (req) => {
    if (ctx.engine.running) await ctx.engine.stop('back to native');
    if (ctx.scan.active || ctx.scan.preview) await ctx.scan.end();
    await wled.setState({ live: false });
    if (ctx.nativeSnap) { await restore(wled, ctx.nativeSnap); ctx.nativeSnap = null; }
    await wled.setState({ ledmap: 0 });
    if (req.body?.preset > 0) await wled.setState({ ps: Number(req.body.preset) });
    return { ok: true, ledmap: (await wled.state()).ledmap ?? 0 };
  }));

  // 2D matrix: explicit opt-in, because it changes what WLED's default segment is.
  app.get('/api/matrix/plan', wrap(async () => {
    const cfg = store.loadConfig();
    const info = await wled.info();
    const n = cfg.pixelCount;
    const w = cfg.layouts.gridW; const h = cfg.layouts.gridH;
    const divisors = [];
    for (let d = 8; d <= 64; d++) if (n % d === 0) divisors.push(d);
    return {
      current: info.leds.matrix || null, wanted: { w, h }, pixelCount: n, widthsThatDividePixelCount: divisors,
      exactNative: n % w === 0,
      manualSteps: [
        'Open WLED > Config > 2D Configuration.',
        'Strip or panel: choose "2D Matrix".',
        `Number of panels: 1. Panel dimensions (WxH): ${w} x ${h}.`,
        '1st LED: Top / Left, Orientation: Horizontal, Serpentine: unchecked.',
        'Save, then power-cycle or reboot the controller.',
        'Leave LED count in LED Preferences unchanged.',
        'To go back: set "Strip or panel" to "1D Strip" and save.',
      ],
      consequences: [
        'WLED\'s default segment becomes the whole 2D matrix, so presets you saved earlier may look different until they are re-saved.',
        `Native string order still works through a segment that covers ${Math.ceil(n / w)} rows of ${w} (expansion "Pixels"); it is pixel-exact only when the width divides ${n}.`,
        'The realtime engine (Live tab) gives the same front-facing and wrap-around 2D looks without this setting.',
      ],
    };
  }));
  // Both directions go through WLED's own Config > 2D form (/settings/2D, what its settings page posts and
  // what WLED-Mapper uses); it is the only API way back to a 1D strip. cfg.json is backed up first, the
  // controller is rebooted, and the result is read back.
  const rebootAndInfo = async () => {
    await sleep(400);
    await wled.setState({ rb: true }).catch(() => {});
    let info = null;
    for (let k = 0; k < 40 && !info; k++) { await sleep(500); info = await wled.info().catch(() => null); if (info && k < 2) info = null; }
    return info;
  };
  const backupCfg = async () => {
    const cfgText = await wled.readFile('cfg.json');
    return store.backup('cfg.json', cfgText ?? JSON.stringify(await wled.cfg()), ctx.sim ? 'simulator' : ctx.target().host);
  };
  const matrixForm = (w, h) => (w ? { SOMP: '1', MPC: '1', P0B: '0', P0R: '0', P0V: '0', P0X: '0', P0Y: '0', P0W: String(w), P0H: String(h) } : { SOMP: '0', MPC: '1' });

  app.post('/api/matrix/enable', wrap(async (req) => {
    if (req.body?.confirm !== 'ENABLE-2D') throw Object.assign(new Error('Confirmation missing.'), { status: 400 });
    const cfg = store.loadConfig();
    const backup = await backupCfg();
    const w = cfg.layouts.gridW; const h = cfg.layouts.gridH;
    const matches = (info) => !!info?.leds?.matrix && info.leds.matrix.w === w && info.leds.matrix.h === h;
    let via = 'settings form';
    let formError = null;
    await wled.postForm('/settings/2D', matrixForm(w, h)).catch((e) => { formError = e; });
    let info = await rebootAndInfo();
    if (!matches(info)) {
      // older firmware or a locked settings page: the cfg.json route (applies after a reboot)
      via = 'cfg.json';
      await wled.postJson('/json/cfg', { hw: { led: { matrix: { mpc: 1, panels: [{ b: false, r: false, v: false, s: false, x: 0, y: 0, h, w }] } } } });
      info = await rebootAndInfo();
    }
    const ok = matches(info);
    console.log(`[matrix] enable ${w}x${h}: ${ok ? `active (via ${via})` : 'not reported'}${formError ? `; settings form failed: ${formError.message}` : ''}`);
    return { ok, backup, via, matrix: info?.leds?.matrix || null, note: ok ? `Matrix ${w} × ${h} active.` : 'The controller did not report the new matrix. Enter the values by hand (see the manual steps).' };
  }));

  app.post('/api/matrix/disable', wrap(async (req) => {
    if (req.body?.confirm !== 'DISABLE-2D') throw Object.assign(new Error('Confirmation missing.'), { status: 400 });
    const backup = await backupCfg();
    await wled.postForm('/settings/2D', matrixForm(null));
    const info = await rebootAndInfo();
    const ok = !!info && !info.leds?.matrix;
    console.log(`[matrix] back to 1D strip: ${ok ? 'done' : 'not confirmed'}`);
    return { ok, backup, matrix: info?.leds?.matrix || null, note: ok ? 'WLED is a 1D strip again.' : 'The controller still reports a matrix. Set WLED > Config > 2D Configuration > "1D Strip" by hand.' };
  }));

  // ---------- Mode A: preset shows ----------
  // ---------- play: magic wand and painting ----------
  const draft = { strokes: [], geometry: null, front: null };
  const paintBuf = () => {
    const cfg = store.loadConfig();
    const px = ctx.engine.running ? null : loadPixels();
    const G = px ? prepareGeometry(px.pixels, px.meta?.heightM || cfg.treeHeightM) : ctx.engine.G;
    const input = ctx.engine.input;
    const front = cfg.engine.viewerAngle || 0;
    if (G !== draft.geometry || front !== draft.front) {
      const projected = projectPainting(G, draft.strokes, front);
      draft.geometry = G;
      draft.front = front;
      input.paint = projected.paint;
      input.paintBrushes = projected.brushes;
    }
    return input;
  };
  const PLAY_SCENES = {
    wand: (b) => wandScene(!!b?.globe),
    paint: () => ({ id: 'play-paint', name: 'Painting', layers: [{ ...defaultLayer('paint'), id: 'play-paint', params: { live: true, twinkle: 0 } }] }),
    picture: (b) => {
      // a picture being tried out on the Play tab: the phone sends the whole layer (picture + settings)
      const l = b?.layer; const pic = l?.params?.pic;
      if (!pic || typeof pic.data !== 'string' || pic.data.length > 2e6 || !(pic.w > 0 && pic.w <= 64) || !(pic.h > 0 && pic.h <= 64) || !Array.isArray(pic.delays)) throw Object.assign(new Error('No usable picture.'), { status: 400 });
      const d = defaultLayer('picture');
      const params = { ...d.params };
      for (const k of Object.keys(d.params)) if (l.params[k] !== undefined) params[k] = l.params[k];
      params.pic = { w: pic.w, h: pic.h, delays: pic.delays.slice(0, 200).map(Number), data: pic.data };
      return { id: 'play-picture', name: 'Your picture', speed: Number(b.speed) || 1, layers: [{ ...d, id: 'play-picture-0', params }] };
    },
  };
  app.post('/api/play/start', wrap(async (req) => {
    const mode = req.body?.mode;
    if (!PLAY_SCENES[mode]) throw Object.assign(new Error('Unknown mode.'), { status: 400 });
    if (mode === 'paint') paintBuf();
    const scene = PLAY_SCENES[mode](req.body);
    if (ctx.engine.running) {
      if (!String(ctx.engine.sceneId).startsWith('play-')) ctx.engine.playReturn = { sceneId: ctx.engine.sceneId, playlist: ctx.engine.playlistOn };
      ctx.engine.stopPlaylist();
      ctx.engine.setScene(scene, 0.4);
    } else {
      ctx.engine.playReturn = null;
      await ctx.engine.start({ scene });
    }
    return { ok: true, status: ctx.engine.status() };
  }));
  app.post('/api/play/stop', wrap(async () => {
    ctx.engine.input.wand = null;
    const back = ctx.engine.playReturn;
    ctx.engine.playReturn = null;
    if (!ctx.engine.running) return { ok: true };
    if (back?.sceneId) { ctx.engine.setScene(back.sceneId, 1); if (back.playlist) ctx.engine.startPlaylist(); return { ok: true, resumed: back.sceneId }; }
    await ctx.engine.stop('play mode closed');
    return { ok: true };
  }));
  app.post('/api/play/wand', wrap((req) => {
    const b = req.body || {};
    ctx.engine.input.wand = { x: Number(b.x) || 0, y: Number(b.y) || 0, on: b.on !== false, burst: Number(b.burst) || 0, color: Array.isArray(b.color) ? b.color.slice(0, 3).map(Number) : null };
    return { ok: true };
  }));
  app.post('/api/play/paint', wrap((req) => {
    const b = req.body || {};
    const { paint, paintBrushes } = paintBuf();
    if (b.clear) { paint.fill(0); paintBrushes.fill(0); draft.strokes = []; }
    if (Array.isArray(b.points) && b.points.length) {
      const stroke = {
        points: b.points.slice(0, 200).map((p) => ({ x: Number(p.x) || 0, y: Number(p.y) || 0 })),
        color: Array.isArray(b.color) ? b.color.slice(0, 3).map(Number) : [255, 0, 0],
        size: Math.max(0.02, Math.min(0.4, Number(b.size) || 0.08)),
        angle: (Number(b.angle) || 0) - (Number(b.front ?? draft.front) || 0),
        erase: !!b.erase,
        brush: Number(b.brush),
      };
      draft.strokes.push(stroke);
      paintStroke(draft.geometry, paint, { ...stroke, angle: draft.front + stroke.angle, brushes: paintBrushes });
    }
    return { ok: true };
  }));
  app.get('/api/play/paint', wrap(() => {
    const { paint, paintBrushes } = paintBuf();
    return { data: encodePaint(paint), brushes: encodeBrushes(paintBrushes), n: paintBrushes.length, strokes: draft.strokes };
  }));

  // ---------- recordings: scenes as looping GIFs for WLED 16's Image effect ----------
  app.get('/api/recordings', wrap(async () => {
    const support = await imageSupport(ctx).then(({ info, ...s }) => s).catch((e) => ({ ok: false, reason: e.message }));
    const playlists = (await looksStatus(ctx).catch(() => ({ playlists: [] }))).playlists.filter((p) => !String(p.n).startsWith('TM '));
    const onWled = await filesOnWled(ctx);
    let bootPlaylist = null;
    try { const b = JSON.parse(await wled.readFile('cfg.json'))?.def?.ps; if (playlists.some((p) => p.id === b)) bootPlaylist = b; } catch { /* no cfg */ }
    return { list: listRecordings().map((r) => ({ ...r, onWled: onWled ? onWled.includes(r.file) : null })), support, playlists, bootPlaylist };
  }));
  app.post('/api/recordings', wrap(async (req) => {
    const b = req.body || {};
    const scene = b.scene || loadScenes().scenes.find((s) => s.id === b.sceneId);
    if (!scene) throw Object.assign(new Error('Unknown scene.'), { status: 404 });
    const px = loadPixels();
    const cfg = store.loadConfig();
    return makeRecording({
      scene, pixels: px.pixels, heightM: px.meta?.heightM || cfg.treeHeightM, palettes: await loadPalettes(wled),
      seconds: Math.max(5, Math.min(30, Number(b.seconds) || 15)), fps: Math.max(10, Math.min(25, Number(b.fps) || 20)), viewerAngle: cfg.engine.viewerAngle || 0,
    });
  }));
  app.get('/api/recordings/file/:file', (req, res) => {
    try { res.type('image/gif').send(fs.readFileSync(recordingPath(req.params.file))); } catch { res.status(404).end(); }
  });
  app.delete('/api/recordings/:file', wrap((req) => { deleteRecording(req.params.file); return { list: listRecordings() }; }));
  app.post('/api/recordings/wled', wrap(async (req) => {
    const b = req.body || {};
    if (b.confirm !== 'PUT') throw Object.assign(new Error('Confirmation missing.'), { status: 400 });
    if (ctx.engine.running) await ctx.engine.stop('recording put on WLED');
    return putOnWled(ctx, String(b.file), { playlistId: b.playlistId ? Number(b.playlistId) : null, seconds: Math.max(5, Math.min(600, Number(b.seconds) || 30)) });
  }));
  const favJob = { running: false, items: [], error: null, done: false };
  app.get('/api/favourites/wled', wrap(() => favJob));
  app.post('/api/favourites/wled', wrap(async (req) => {
    const b = req.body || {};
    if (b.confirm !== 'SEND') throw Object.assign(new Error('Confirmation missing.'), { status: 400 });
    if (favJob.running) return favJob;
    const data = loadScenes();
    const scenes = (data.playlist.items || []).map((i) => data.scenes.find((s) => s.id === i.sceneId)).filter(Boolean).filter((s, k, a) => a.indexOf(s) === k);
    if (!scenes.length) throw Object.assign(new Error('No favourites yet: star some scenes first.'), { status: 400 });
    const px = loadPixels(); const cfg = store.loadConfig();
    if (ctx.engine.running) await ctx.engine.stop('sending favourites to WLED');
    const render = { pixels: px.pixels, pixelsMeta: px.meta, heightM: px.meta?.heightM || cfg.treeHeightM, palettes: await loadPalettes(wled), viewerAngle: cfg.engine.viewerAngle || 0 };
    sendFavourites(ctx, { scenes, render, playlistId: Number(b.playlistId), seconds: Math.max(5, Math.min(600, Number(b.seconds) || 35)) }, favJob).catch(() => {});
    favJob.running = true;
    return favJob;
  }));
  app.post('/api/recordings/remove', wrap(async (req) => {
    if (req.body?.confirm !== 'REMOVE') throw Object.assign(new Error('Confirmation missing.'), { status: 400 });
    return removeFromWled(ctx, String(req.body.file));
  }));
  app.post('/api/recordings/play', wrap(async (req) => {
    if (ctx.engine.running) await ctx.engine.stop('playing a recording on WLED');
    await playOnWled(ctx, Number(req.body?.presetId));
    return { ok: true };
  }));

  // ---------- WLED versions of the 3D favourites, added to a playlist the user already has ----------
  const looksOpts = (b = {}) => ({ playlistId: Number(b.playlistId), keys: Array.isArray(b.keys) ? b.keys.map(String) : undefined, seconds: Math.max(5, Math.min(600, Number(b.seconds) || 35)) });
  app.get('/api/looks', wrap(() => looksStatus(ctx)));
  app.post('/api/looks/plan', wrap((req) => planOnDevice(ctx, looksOpts(req.body))));
  app.post('/api/looks/apply', wrap((req) => {
    if (req.body?.confirm !== 'ADD') throw Object.assign(new Error('Confirmation missing.'), { status: 400 });
    return applyOnDevice(ctx, looksOpts(req.body));
  }));

  app.get('/api/shows', wrap(async () => {
    const text = await wled.readFile('presets.json').catch(() => null);
    const presets = parsePresets(text) || {};
    return { templates: SHOW_TEMPLATES, saved: store.readJson('shows.json', []), devicePresets: usedIds(presets).map((id) => ({ id, name: presets[id].n || `Preset ${id}`, playlist: !!presets[id].playlist })), caps: caps.loadFor(ctx)?.ledmaps || null, flicker: caps.loadFor(ctx)?.visual?.['ledmap-flicker'] || null };
  }));
  let lastPlan = null;
  app.post('/api/shows/plan', wrap(async (req) => { lastPlan = await planShow(ctx, req.body.show, { startId: Number(req.body.startId) || 100 }); return lastPlan; }));
  app.post('/api/shows/write', wrap(async (req) => {
    if (!lastPlan || req.body?.playlistId !== lastPlan.playlistId) throw Object.assign(new Error('Make a plan first and confirm that exact plan.'), { status: 400 });
    if (ctx.engine.running) await ctx.engine.stop('saving presets');
    const log = [];
    const r = await writeShow(ctx, lastPlan, (m) => log.push(m));
    lastPlan = null;
    return { ...r, log };
  }));
  app.post('/api/shows/remove', wrap((req) => removeShow(ctx, Number(req.body.index))));
  app.post('/api/shows/play', wrap(async (req) => { if (ctx.engine.running) await ctx.engine.stop('preset show'); await wled.setState({ ps: Number(req.body.id) }); return { ok: true }; }));

  // presets.json safety net: is the file on the controller valid, and put a backup back if not
  app.get('/api/presets/health', wrap(async () => {
    const text = await wled.readFile('presets.json');
    const p = parsePresets(text);
    const backups = listPresetBackups(ctx);
    let compare = null;
    const newestValid = backups.filter((b) => b.valid).pop(); // oldest valid backup of this controller = the state before TreeMapper touched anything
    if (newestValid) compare = { file: newestValid.file, ...(await comparePresetsBackup(ctx, newestValid.file)) };
    return { exists: text !== null, valid: p !== null, bytes: text?.length ?? 0, presets: p ? usedIds(p).length : 0, backups, compare };
  }));
  app.post('/api/presets/restore', wrap(async (req) => {
    if (req.body?.confirm !== 'RESTORE') throw Object.assign(new Error('Confirmation missing.'), { status: 400 });
    if (ctx.engine.running) await ctx.engine.stop('restoring presets');
    if (ctx.scan.active) await ctx.scan.end();
    return restorePresetsBackup(ctx, String(req.body.file));
  }));

  // ---------- Mode B: segment layering ----------
  app.get('/api/layers', wrap(() => ({ support: layeringSupport(ctx), combos: LAYER_COMBOS, layouts: (store.readJson('layouts.json', null)?.layouts || []).map((l) => ({ id: l.id, name: l.name, kind: l.kind, slot: l.slot, params: l.params })) })));
  const expandCombo = (spec) => {
    const combo = LAYER_COMBOS.find((c) => c.id === spec.combo);
    if (!combo) return spec;
    const out = { layout: combo.layout, layers: structuredClone(combo.layers) };
    if (combo.mix) {
      const l = store.readJson('layouts.json', null)?.layouts?.find((x) => x.id === 'L6');
      const n = store.loadConfig().pixelCount;
      if (l?.params?.split) { out.layers[0].abs = { start: 0, stop: l.params.split }; out.layers[1].abs = { start: l.params.split, stop: n }; }
    }
    return out;
  };
  app.post('/api/layers/preview', wrap((req) => buildLayerState(ctx, expandCombo(req.body))));
  app.post('/api/layers/apply', wrap(async (req) => {
    if (ctx.engine.running) await ctx.engine.stop('segment layers');
    const built = await buildLayerState(ctx, expandCombo(req.body));
    if (built.state.ledmap) { const f = await wled.readFile(`ledmap${built.state.ledmap}.json`); if (f === null) throw Object.assign(new Error(`ledmap${built.state.ledmap}.json is not on the controller yet. Upload the layouts first.`), { status: 400 }); }
    if (!ctx.nativeSnap) ctx.nativeSnap = await snapshot(wled);
    await stopPlaylist(wled, ctx.nativeSnap.state); // a running playlist would replace the segments again
    await wled.setState(built.state);
    return { ok: true, ...built };
  }));

  // ---------- Mode C: realtime engine, scenes, playlist ----------
  app.get('/api/engine/meta', wrap(() => ({ effects: effectList(), blendModes: BLEND_MODES, maskTypes: MASK_TYPES })));
  app.get('/api/engine/status', wrap(() => ctx.engine.status()));
  app.post('/api/engine/start', wrap((req) => ctx.engine.start(req.body || {})));
  app.post('/api/engine/stop', wrap(() => ctx.engine.stop('stopped by user')));
  app.post('/api/engine/scene', wrap((req) => {
    if (req.body.playlist === false) ctx.engine.stopPlaylist();
    const s = ctx.engine.setScene(req.body.scene || req.body.sceneId, req.body.fade ?? 0);
    return { ok: true, sceneId: s.id, running: ctx.engine.running };
  }));
  let regenTimer = null;
  app.post('/api/engine/settings', wrap((req) => {
    const before = store.loadConfig().layouts.viewerAngle;
    const settings = store.patchConfig({ engine: req.body || {} }).engine;
    // The front moved (Live tab or remote): rebuild the layouts on this computer so Front 2D and the
    // seam follow it. Nothing is sent to WLED; the Layouts tab shows the maps as changed until uploaded.
    if (settings.viewerAngle !== before && store.exists('layouts.json')) {
      clearTimeout(regenTimer);
      regenTimer = setTimeout(() => {
        try {
          const previous = store.readJson('layouts.json');
          const source = previous?.frontScanSeason === scanSeason() ? previous.frontView : null;
          saveLayoutFiles(makeLayouts(store.loadConfig(), source));
        } catch { /* The Layouts tab can regenerate. */ }
      }, 800);
    }
    return { settings };
  }));
  app.post('/api/engine/playlist', wrap((req) => { if (req.body.on) return { on: ctx.engine.running ? ctx.engine.startPlaylist() : false }; ctx.engine.stopPlaylist(); return { on: false }; }));
  app.post('/api/verify', wrap(async (req) => {
    let scene;
    if (req.body.kind === 'facing' || req.body.kind === 'front') {
      const from = req.body.kind === 'front' ? 'front' : 'view 1';
      scene = { id: `verify-${req.body.kind}`, name: req.body.kind === 'front' ? 'Show the front' : 'Verify: facing test', layers: [{ ...defaultLayer('facing'), id: `verify-${req.body.kind}`, params: { from } }] };
    } else {
      const order = { vertical: 'height', angle: 'angle', spiral: 'spiral', string: 'native' }[req.body.kind] || 'height';
      const layer = { ...defaultLayer('band'), id: 'verify', params: { order, width: order === 'height' ? 0.06 : 0.05 }, speed: order === 'spiral' || order === 'native' ? 0.35 : 1 };
      scene = { id: `verify-${order}`, name: `Verify: ${req.body.kind} sweep`, layers: [layer] };
    }
    if (ctx.engine.running) { ctx.engine.stopPlaylist(); ctx.engine.setScene(scene, 0.3); return { ok: true, scene }; }
    await ctx.engine.start({ scene });
    return { ok: true, scene };
  }));
  app.get('/api/scenes', wrap(() => loadScenes()));
  app.put('/api/scenes', wrap((req) => {
    const data = loadScenes();
    if (Array.isArray(req.body.scenes)) data.scenes = req.body.scenes;
    if (req.body.scene) {
      const k = data.scenes.findIndex((s) => s.id === req.body.scene.id);
      if (k >= 0) data.scenes[k] = req.body.scene; else data.scenes.push(req.body.scene);
      if (ctx.engine.running && ctx.engine.sceneId === req.body.scene.id) ctx.engine.setScene(req.body.scene, 0);
    }
    if (req.body.playlist) data.playlist = { ...data.playlist, ...req.body.playlist };
    if (req.body.saveAs || req.body.removeList) {
      const name = String(req.body.saveAs || req.body.removeList).trim().slice(0, 48);
      if (!name) throw Object.assign(new Error('Enter a playlist name.'), { status: 400 });
      data.savedPlaylists = (data.savedPlaylists || []).filter((p) => p.name !== name);
      if (req.body.saveAs) data.savedPlaylists.push({ ...data.playlist, name });
    }
    store.writeJson('scenes.json', data);
    return data;
  }));
  app.delete('/api/scenes/:id', wrap((req) => {
    const data = loadScenes();
    data.scenes = data.scenes.filter((s) => s.id !== req.params.id);
    for (const pl of [data.playlist, ...(data.savedPlaylists || [])]) {
      pl.items = (pl.items || []).filter((i) => i.sceneId !== req.params.id);
    }
    store.writeJson('scenes.json', data);
    return data;
  }));

  // ---------- peek: what WLED itself is rendering (logical order) ----------
  let peek = null;
  app.get('/api/peek', wrap(async () => {
    if (!peek || peek.live.closed) {
      // the callback writes to its own object: frames can still arrive after this peek was closed
      const mine = { frame: null, lastPoll: Date.now() };
      peek = mine;
      mine.live = wled.openLive((f) => { mine.frame = { rgb: Buffer.from(f.rgb).toString('base64'), count: f.count, width: f.width, height: f.height, at: f.at }; });
      mine.timer = setInterval(() => { if (Date.now() - mine.lastPoll > 6000) { mine.live.close(); clearInterval(mine.timer); if (peek === mine) peek = null; } }, 2000);
      mine.timer.unref?.();
      await Promise.race([mine.live.ready, sleep(1500)]);
    }
    const cur = peek;
    cur.lastPoll = Date.now();
    const state = await wled.state().catch(() => null);
    return { frame: cur.frame, ledmap: state?.ledmap ?? 0, on: state?.on ?? null, live: ctx.engine.running };
  }));

  app.use('/api', (req, res) => res.status(404).json({ error: `No such endpoint: ${req.method} ${req.originalUrl}` }));
  return app;
}
