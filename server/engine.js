// Mode C: the realtime engine. Renders the layer stack for every pixel at a fixed frame rate and
// streams it to WLED (DDP, falling back to UDP realtime). Stopping hands the tree back to WLED.
import { sleep } from './wled.js';
import { RealtimeSender } from './ddp.js';
import * as store from './store.js';
import { loadFor } from './capabilities.js';
import { Compositor, starterScenes, moreScenes, TOUR, defaultLayer } from '../shared/compositor.js';
import { prepareGeometry } from '../shared/effects.js';
import { parsePalettes, FALLBACK_PALETTES, XMAS_PALETTES } from '../shared/palette.js';
import { finishFrame } from '../shared/power.js';
import { assumedSpiral } from '../shared/recon.js';

export function loadPixels() {
  const cfg = store.loadConfig();
  const saved = store.readJson('pixels.json', null);
  if (saved?.pixels?.length) return saved;
  return assumedSpiral(cfg.pixelCount, cfg.treeHeightM);
}

export function loadScenes() {
  let data = store.readJson('scenes.json', null);
  let dirty = false;
  if (!data || !Array.isArray(data.scenes)) {
    data = { scenes: starterScenes(), playlist: { items: [], crossfade: 2, shuffle: false } };
    dirty = true;
  }
  // Scenes added in later versions are offered once each, so a scene the user deleted stays deleted.
  data.offered = Array.isArray(data.offered) ? data.offered : [];
  for (const s of moreScenes()) {
    if (data.offered.includes(s.id)) continue;
    if (!data.scenes.some((x) => x.id === s.id)) data.scenes.push(s);
    data.offered.push(s.id);
    dirty = true;
  }
  data.playlist = { items: [], crossfade: 2, shuffle: false, ...(data.playlist || {}) };
  if (!data.tourOffered) { // an empty playlist gets the 3D tour, once
    data.tourOffered = true;
    dirty = true;
    if (!data.playlist.items.length) data.playlist.items = TOUR.filter((id) => data.scenes.some((s) => s.id === id)).map((sceneId) => ({ sceneId, seconds: 40 }));
  }
  if (dirty) store.writeJson('scenes.json', data);
  return data;
}

export async function loadPalettes(wled) {
  let list = null;
  try {
    const [names, palx] = await Promise.all([wled.paletteNames(), wled.palx()]);
    list = parsePalettes(names, palx);
    if (list.length) store.writeJson('palettes.json', list, false); else list = null;
  } catch { /* offline: use the last copy */ }
  list = list || store.readJson('palettes.json', null) || FALLBACK_PALETTES;
  return [...list.filter((p) => p.id < 900), ...XMAS_PALETTES]; // the app's Christmas palettes come last
}

export class Engine {
  constructor(ctx) {
    this.ctx = ctx;
    this.running = false;
    this.stats = { frames: 0, fps: 0, mA: 0, limited: false, scale: 1, sendErrors: 0 };
    this.health = { reachable: null, live: null, mode: '', misses: 0, message: '' };
    this.sceneId = null;
    this.playlistOn = false;
    this.error = null;
    this.input = { wand: null, paint: null }; // live input from the Wand and Paint screens
  }

  status() {
    const cfg = store.loadConfig().engine;
    return {
      running: this.running, sceneId: this.sceneId, sceneName: this.scene?.name || null, protocol: this.protocol || null,
      playlist: this.playlistOn, fps: cfg.fps, stats: this.stats, health: this.health, error: this.error,
      settings: cfg, pixelCount: this.G?.n ?? null, assumedMap: !!this.assumed, startedAt: this.startedAt || null,
      stoppedReason: this.stoppedReason || null, notice: this.notice || null,
    };
  }

  async start({ sceneId, scene, playlist = false } = {}) {
    if (this.running) { if (scene || sceneId) this.setScene(scene || sceneId, 1); if (playlist) this.startPlaylist(); return this.status(); }
    const { wled } = this.ctx;
    const cfg = store.loadConfig();
    this.error = null;
    this.stoppedReason = null;
    if (this.ctx.scan?.active || this.ctx.scan?.preview) await this.ctx.scan.end();
    const info = await wled.info();
    const state = await wled.state();
    this.saved = { ledmap: state.ledmap ?? 0, ps: state.ps, pl: state.pl, lor: state.lor ?? 0, bri: state.bri, on: state.on };
    const px = loadPixels();
    this.assumed = !!px.meta?.assumed;
    this.G = prepareGeometry(px.pixels, px.meta?.heightM || cfg.treeHeightM);
    this.palettes = await loadPalettes(wled);
    const deviceCount = info.leds.matrix ? info.leds.matrix.w * info.leds.matrix.h : info.leds.count;
    this.outCount = Math.min(this.G.n, deviceCount);
    this.warning = this.G.n !== deviceCount ? `Map has ${this.G.n} pixels, WLED has ${deviceCount}; sending ${this.outCount}.` : null;
    this.comp = new Compositor(this.G, this.palettes, { viewerAngle: cfg.engine.viewerAngle, input: this.input });
    this.prevComp = null;
    this.bufA = new Float32Array(this.G.n * 3);
    this.bufB = new Float32Array(this.G.n * 3);
    this.out = new Uint8Array(this.G.n * 3);
    this.deviceBri = state.on ? state.bri : state.bri || 128;
    const data = loadScenes();
    this.setScene(scene || sceneId || data.scenes[0]?.id, 0);

    // Realtime data goes through the active ledmap, so stream in native order.
    if (this.saved.ledmap !== 0) await wled.setState({ ledmap: 0 });
    if (this.saved.lor) await wled.setState({ lor: 0 });

    let protocol = cfg.engine.protocol;
    // automatic: what this controller last worked with, else what the capability test found
    if (protocol === 'auto') protocol = cfg.engine.autoProtocol || loadFor(this.ctx)?.strategies?.C_realtime?.protocol || 'ddp';
    this.notice = null;
    this.slowChecks = 0;
    const tryProtocol = async (p) => {
      this.sender?.close();
      this.sender = new RealtimeSender({ ...this.ctx.target(), protocol: p, timeoutS: 2 });
      this.protocol = p;
      for (let k = 0; k < 4; k++) { this.renderAndSend(0.03); await sleep(60); }
      return wled.info().then((i) => !!i.live).catch(() => false);
    };
    let live = await tryProtocol(protocol);
    if (!live && cfg.engine.protocol === 'auto') {
      live = await tryProtocol(protocol === 'ddp' ? 'udp' : 'ddp');
      if (live) store.patchConfig({ engine: { autoProtocol: this.protocol } });
    }
    if (!live) {
      this.sender.close(); this.sender = null;
      await this.handBack();
      this.error = 'WLED did not enter realtime mode. Check "Receive UDP realtime" in WLED Sync settings and that nothing else (live override) is blocking it.';
      throw new Error(this.error);
    }
    this.running = true;
    this.startedAt = Date.now();
    this.last = performance.now();
    this.due = this.last;
    this.fpsWindow = [];
    this.health = { reachable: true, live: true, mode: this.protocol, misses: 0, message: '' };
    this.loop();
    this.watch = setInterval(() => this.checkHealth().catch(() => {}), 2000);
    this.watch.unref?.();
    if (cfg.engine.sleepMinutes > 0) {
      this.sleepTimer = setTimeout(() => this.stop('sleep timer').catch(() => {}), cfg.engine.sleepMinutes * 60000);
      this.sleepTimer.unref?.();
    }
    if (playlist) this.startPlaylist();
    return this.status();
  }

  /** scene: id or scene object. fadeS > 0 crossfades from what is showing now. */
  setScene(ref, fadeS = 0) {
    let scene = ref;
    if (typeof ref === 'string') scene = loadScenes().scenes.find((s) => s.id === ref);
    if (!scene) scene = { id: 'empty', name: 'Empty', layers: [defaultLayer('rainbow')] };
    const same = this.scene && this.scene.id === scene.id;
    if (this.comp && fadeS > 0 && !same && this.running) {
      this.prevComp = this.comp;
      this.comp = new Compositor(this.G, this.palettes, { viewerAngle: this.prevComp.V.angle, input: this.input });
      this.fade = { t: 0, dur: fadeS };
    }
    this.scene = scene;
    this.sceneId = scene.id;
    this.comp?.setScene(scene);
    return scene;
  }

  startPlaylist() {
    this.stopPlaylist();
    const pl = loadScenes().playlist;
    if (!pl.items?.length) return false;
    this.playlistOn = true;
    this.plIndex = -1;
    const step = () => {
      if (!this.playlistOn) return;
      const cur = loadScenes().playlist;
      if (!cur.items?.length) { this.playlistOn = false; return; }
      this.plIndex = cur.shuffle ? Math.floor(Math.random() * cur.items.length) : (this.plIndex + 1) % cur.items.length;
      const item = cur.items[this.plIndex];
      this.setScene(item.sceneId, cur.crossfade ?? 2);
      this.plTimer = setTimeout(step, Math.max(2, item.seconds || 60) * 1000);
      this.plTimer.unref?.();
    };
    step();
    return true;
  }

  stopPlaylist() { this.playlistOn = false; clearTimeout(this.plTimer); }

  highlight(i, holdMs = 6000) { this.hl = { i, until: Date.now() + holdMs }; }

  renderAndSend(dt) {
    const cfg = store.loadConfig().engine; // cached read is cheap; lets sliders act immediately
    this.comp.setViewer(cfg.viewerAngle ?? 0);
    this.comp.render(dt, this.bufA);
    if (this.prevComp && this.fade) {
      this.fade.t += dt;
      const k = Math.min(1, this.fade.t / this.fade.dur);
      this.prevComp.setViewer(cfg.viewerAngle ?? 0);
      this.prevComp.render(dt, this.bufB);
      const a = this.bufA; const b = this.bufB;
      for (let i = 0; i < a.length; i++) a[i] = b[i] + (a[i] - b[i]) * k;
      if (k >= 1) { this.prevComp = null; this.fade = null; }
    }
    if (this.hl) {
      if (Date.now() > this.hl.until) this.hl = null;
      else {
        for (let i = 0; i < this.bufA.length; i++) this.bufA[i] *= 0.06;
        const p = this.hl.i * 3;
        if (p >= 0 && p + 2 < this.bufA.length) { this.bufA[p] = 1; this.bufA[p + 1] = 1; this.bufA[p + 2] = 1; }
      }
    }
    const r = finishFrame(this.bufA, this.out, {
      brightness: cfg.brightness, brightnessCap: cfg.brightnessCap, gamma: cfg.gamma,
      maxCurrentmA: cfg.maxCurrentmA, mAPerPixel: cfg.mAPerPixel, deviceBri: this.deviceBri,
    });
    this.stats.mA = Math.round(r.mA); this.stats.limited = r.limited; this.stats.scale = +r.scale.toFixed(3);
    const frame = this.outCount === this.G.n ? this.out : this.out.subarray(0, this.outCount * 3);
    this.sender?.send(frame).then((ok) => { if (!ok) this.stats.sendErrors++; });
    this.stats.frames++;
  }

  loop() {
    if (!this.running) return;
    const now = performance.now();
    const dt = (now - this.last) / 1000;
    this.last = now;
    try { this.renderAndSend(dt); } catch (e) { this.error = `Render error: ${e.message}`; }
    this.fpsWindow.push(now);
    while (this.fpsWindow.length && now - this.fpsWindow[0] > 2000) this.fpsWindow.shift();
    const w = this.fpsWindow;
    this.stats.fps = w.length > 1 ? +(((w.length - 1) * 1000) / (w[w.length - 1] - w[0])).toFixed(1) : 0;
    const fps = Math.min(120, Math.max(5, store.loadConfig().engine.fps || 30));
    this.due += 1000 / fps;
    if (this.due < now - 200) this.due = now; // fell behind (machine slept): do not burst
    this.timer = setTimeout(() => this.loop(), Math.max(0, this.due - performance.now()));
  }

  async checkHealth() {
    if (!this.running) return;
    let struggling;
    try {
      const info = await this.ctx.wled.info();
      this.health.reachable = true;
      this.health.live = !!info.live;
      this.health.mode = info.lm || '';
      this.health.wledFps = info.leds?.fps;
      struggling = !!info.live && Number.isFinite(info.leds?.fps) && this.stats.fps >= 10 && info.leds.fps < this.stats.fps * 0.5;
      if (!info.live) {
        this.health.misses++;
        this.health.message = 'WLED is reachable but not showing the stream (live override, or another sender).';
        if (this.health.misses === 2) await this.ctx.wled.setState({ lor: 0 }).catch(() => {});
      } else { this.health.misses = 0; this.health.message = ''; }
    } catch (e) {
      struggling = true;
      this.health.reachable = false;
      this.health.live = null;
      this.health.misses++;
      this.health.message = `Stream dropped: ${e.message}. Still sending; it resumes by itself when WLED is back.`;
    }
    // DDP can go live and then choke a controller's network: on the tree (Dec 2026) WLED showed 6 of 30 fps
    // and lost 90% of pings, while WLED's own UDP realtime ran a clean 30 fps. In automatic mode, switch
    // over after three bad checks (6 s) and remember it for next time. Never switches back by itself.
    this.slowChecks = struggling ? (this.slowChecks || 0) + 1 : 0;
    if (this.slowChecks >= 3 && this.protocol === 'ddp' && store.loadConfig().engine.protocol === 'auto') {
      this.sender?.close();
      this.sender = new RealtimeSender({ ...this.ctx.target(), protocol: 'udp', timeoutS: 2 });
      this.protocol = 'udp';
      this.slowChecks = 0;
      store.patchConfig({ engine: { autoProtocol: 'udp' } });
      this.notice = 'WLED was dropping DDP frames, so the stream switched to WLED\'s UDP realtime format (it will start with UDP from now on).';
    }
  }

  /** Give the tree back: leave realtime, restore the ledmap, optionally load a preset. */
  async handBack() {
    const { wled } = this.ctx;
    const cfg = store.loadConfig().engine;
    try { await this.sender?.exit(); } catch { /* best effort */ }
    try {
      await wled.setState({ live: false });
      if (cfg.returnPreset > 0) await wled.setState({ ps: cfg.returnPreset });
      else {
        if (this.saved?.ledmap) await wled.setState({ ledmap: this.saved.ledmap });
        if (this.saved?.lor) await wled.setState({ lor: this.saved.lor });
        // presets and playlists keep running underneath a realtime stream, so nothing to re-load
      }
      return true;
    } catch (e) {
      // Even if this fails, WLED leaves realtime mode by itself after its timeout (2.5 s by default).
      this.error = `Hand-back call failed (${e.message}); WLED will fall back on its own realtime timeout.`;
      return false;
    }
  }

  async stop(reason = 'stopped') {
    if (!this.running) return this.status();
    this.running = false;
    this.stoppedReason = reason;
    clearTimeout(this.timer); clearInterval(this.watch); clearTimeout(this.sleepTimer);
    this.stopPlaylist();
    await this.handBack();
    this.sender?.close(); this.sender = null;
    this.health = { ...this.health, live: false, message: '' };
    return this.status();
  }
}
