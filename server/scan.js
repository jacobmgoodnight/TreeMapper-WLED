// Lights exactly one pixel at a time for the camera scan and the pixel locator.
// Fastest reliable method: a DDP frame from this machine (one UDP packet, no HTTP round trip).
// Falls back to the JSON API's per-LED control ("seg.i") when realtime is not available.
import { sleep } from './wled.js';
import { snapshot, restore, soloSegment, stopPlaylist } from './wledstate.js';
import { RealtimeSender } from './ddp.js';
import * as store from './store.js';
import { loadFor } from './capabilities.js';
import { litIndices } from '../shared/codescan.js';
import { videoSequence } from '../shared/videoscan.js';

export class ScanController {
  constructor(ctx) {
    this.ctx = ctx;
    this.active = false;
    this.method = null;
    this.frame = null;
    this.sender = null;
    this.keepalive = null;
    this.locateTimer = null;
    this.lit = -1;
  }

  status() { return { active: this.active, method: this.method, lit: this.lit, warnings: this.warnings || [] }; }

  /**
   * Stream dark DDP frames until WLED reports realtime mode. One check right after the first packets was
   * not enough on the real tree: over Wi-Fi the first UDP packets can be lost (or held while the
   * computer looks up the controller's address), and WLED may still be finishing the previous hand-back.
   */
  async enterRealtime(maxMs = 4000) {
    const t0 = Date.now();
    let tries = 0;
    while (Date.now() - t0 < maxMs) {
      await this.sender.send(this.frame);
      await sleep(60);
      await this.sender.send(this.frame);
      await sleep(tries < 2 ? 120 : 250);
      tries++;
      const info = await this.ctx.wled.info().catch(() => null);
      if (info?.live) { this.realtimeTries = tries; return true; }
    }
    this.realtimeTries = tries;
    return false;
  }

  ensureAvailable(preview) {
    if (this.preview && this.preview !== preview) {
      throw Object.assign(new Error('A layout preview is running. Stop it before using the scanner.'), { status: 409 });
    }
  }

  async begin(preview) {
    this.ensureAvailable(preview);
    if (this.starting) return this.starting;
    this.starting = this.start();
    try {
      return await this.starting;
    } catch (error) {
      await this.finish();
      throw error;
    } finally {
      this.starting = null;
    }
  }

  async start() {
    if (this.active && this.method === 'json' && this.wantsDdp()) {
      // a previous start fell back to the slow JSON way (e.g. the framing guide); try realtime again
      await this.finish().catch(() => {});
    }
    if (this.active) return this.status();
    const { wled } = this.ctx;
    const cfg = store.loadConfig();
    const info = await wled.info();
    this.snap = await snapshot(wled);
    this.info = info;
    this.warnings = [];
    this.count = info.leds.matrix ? info.leds.matrix.w * info.leds.matrix.h : info.leds.count;
    if (info.leds.count !== cfg.pixelCount && !info.leds.matrix) this.warnings.push(`WLED reports ${info.leds.count} LEDs but the app is set to ${cfg.pixelCount}.`);
    if (info.leds.matrix) this.warnings.push('A 2D matrix is configured in WLED. Scanning assumes the default panel layout (no serpentine, start top-left).');

    // A default ledmap.json would re-order what we light: translate through it.
    this.toLogical = null;
    const def = await wled.readFile('ledmap.json').catch(() => null);
    if (def) {
      try {
        const map = JSON.parse(def).map;
        this.toLogical = new Map(map.map((phys, logical) => [phys, logical]));
        this.warnings.push('The controller has a default ledmap.json; pixels are addressed through it so the scan still sees the physical string order.');
      } catch { /* unreadable: ignore */ }
    }

    this.active = true;
    await stopPlaylist(wled, this.snap.state);
    await wled.setState({ on: true, bri: 255, transition: 0, lor: 0 });
    if ((this.snap.state.ledmap ?? 0) !== 0) await wled.setState({ ledmap: 0 });
    await wled.setState({ seg: soloSegment(info, this.snap.state, {}) });

    let method = this.wantsDdp() ? 'ddp' : 'json';
    if (method === 'ddp') {
      this.frame = new Uint8Array(this.count * 3);
      this.sender = new RealtimeSender({ ...this.ctx.target(), protocol: 'ddp' });
      const live = await this.enterRealtime();
      if (!live) {
        this.sender.close(); this.sender = null; method = 'json';
        this.warnings.push('WLED did not enter realtime mode for DDP (tried for 4 s); using the slower JSON API instead. Check "Receive UDP realtime" in WLED Sync settings.');
      } else {
        this.keepalive = setInterval(() => { this.sender?.send(this.frame); }, 400);
        this.keepalive.unref?.();
      }
    }
    if (method === 'json') await wled.setState({ seg: { id: 0, i: [0, this.count, '000000'] } });
    console.log(`[scan] started: ${method === 'ddp' ? `realtime (DDP), WLED confirmed after ${this.realtimeTries} tr${this.realtimeTries === 1 ? 'y' : 'ies'}` : 'JSON API (slow)'}`);
    this.method = method;
    this.lit = -1;
    return this.status();
  }

  wantsDdp() {
    const m = store.loadConfig().scan.method;
    if (m !== 'auto') return m === 'ddp';
    return loadFor(this.ctx)?.strategies?.C_realtime?.viable !== false;
  }

  idx(i) { return this.toLogical ? this.toLogical.get(i) ?? i : i; }

  /** Light only pixel i at full white; i = -1 turns everything off. */
  async pixel(i) {
    this.ensureAvailable();
    if (!this.active || this.starting) await this.begin();
    const prev = this.lit;
    this.lit = i;
    if (this.method === 'ddp') {
      this.frame.fill(0);
      if (i >= 0 && i < this.count) { const p = this.idx(i) * 3; this.frame[p] = 255; this.frame[p + 1] = 255; this.frame[p + 2] = 255; }
      await this.sender.send(this.frame);
      await this.sender.send(this.frame); // UDP can drop a packet; the frame is idempotent
      return { ok: true, method: 'ddp' };
    }
    const cmd = [];
    if (this.dirty) { cmd.push(0, this.count, '000000'); this.dirty = false; } // after a guide or review picture
    else if (prev >= 0) cmd.push(this.idx(prev), '000000');
    if (i >= 0 && i < this.count) cmd.push(this.idx(i), 'FFFFFF');
    if (cmd.length) await this.ctx.wled.setState({ seg: { id: 0, i: cmd } });
    return { ok: true, method: 'json' };
  }

  /**
   * Fast scan: light a whole coded frame at once ({kind:'none'|'all'|'code', bit, phase}).
   * Many LEDs are on together, so their brightness is lowered to stay inside the current limit.
   */
  async pattern(spec) {
    this.ensureAvailable();
    if (!this.active || this.starting) await this.begin();
    if (this.method !== 'ddp') {
      throw Object.assign(new Error('The fast scan needs realtime (DDP) lighting, which is not available here. Use the thorough scan.'), { status: 400 });
    }
    const cfg = store.loadConfig();
    const n = Math.min(this.count, cfg.pixelCount);
    const on = litIndices(spec, n);
    // Power budget: the higher of the app setting and the limit set in WLED itself (LED preferences,
    // "maximum current"): WLED's own limiter scales the LEDs down to its limit anyway, so this only avoids
    // being dimmer than necessary. Brighter scan LEDs stand out much better against a lit room.
    const wledMax = this.info?.leds?.maxpwr > 0 ? this.info.leds.maxpwr : 0;
    const budget = Math.max(2000, wledMax, cfg.engine.maxCurrentmA || 4000) * 0.8;
    const perLed = cfg.engine.mAPerPixel || 55;
    const level = Math.max(60, Math.min(255, Math.floor((255 * budget) / Math.max(1, on.length * perLed))));
    this.frame.fill(0);
    this.lit = -1;
    for (const i of on) { const p = this.idx(i) * 3; this.frame[p] = level; this.frame[p + 1] = level; this.frame[p + 2] = level; }
    await this.sender.send(this.frame);
    await this.sender.send(this.frame);
    return { ok: true, on: on.length, level };
  }

  /** Framing aid: every `step`-th pixel dim white so the tree outline shows in the preview. */
  async guide(on, step = 4, level = 40) {
    this.ensureAvailable();
    if (!this.active || this.starting) await this.begin();
    this.lit = -1;
    if (this.method === 'ddp') {
      this.frame.fill(0);
      if (on) for (let i = 0; i < this.count; i += step) { this.frame[i * 3] = level; this.frame[i * 3 + 1] = level; this.frame[i * 3 + 2] = level; }
      await this.sender.send(this.frame);
      return { ok: true };
    }
    const hexv = level.toString(16).padStart(2, '0').repeat(3);
    const pairs = [];
    if (on) for (let i = 0; i < this.count; i += step) pairs.push(i, hexv);
    await this.sendPairs(pairs);
    return { ok: true };
  }

  /** JSON fallback: everything off, then [index, colour] pairs in requests small enough for WLED's buffer. */
  async sendPairs(pairs) {
    this.dirty = pairs.length > 0;
    await this.ctx.wled.setState({ seg: { id: 0, i: [0, this.count, '000000'] } });
    for (let k = 0; k < pairs.length; k += 120) await this.ctx.wled.setState({ seg: { id: 0, i: pairs.slice(k, k + 120) } }); // 120: whole pairs
  }

  /**
   * Check a scanned view on the tree itself (as WLED-Mapper's review does): groups of LEDs, each in one
   * colour, e.g. found green and not seen red. Scaled down to stay inside the current budget.
   * groups: [{ color: [r, g, b], leds: [i, ...] }].
   */
  async show(groups, preview) {
    this.ensureAvailable(preview);
    if (!this.active || this.starting) await this.begin(preview);
    this.lit = -1;
    const cfg = store.loadConfig();
    const n = Math.min(this.count, cfg.pixelCount);
    const list = [];
    for (const g of Array.isArray(groups) ? groups : []) {
      const c = (Array.isArray(g.color) ? g.color : [255, 255, 255]).slice(0, 3).map((v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))));
      for (const i of Array.isArray(g.leds) ? g.leds : []) { const k = Number(i); if (Number.isInteger(k) && k >= 0 && k < n) list.push([k, c]); }
    }
    const wledMax = this.info?.leds?.maxpwr > 0 ? this.info.leds.maxpwr : 0;
    const budget = Math.max(2000, wledMax, cfg.engine.maxCurrentmA || 4000) * 0.8;
    let load = 0;
    for (const [, c] of list) load += ((c[0] + c[1] + c[2]) / 765) * (cfg.engine.mAPerPixel || 55);
    const scale = Math.min(1, budget / Math.max(1, load));
    const lv = (v) => Math.round(v * scale);
    if (this.method === 'ddp') {
      this.frame.fill(0);
      for (const [k, c] of list) { const p = this.idx(k) * 3; this.frame[p] = lv(c[0]); this.frame[p + 1] = lv(c[1]); this.frame[p + 2] = lv(c[2]); }
      await this.sender.send(this.frame);
      await this.sender.send(this.frame);
    } else {
      const hex = (c) => c.map((v) => lv(v).toString(16).padStart(2, '0')).join('');
      await this.sendPairs(list.flatMap(([k, c]) => [this.idx(k), hex(c)]));
    }
    return { ok: true, lit: list.length, scale: +scale.toFixed(2) };
  }

  async previewLayout(layout, signal) {
    if (this.active || this.starting || this.preview || this.ctx.engine.running) {
      throw Object.assign(new Error('Stop the current scan or live effect before previewing the layout.'), { status: 409 });
    }
    const job = { stopped: false };
    this.preview = job;
    job.done = this.sweepLayout(layout, job, signal);
    try {
      return await job.done;
    } finally {
      this.preview = null;
    }
  }

  async sweepLayout(layout, job, signal) {
    const { w, h, map } = layout;
    const passes = [
      { size: w, position: (k) => k % w, color: [0, 64, 25] },
      { size: h, position: (k) => Math.floor(k / w), color: [64, 29, 0] },
    ];
    let cancelled = false;
    try {
      await this.begin(job);
      const limit = Math.min(this.count, this.info.leds.count, store.loadConfig().pixelCount);
      if (map.some((i) => i >= limit || (i >= 0 && this.toLogical && !this.toLogical.has(i)))) {
        throw Object.assign(new Error('The layout includes LEDs this controller cannot address. Check the LED count and default map.'), { status: 409 });
      }
      for (const pass of passes) {
        const steps = this.method === 'ddp' ? 16 : 10;
        for (let step = 0; step < steps; step++) {
          if (job.stopped || signal?.aborted) { cancelled = true; break; }
          const center = (step / (steps - 1)) * (pass.size - 1);
          const radius = Math.max(0.75, pass.size * 0.075);
          const leds = [];
          for (let k = 0; k < map.length; k++) {
            if (map[k] >= 0 && Math.abs(pass.position(k) - center) <= radius) leds.push(map[k]);
          }
          await this.show([{ color: pass.color, leds }], job);
          await sleep(this.method === 'ddp' ? 105 : 170);
        }
        if (cancelled) break;
      }
    } finally {
      const restored = await this.finish();
      if (!restored.ok) throw new Error(`Could not restore the previous WLED state: ${restored.reason}`);
    }
    return { ok: true, cancelled };
  }

  /**
   * Video scan: loop the light sequence (marker + all code frames, each held slotMs) until stopped or
   * `maxMs` has passed. Timed from an absolute schedule so it does not drift.
   */
  async startSequence({ slotMs = 500, maxMs = 15 * 60e3 } = {}) {
    this.stopSequence();
    await this.begin();
    if (this.method !== 'ddp') throw Object.assign(new Error('The video scan needs realtime (DDP) lighting, which WLED did not accept. Check "Receive UDP realtime" in WLED Sync settings.'), { status: 400 });
    const cfg = store.loadConfig();
    const seq = videoSequence(Math.min(this.count, cfg.pixelCount), slotMs);
    const t0 = Date.now() + 300;
    const run = { seq, startedAt: t0, k: 0, timer: null };
    this.sequence = run;
    this.lastSequence = { n: seq.n, slotMs };
    const tick = () => {
      if (this.sequence !== run) return;
      if (Date.now() - t0 > maxMs) { this.end().catch(() => {}); return; }
      const slot = seq.slots[run.k % seq.slots.length];
      this.pattern(slot).catch(() => {});
      run.k++;
      run.timer = setTimeout(tick, Math.max(0, t0 + run.k * slotMs - Date.now()));
    };
    run.timer = setTimeout(tick, Math.max(0, t0 - Date.now()));
    console.log(`[scan] video light sequence started: ${seq.slots.length} patterns x ${slotMs} ms = ${(seq.cycleMs / 1000).toFixed(1)} s per cycle`);
    return this.sequenceStatus();
  }

  stopSequence() {
    if (!this.sequence) return;
    clearTimeout(this.sequence.timer);
    this.sequence = null;
  }

  sequenceStatus() {
    const s = this.sequence;
    return s ? { running: true, slotMs: s.seq.slotMs, cycleMs: s.seq.cycleMs, patterns: s.seq.slots.length, n: s.seq.n, runningForMs: Date.now() - s.startedAt } : { running: false };
  }

  async end() {
    if (this.preview) {
      this.preview.stopped = true;
      return this.preview.done;
    }
    await this.starting?.catch(() => {});
    return this.finish();
  }

  async finish() {
    this.stopSequence();
    clearTimeout(this.locateTimer);
    if (!this.active) return { ok: true };
    this.active = false;
    clearInterval(this.keepalive);
    this.keepalive = null;
    if (this.sender) { await this.sender.exit().catch(() => {}); this.sender.close(); this.sender = null; }
    const r = await restore(this.ctx.wled, this.snap);
    this.lit = -1; this.dirty = false;
    return r;
  }

  /** Pixel locator: light one pixel for a few seconds, then hand the tree back. */
  async locate(i, holdMs = 6000) {
    if (this.ctx.engine?.running) { this.ctx.engine.highlight(i, holdMs); return { ok: true, via: 'engine' }; }
    await this.pixel(i);
    clearTimeout(this.locateTimer);
    this.locateTimer = setTimeout(() => { this.end().catch(() => {}); }, holdMs);
    this.locateTimer.unref?.();
    return { ok: true, via: this.method };
  }
}
