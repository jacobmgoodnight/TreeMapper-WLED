// Simulated WLED controller. Speaks the parts of the API TreeMapper uses, with the same shapes a
// WLED 16.0.1 ESP32 returns (the effect/palette lists and key names in fixtures/wled16.json were read
// from a real controller). The RENDERING BEHAVIOUR here (blending, timing, flicker) is a model, not a
// measurement - the capability test on the real controller is what counts.
import http from 'node:http';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { makeTree, projectTree } from './tree.js';
import { parseDdp } from '../ddp.js';
import { buildLut } from '../../shared/palette.js';
import { clamp, mulberry32, hsv, mod } from '../../shared/util.js';

const FIX = JSON.parse(fs.readFileSync(new URL('./fixtures/wled16.json', import.meta.url), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const is2dFx = (id) => String(FIX.fxdata[id] || '').split(';')[3]?.includes('2') && !String(FIX.fxdata[id]).split(';')[3]?.includes('1');

function toRgb(c) {
  if (typeof c === 'string') {
    const n = parseInt(c.replace('#', '').slice(-6), 16) || 0;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  if (Array.isArray(c)) return [c[0] | 0, c[1] | 0, c[2] | 0];
  return [0, 0, 0];
}

function blend16(bm, b, t) {
  switch (bm) {
    case 1: return b; // Bottom/None
    case 2: return Math.min(255, b + t);
    case 3: return Math.max(0, b - t);
    case 4: return Math.abs(b - t);
    case 5: return (b + t) >> 1;
    case 6: return (b * t) / 255;
    case 7: return Math.min(255, (b * 255) / (t + 1));
    case 8: return Math.max(b, t);
    case 9: return Math.min(b, t);
    case 10: return 255 - ((255 - b) * (255 - t)) / 255;
    case 11: return b < 128 ? (2 * b * t) / 255 : 255 - (2 * (255 - b) * (255 - t)) / 255;
    case 12: return t < 128 ? (2 * b * t) / 255 : 255 - (2 * (255 - b) * (255 - t)) / 255;
    case 13: return ((255 - 2 * t) * b * b) / 65025 + (2 * t * b) / 255;
    case 14: return t >= 255 ? 255 : Math.min(255, (b * 255) / (255 - t));
    case 15: return t <= 0 ? 0 : Math.max(0, 255 - ((255 - b) * 255) / t);
    default: return t; // Top/Default
  }
}

export class WledSim {
  constructor(opts = {}) {
    this.ledCount = opts.ledCount ?? 300;
    this.profile = String(opts.profile ?? '16'); // '16' = blend modes, '15' = top segment overwrites
    this.seed = opts.seed ?? 7;
    this.latency = opts.latencyMs ?? [3, 9];
    this.tree = makeTree(this.ledCount, this.seed);
    this.rnd = mulberry32(this.seed * 31 + 1);
    this.files = new Map();
    this.cfg = {
      id: { name: 'TreeMapper Simulator' },
      hw: { led: { total: this.ledCount, maxpwr: 3000, fps: 42, ins: [{ start: 0, len: this.ledCount, pin: [16], order: 0, rev: false, skip: 0, type: 22, ledma: 55 }] } },
      light: { 'scale-bri': 100, gc: { bri: 1, col: 2.8, val: 2.8 }, tr: { dur: 7 } },
      def: { ps: 0, on: true, bri: 128 },
      if: { live: { en: true, mso: false, rlm: true, port: 5568, timeout: 25, maxbri: false, 'no-gc': true, offset: 0 } },
    };
    if (opts.matrix) this.cfg.hw.led.matrix = { mpc: 1, panels: [{ b: false, r: false, v: false, s: false, x: 0, y: 0, h: opts.matrix.h, w: opts.matrix.w }] };
    this.files.set('presets.json', JSON.stringify({
      0: {},
      1: { n: 'Warm glow', on: true, bri: 128, transition: 7, mainseg: 0, seg: [{ id: 0, start: 0, stop: this.ledCount, fx: 0, col: [[255, 160, 0], [0, 0, 0], [0, 0, 0]] }] },
      2: { n: 'Rainbow wrap', on: true, bri: 128, transition: 7, mainseg: 0, seg: [{ id: 0, start: 0, stop: this.ledCount, fx: 9, sx: 128, ix: 128, pal: 0 }] },
    }));
    this.files.set('cfg.json', JSON.stringify(this.cfg));
    this.bootTime = Date.now();
    this.pmt = 0;
    this.wsClients = new Set();
    this.rt = { active: false, mode: '', until: 0, ip: '', buf: null, frames: [] };
    this.playlist = null;
    this.rebootUntil = 0;
    this.lutCache = new Map();
    this.stats = { requests: 0, ledmapLoads: 0 };
    this.boot();
  }

  // ---------- model ----------
  boot() {
    const m = this.cfg.hw.led.matrix;
    this.matrix = m ? { w: m.panels[0].w, h: m.panels[0].h } : null;
    this.virt = this.matrix ? Math.max(this.matrix.w * this.matrix.h, this.ledCount) : this.ledCount;
    this.L = new Uint8Array(this.virt * 3);
    this.phys = new Uint8Array(this.ledCount * 3);
    this.rt = { active: false, mode: '', until: 0, ip: '', buf: new Uint8Array(this.virt * 3), frames: [] };
    this.s = { on: this.cfg.def.on, bri: this.cfg.def.bri, transition: 7, ps: -1, pl: -1, ledmap: 0, lor: 0, mainseg: 0 };
    this.segs = [this.newSeg(0, {})];
    this.segs[0].fx = 9;
    this.map = null;
    this.stopPlaylist();
    this.enumerateMaps();
    this.loadLedmapNow(0);
    if (this.cfg.def.ps > 0) this.applyPreset(this.cfg.def.ps);
  }

  newSeg(id, o) {
    const full = this.matrix ? { start: 0, stop: this.matrix.w, startY: 0, stopY: this.matrix.h } : { start: 0, stop: this.ledCount, startY: 0, stopY: 1 };
    const seg = {
      id, ...full, grp: 1, spc: 0, of: 0, on: true, frz: false, bri: 255, cct: 127, set: 0, lc: 1,
      col: [[255, 160, 0], [0, 0, 0], [0, 0, 0]], fx: 0, sx: 128, ix: 128, pal: 0, c1: 128, c2: 128, c3: 16,
      sel: id === 0, rev: false, mi: false, o1: false, o2: false, o3: false, si: 0, m12: 0, bm: 0,
      pix: null, layout: null, layoutKey: '', born: Date.now(), sparks: null,
    };
    this.updateSeg(seg, o);
    return seg;
  }

  updateSeg(seg, o) {
    for (const k of ['start', 'stop', 'startY', 'stopY', 'grp', 'spc', 'of', 'bri', 'fx', 'sx', 'ix', 'pal', 'c1', 'c2', 'c3', 'm12', 'set']) {
      if (typeof o[k] === 'number') seg[k] = o[k] | 0;
    }
    if (typeof o.len === 'number' && typeof o.stop !== 'number') seg.stop = seg.start + (o.len | 0);
    if (this.profile === '16' && o.bm !== undefined) seg.bm = clamp(parseInt(o.bm, 10) || 0, 0, 16);
    for (const k of ['on', 'frz', 'sel', 'rev', 'mi', 'o1', 'o2', 'o3']) {
      if (o[k] === 't') seg[k] = !seg[k]; else if (typeof o[k] === 'boolean') seg[k] = o[k];
    }
    if (typeof o.n === 'string') seg.n = o.n;
    if (Array.isArray(o.col)) o.col.forEach((c, k) => { if (k < 3 && c != null && (typeof c === 'string' || c.length)) seg.col[k] = toRgb(c); });
    const maxX = this.matrix ? this.matrix.w : this.ledCount;
    seg.start = clamp(seg.start, 0, maxX); seg.stop = clamp(seg.stop, 0, maxX);
    if (this.matrix) { seg.startY = clamp(seg.startY, 0, this.matrix.h); seg.stopY = clamp(seg.stopY, 0, this.matrix.h); } else { seg.startY = 0; seg.stopY = 1; }
    seg.grp = Math.max(1, seg.grp); seg.spc = Math.max(0, seg.spc);
    if (o.fx !== undefined || o.start !== undefined || o.stop !== undefined) seg.born = Date.now();
    if (Array.isArray(o.i)) this.setIndividual(seg, o.i);
  }

  /** {"i":[idx,col, start,stop,col, ...]} - individual LED control, freezes the segment. */
  setIndividual(seg, list) {
    const lay = this.segLayout(seg);
    if (!seg.pix || seg.pix.length !== lay.len * 3) seg.pix = new Uint8Array(lay.len * 3);
    let k = 0;
    let idx = 0;
    while (k < list.length) {
      let a = idx; let b = idx + 1;
      if (typeof list[k] === 'number') {
        a = list[k++];
        b = a + 1;
        if (typeof list[k] === 'number') b = list[k++];
      }
      if (k >= list.length) break;
      const c = toRgb(list[k++]);
      for (let i = Math.max(0, a); i < Math.min(lay.len, b); i++) { seg.pix[i * 3] = c[0]; seg.pix[i * 3 + 1] = c[1]; seg.pix[i * 3 + 2] = c[2]; }
      idx = b;
    }
    seg.frz = true;
  }

  /** Virtual pixel -> logical indices, for how WLED lays a segment out. */
  segLayout(seg) {
    const key = [seg.start, seg.stop, seg.startY, seg.stopY, seg.grp, seg.spc, seg.of, seg.rev, seg.mi, seg.m12, seg.fx, this.virt].join(',');
    if (seg.layoutKey === key) return seg.layout;
    const cells = [];
    const w = seg.stop - seg.start;
    const h = this.matrix ? seg.stopY - seg.startY : 1;
    let kind = '1d';
    if (this.matrix && w > 0 && h > 0) {
      const W = this.matrix.w;
      const at = (x, y) => (seg.startY + y) * W + seg.start + x;
      if (w > 1 && h > 1) {
        if (is2dFx(seg.fx) || seg.m12 !== 1) {
          kind = is2dFx(seg.fx) ? '2d' : '1d';
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) cells.push([at(x, y)]); // "Pixels": row-major
        } else {
          for (let i = 0; i < h; i++) { const row = []; for (let x = 0; x < w; x++) row.push(at(x, h - 1 - i)); cells.push(row); } // "Bar"
        }
      } else if (h > 1) for (let y = 0; y < h; y++) cells.push([at(0, y)]); // one column: a vertical line
      else for (let x = 0; x < w; x++) cells.push([at(x, 0)]); // one row: a horizontal line
    } else if (w > 0) {
      const gl = seg.grp + seg.spc;
      let vLen = Math.ceil(w / gl);
      const full = vLen;
      if (seg.mi) vLen = (vLen + 1) >> 1;
      for (let i = 0; i < vLen; i++) {
        const out = [];
        const put = (v) => {
          const vi = seg.rev ? full - 1 - v : v;
          for (let j = 0; j < seg.grp; j++) {
            const rel = vi * gl + j;
            if (rel < w) out.push(seg.start + mod(rel + seg.of, w));
          }
        };
        put(i);
        if (seg.mi) put(full - 1 - i);
        cells.push(out);
      }
    }
    seg.layoutKey = key;
    seg.layout = { len: cells.length, cells, kind, w, h };
    return seg.layout;
  }

  lut(palId, col) {
    const key = `${palId}|${col}`;
    let l = this.lutCache.get(key);
    if (!l) {
      l = buildLut(FIX.palx[String(palId)] || FIX.palx['0'], col, palId + 1);
      if (this.lutCache.size > 64) this.lutCache.clear();
      this.lutCache.set(key, l);
    }
    return l;
  }

  renderSeg(seg, now) {
    const lay = this.segLayout(seg);
    const n = lay.len;
    if (!seg.pix || seg.pix.length !== n * 3) { seg.pix = new Uint8Array(n * 3); if (seg.frz) return; }
    if (seg.frz || !n) return;
    const p = seg.pix;
    const t = ((now - this.bootTime) / 1000) * (0.2 + seg.sx / 128);
    const [c0, c1] = seg.col;
    const tmp = [0, 0, 0];
    const palLut = () => this.lut(seg.pal, seg.col);
    const fromPal = (u, k, scale = 1) => {
      const l = palLut();
      const i = (Math.floor(mod(u, 1) * 256) & 255) * 3;
      p[k] = l[i] * 255 * scale; p[k + 1] = l[i + 1] * 255 * scale; p[k + 2] = l[i + 2] * 255 * scale;
    };
    switch (seg.fx) {
      case 0: for (let i = 0; i < n; i++) { p[i * 3] = c0[0]; p[i * 3 + 1] = c0[1]; p[i * 3 + 2] = c0[2]; } break;
      case 8: hsv(t * 0.1, 1, 1, tmp); for (let i = 0; i < n; i++) { p[i * 3] = tmp[0] * 255; p[i * 3 + 1] = tmp[1] * 255; p[i * 3 + 2] = tmp[2] * 255; } break;
      case 9: for (let i = 0; i < n; i++) { hsv(i / n * (0.5 + seg.ix / 128) - t * 0.2, 1, 1, tmp); p[i * 3] = tmp[0] * 255; p[i * 3 + 1] = tmp[1] * 255; p[i * 3 + 2] = tmp[2] * 255; } break;
      case 28: { // Chase
        const width = Math.max(1, Math.round(n * (0.05 + seg.ix / 255 * 0.3)));
        const head = Math.floor(mod(t * 0.4, 1) * n);
        for (let i = 0; i < n; i++) {
          const c = mod(i - head, n) < width ? c1 : null;
          if (c && (c[0] || c[1] || c[2])) { p[i * 3] = c[0]; p[i * 3 + 1] = c[1]; p[i * 3 + 2] = c[2]; } else if (c) { p[i * 3] = 255; p[i * 3 + 1] = 255; p[i * 3 + 2] = 255; } else if (seg.pal) fromPal(i / n, i * 3); else { p[i * 3] = c0[0]; p[i * 3 + 1] = c0[1]; p[i * 3 + 2] = c0[2]; }
        }
        break;
      }
      case 20: { // Sparkle: one random pixel in colour 0 on colour-1 background
        for (let i = 0; i < n; i++) { p[i * 3] = c1[0]; p[i * 3 + 1] = c1[1]; p[i * 3 + 2] = c1[2]; }
        const k = Math.floor(this.rnd() * n) * 3; p[k] = c0[0]; p[k + 1] = c0[1]; p[k + 2] = c0[2];
        break;
      }
      case 98: { // Percent: the first ix% of the segment in colour 0 (growing quickly at high speed)
        const pct = seg.ix;
        const age = (now - seg.born) / 1000;
        const target = pct <= 100 ? Math.round((n * pct) / 100) : Math.round((n * (200 - pct)) / 100);
        const active = Math.min(target, Math.ceil(age * n * (0.5 + seg.sx / 32)));
        for (let i = 0; i < n; i++) {
          const lit = pct <= 100 ? i < active : i >= n - active;
          const c = lit ? c0 : c1;
          p[i * 3] = c[0]; p[i * 3 + 1] = c[1]; p[i * 3 + 2] = c[2];
        }
        break;
      }
      default:
        if (lay.kind === '2d') {
          for (let i = 0; i < n; i++) {
            const x = (i % lay.w) / lay.w; const y = Math.floor(i / lay.w) / lay.h;
            fromPal(0.5 + 0.25 * (Math.sin(x * 6 + t) + Math.sin(y * 7 - t * 0.7)) + t * 0.05, i * 3);
          }
        } else for (let i = 0; i < n; i++) fromPal(i / n - t * 0.15, i * 3);
    }
  }

  tick() {
    const now = Date.now();
    if (this.rebootUntil) {
      if (now < this.rebootUntil) return;
      this.rebootUntil = 0;
      this.boot();
    }
    if (this.rt.active && now > this.rt.until) this.exitRt();
    const L = this.L;
    if (this.rt.active && !this.s.lor) {
      L.set(this.rt.buf);
    } else {
      L.fill(0);
      for (const seg of this.segs) {
        if (!seg.on) continue;
        this.renderSeg(seg, now);
        const lay = seg.layout;
        const op = seg.bri / 255;
        const pix = seg.pix;
        for (let v = 0; v < lay.len; v++) {
          const r = pix[v * 3]; const g = pix[v * 3 + 1]; const b = pix[v * 3 + 2];
          for (const idx of lay.cells[v]) {
            const q = idx * 3;
            if (q + 2 >= L.length) continue;
            if (this.profile === '16') {
              L[q] += (blend16(seg.bm, L[q], r) - L[q]) * op;
              L[q + 1] += (blend16(seg.bm, L[q + 1], g) - L[q + 1]) * op;
              L[q + 2] += (blend16(seg.bm, L[q + 2], b) - L[q + 2]) * op;
            } else { L[q] = r * op; L[q + 1] = g * op; L[q + 2] = b * op; }
          }
        }
      }
    }
    const bri = this.s.on ? this.s.bri / 255 : 0;
    const P = this.phys;
    P.fill(0);
    for (let l = 0; l < this.virt; l++) {
      const ph = this.map ? (l < this.map.length ? this.map[l] : l) : l;
      if (ph < 0 || ph >= this.ledCount) continue;
      P[ph * 3] = L[l * 3] * bri; P[ph * 3 + 1] = L[l * 3 + 1] * bri; P[ph * 3 + 2] = L[l * 3 + 2] * bri;
    }
    if (now - (this.lastLive || 0) >= 64 && this.wsClients.size) { this.lastLive = now; this.sendLive(bri); }
  }

  // ---------- realtime ----------
  enterRt(mode, timeoutMs, ip) {
    if (!this.rt.active) this.rt.buf.fill(0);
    this.rt.active = true; this.rt.mode = mode; this.rt.until = Date.now() + timeoutMs; if (ip) this.rt.ip = ip;
  }

  exitRt() { this.rt.active = false; this.rt.mode = ''; this.rt.ip = ''; this.rt.frames = []; }

  countFrame() {
    const now = Date.now();
    const maxFps = 1000 / (this.ledCount * 0.03 + 1.5); // WS281x: 30 us per pixel plus latch
    const f = this.rt.frames;
    if (f.length && now - f[f.length - 1] < 1000 / maxFps - 1) return; // output still busy: frame dropped
    f.push(now);
    while (f.length && now - f[0] > 1000) f.shift();
  }

  fps() {
    if (this.rt.active) return this.rt.frames.filter((t) => Date.now() - t <= 1000).length;
    return this.s.on ? this.cfg.hw.led.fps : 0;
  }

  onDdp(msg, rinfo) {
    const p = parseDdp(msg);
    if (!p) return;
    this.enterRt('DDP', this.cfg.if.live.timeout * 100, rinfo.address);
    const start = Math.floor(p.offset / 3) * 3;
    const len = Math.min(p.data.length, this.rt.buf.length - start);
    if (len > 0) this.rt.buf.set(p.data.subarray(0, len), start);
    if (p.push) this.countFrame();
  }

  onUdp(msg, rinfo) {
    const proto = msg[0];
    if (proto < 1 || proto > 5 || msg.length < 2) return;
    if (msg[1] === 0) { this.rt.until = 0; return; } // leave realtime immediately
    this.enterRt('UDP', msg[1] * 1000 + 1, rinfo.address);
    const buf = this.rt.buf;
    if (proto === 2) buf.set(msg.subarray(2, 2 + Math.min(msg.length - 2, buf.length)), 0);
    else if (proto === 4) {
      const start = msg.readUInt16BE(2) * 3;
      if (start < buf.length) buf.set(msg.subarray(4, 4 + Math.min(msg.length - 4, buf.length - start)), start);
    } else if (proto === 1) {
      for (let k = 2; k + 3 < msg.length; k += 4) { const q = msg[k] * 3; if (q + 2 < buf.length) { buf[q] = msg[k + 1]; buf[q + 1] = msg[k + 2]; buf[q + 2] = msg[k + 3]; } }
    }
    this.countFrame();
  }

  // ---------- ledmaps, presets, playlists ----------
  enumerateMaps() {
    this.maps = [{ id: 0 }];
    for (let i = 1; i < 16; i++) {
      const f = this.files.get(`ledmap${i}.json`);
      if (f === undefined) continue;
      let n; try { n = JSON.parse(f).n; } catch { /* unnamed */ }
      this.maps.push(n ? { id: i, n } : { id: i });
    }
  }

  loadLedmapNow(n) {
    this.stats.ledmapLoads++;
    if (n < 0 || n >= 16) return false;
    const f = this.files.get(n === 0 ? 'ledmap.json' : `ledmap${n}.json`);
    if (f === undefined) {
      if (n === 0) { this.map = null; this.s.ledmap = 0; }
      return false;
    }
    try {
      const m = JSON.parse(f).map;
      if (!Array.isArray(m) || !m.length) return false;
      this.map = Int32Array.from(m);
      this.s.ledmap = n;
      return true;
    } catch { return false; }
  }

  presets() { try { return JSON.parse(this.files.get('presets.json') || '{}'); } catch { return {}; } }

  applyPreset(id, fromPlaylist = false) {
    const p = this.presets()[id];
    if (!p || !Object.keys(p).length) return false;
    if (!fromPlaylist) this.stopPlaylist();
    const body = { ...p };
    delete body.n; delete body.ql; delete body.psave; delete body.ps;
    if (body.playlist) { this.startPlaylist(body.playlist, id); delete body.playlist; }
    this.applyState(body, { fromPreset: true });
    if (!this.playlist || fromPlaylist) this.s.ps = id;
    return true;
  }

  startPlaylist(pl, id) {
    this.stopPlaylist();
    const ps = Array.isArray(pl.ps) ? pl.ps : [];
    if (!ps.length) return;
    const dur = Array.isArray(pl.dur) ? pl.dur : [pl.dur ?? 100];
    this.playlist = { ps, dur, repeat: pl.repeat || 0, end: pl.end || 0, index: -1, loops: 0, timer: null };
    this.s.pl = id ?? -1;
    const step = () => {
      const P = this.playlist;
      if (!P) return;
      P.index++;
      if (P.index >= P.ps.length) {
        P.index = 0; P.loops++;
        if (P.repeat > 0 && P.loops >= P.repeat) { const end = P.end; this.stopPlaylist(); if (end) this.applyPreset(end); return; }
      }
      this.applyPreset(P.ps[P.index], true);
      const d = dur[Math.min(P.index, dur.length - 1)] ?? 100;
      if (d > 0) { P.timer = setTimeout(step, d * 100); P.timer.unref?.(); }
    };
    step();
  }

  stopPlaylist() {
    if (this.playlist?.timer) clearTimeout(this.playlist.timer);
    this.playlist = null;
    if (this.s) this.s.pl = -1;
  }

  savePreset(id, o) {
    if (id < 1 || id > 250) return;
    const presets = this.presets();
    if (o.o) {
      const copy = { ...o };
      for (const k of ['o', 'v', 'time', 'error', 'psave']) delete copy[k];
      if (!copy.n) copy.n = `${copy.playlist ? 'Playlist' : 'Preset'} ${id}`;
      presets[id] = copy;
    } else {
      presets[id] = { n: o.n || `Preset ${id}`, on: this.s.on, bri: this.s.bri, transition: this.s.transition, mainseg: this.s.mainseg, seg: this.segs.map((s) => this.segJson(s)) };
      if (typeof o.ledmap === 'number') presets[id].ledmap = o.ledmap;
    }
    this.files.set('presets.json', JSON.stringify(presets));
    this.pmt = Math.floor(Date.now() / 1000);
  }

  applyState(o, ctx = {}) {
    if (!o || typeof o !== 'object') return;
    if (o.rb) { this.rebootUntil = Date.now() + 1500; this.stopPlaylist(); for (const c of this.wsClients) c.socket.destroy(); return; }
    if (o.on === 't') this.s.on = !this.s.on; else if (typeof o.on === 'boolean') this.s.on = o.on;
    if (typeof o.bri === 'number') { this.s.bri = clamp(o.bri | 0, 0, 255); if (o.bri === 0) this.s.on = false; }
    if (typeof o.transition === 'number') this.s.transition = o.transition;
    if (typeof o.lor === 'number') this.s.lor = clamp(o.lor, 0, 2);
    if (typeof o.mainseg === 'number') this.s.mainseg = o.mainseg;
    if (typeof o.live === 'boolean') { if (o.live) this.enterRt('', 65000, ''); else this.exitRt(); }
    if (o.seg !== undefined) this.applySegs(o.seg);
    if (typeof o.ledmap === 'number') { if (ctx.fromPreset) this.loadLedmapNow(o.ledmap); else this.pendingLedmap = o.ledmap; }
    if (typeof o.pdel === 'number') { const p = this.presets(); delete p[o.pdel]; this.files.set('presets.json', JSON.stringify(p)); this.pmt = Math.floor(Date.now() / 1000); }
    if (typeof o.psave === 'number') {
      this.savePreset(o.psave, o);
      if (o.playlist) this.startPlaylist(o.playlist, o.psave);
    } else if (o.playlist && !ctx.fromPreset) {
      this.startPlaylist(o.playlist, -1);
    } else if (typeof o.ps === 'number' && o.ps > 0 && !ctx.fromPreset) {
      this.applyPreset(o.ps);
    }
    if (!ctx.fromPreset && o.seg !== undefined && typeof o.psave !== 'number') this.s.ps = this.playlist ? this.s.ps : -1;
  }

  applySegs(segIn) {
    const list = Array.isArray(segIn) ? segIn : [segIn];
    list.forEach((o, k) => {
      if (!o || typeof o !== 'object') return;
      let id = typeof o.id === 'number' ? o.id : Array.isArray(segIn) ? k : null;
      if (id === null) { for (const s of this.segs) if (s.sel) this.updateSeg(s, o); return; }
      if (id < 0 || id >= 32) return;
      let seg = this.segs.find((s) => s.id === id);
      const stop = typeof o.stop === 'number' ? o.stop : typeof o.len === 'number' ? (o.start ?? seg?.start ?? 0) + o.len : undefined;
      if (stop !== undefined && stop <= (o.start ?? seg?.start ?? 0)) { // stop <= start deletes the segment
        this.segs = this.segs.filter((s) => s.id !== id);
        return;
      }
      if (!seg) {
        if (stop === undefined) return;
        seg = this.newSeg(id, o);
        this.segs.push(seg);
        this.segs.sort((a, b) => a.id - b.id);
      } else this.updateSeg(seg, o);
    });
    if (!this.segs.length) this.segs = [this.newSeg(0, {})];
  }

  // ---------- JSON views ----------
  segJson(s) {
    const o = {
      id: s.id, start: s.start, stop: s.stop, ...(this.matrix ? { startY: s.startY, stopY: s.stopY } : {}),
      len: s.stop - s.start, grp: s.grp, spc: s.spc, of: s.of, on: s.on, frz: s.frz, bri: s.bri, cct: s.cct, set: s.set, lc: 1,
      col: s.col.map((c) => [...c]), fx: s.fx, sx: s.sx, ix: s.ix, pal: s.pal, c1: s.c1, c2: s.c2, c3: s.c3,
      sel: s.sel, rev: s.rev, mi: s.mi, o1: s.o1, o2: s.o2, o3: s.o3, si: s.si, m12: s.m12,
    };
    if (this.profile === '16') o.bm = s.bm;
    if (s.n) o.n = s.n;
    return o;
  }

  stateJson() {
    return {
      on: this.s.on, bri: this.s.bri, transition: this.s.transition, bs: 0, ps: this.s.ps, pl: this.s.pl, ledmap: this.s.ledmap,
      nl: { on: false, dur: 60, mode: 1, tbri: 0, rem: -1 }, udpn: { send: false, recv: false, sgrp: 1, rgrp: 0 },
      lor: this.s.lor, mainseg: this.s.mainseg, seg: this.segs.map((s) => this.segJson(s)),
    };
  }

  infoJson() {
    let used = 0;
    for (const v of this.files.values()) used += v.length;
    let sum = 0;
    for (let i = 0; i < this.phys.length; i++) sum += this.phys[i];
    const leds = {
      count: this.matrix ? this.virt : this.ledCount, pwr: Math.round(this.ledCount + (sum / 255) * (55 / 3)), fps: this.fps(),
      maxpwr: this.cfg.hw.led.maxpwr, maxseg: 32, bootps: this.cfg.def.ps, seglc: this.segs.map(() => 1), lc: 1, rgbw: false, wv: 0, cct: 0,
    };
    if (this.matrix) leds.matrix = { w: this.matrix.w, h: this.matrix.h };
    return {
      ver: this.profile === '16' ? '16.0.1-sim' : '0.15.0-sim', vid: this.profile === '16' ? 2606300 : 2412100, cn: 'Simulator', release: 'ESP32',
      leds, str: false, name: this.cfg.id.name, udpport: 21324, simplifiedui: false, live: this.rt.active, liveseg: -1,
      lm: this.rt.active ? this.rt.mode : '', lip: this.rt.active ? this.rt.ip : '', ws: this.wsClients.size,
      fxcount: FIX.effects.length, palcount: FIX.palettes.length, cpalcount: 0, cpalmax: 10, maps: this.maps,
      wifi: { bssid: '00:00:00:00:00:00', rssi: -50, signal: 100, channel: 1 }, fs: { u: Math.ceil(used / 1024), t: 983, pmt: this.pmt },
      ndc: 0, arch: 'esp32', core: 'sim', freeheap: 120000, uptime: Math.floor((Date.now() - this.bootTime) / 1000),
      opt: 79, brand: 'WLED', product: 'Simulator', mac: '0000000051a0', ip: '127.0.0.1',
    };
  }

  // ---------- inspection used by the app's simulated camera and by auto-answered visual checks ----------
  physical() { this.tick(); return this.phys; }
  cameraLeds(viewAngleDeg) { this.tick(); return projectTree(this.tree, this.phys, viewAngleDeg); }

  // ---------- HTTP ----------
  async handle(req, res) {
    this.stats.requests++;
    if (this.rebootUntil && Date.now() < this.rebootUntil) { req.socket.destroy(); return; }
    if (this.rebootUntil) this.tick(); // a real controller answers only once it has booted (with its new settings)
    await sleep(this.latency[0] + this.rnd() * (this.latency[1] - this.latency[0]));
    const url = new URL(req.url, 'http://sim');
    const path = url.pathname;
    const send = (code, body, type = 'application/json') => {
      const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' });
      res.end(data);
    };
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);

    if (req.method === 'GET') {
      if (path === '/json' || path === '/json/') return send(200, { state: this.stateJson(), info: this.infoJson(), effects: FIX.effects, palettes: FIX.palettes });
      if (path === '/json/si') return send(200, { state: this.stateJson(), info: this.infoJson() });
      if (path === '/json/state') return send(200, this.stateJson());
      if (path === '/json/info') return send(200, this.infoJson());
      if (path === '/json/eff') return send(200, FIX.effects);
      if (path === '/json/pal') return send(200, FIX.palettes);
      if (path === '/json/fxdata') return send(200, FIX.fxdata);
      if (path === '/json/cfg') return send(200, this.cfg);
      if (path === '/json/live') return send(501, { error: 4 });
      if (path === '/json/palx') {
        const page = parseInt(url.searchParams.get('page') || '0', 10);
        const per = 8;
        const p = {};
        for (let i = page * per; i < Math.min(FIX.palettes.length, (page + 1) * per); i++) p[i] = FIX.palx[String(i)];
        return send(200, { m: Math.ceil(FIX.palettes.length / per) - 1, p });
      }
      if (path === '/edit') {
        if (url.searchParams.has('list')) return send(200, [...this.files.entries()].map(([name, v]) => ({ name, type: 'file', size: v.length })));
        const func = url.searchParams.get('func');
        const name = (url.searchParams.get('path') || '').replace(/^\/+/, '');
        if (func === 'delete') {
          if (!this.files.has(name)) return send(404, 'Not found', 'text/plain');
          this.files.delete(name); this.enumerateMaps();
          return send(200, 'File deleted', 'text/plain');
        }
        if (func === 'edit' || func === 'download') return this.files.has(name) ? send(200, this.files.get(name), 'text/plain') : send(404, 'Not found', 'text/plain');
        return send(200, '<html><body>simulated file editor</body></html>', 'text/html');
      }
      if (path === '/') return send(200, '<html><body><h1>TreeMapper WLED simulator</h1></body></html>', 'text/html');
      const name = path.replace(/^\/+/, '');
      if (name !== 'wsec.json' && this.files.has(name)) return send(200, this.files.get(name));
      return send(404, 'Not found', 'text/plain');
    }

    if (req.method === 'POST') {
      if (path === '/json' || path === '/json/state' || path === '/json/si') {
        let o;
        try { o = JSON.parse(body.toString('utf8')); } catch { return send(400, { error: 9 }); }
        this.applyState(o);
        if (this.pendingLedmap != null) {
          const n = this.pendingLedmap; this.pendingLedmap = null;
          const f = this.files.get(n === 0 ? 'ledmap.json' : `ledmap${n}.json`);
          await sleep(12 + (f ? f.length / 400 : 0)); // file read + parse on the ESP
          this.loadLedmapNow(n);
        }
        return send(200, o.v ? { state: this.stateJson(), info: this.infoJson() } : { success: true });
      }
      if (path === '/settings/2D') {
        // WLED's Config > 2D Configuration form: SOMP 0 = 1D strip, 1 = 2D matrix (panel 0: P0W x P0H)
        const f = new URLSearchParams(body.toString('utf8'));
        if (f.get('SOMP') === '1') {
          const w = parseInt(f.get('P0W'), 10); const h = parseInt(f.get('P0H'), 10);
          if (!(w > 0 && h > 0)) return send(400, 'bad panel size', 'text/plain');
          this.cfg.hw.led.matrix = { mpc: 1, panels: [{ b: f.get('P0B') === '1', r: f.get('P0R') === '1', v: f.get('P0V') === '1', s: f.has('P0S'), x: 0, y: 0, w, h }] };
        } else delete this.cfg.hw.led.matrix;
        this.files.set('cfg.json', JSON.stringify(this.cfg));
        return send(200, '<html><body>Settings saved.</body></html>', 'text/html'); // takes effect on the next boot here
      }
      if (path === '/json/cfg') {
        let o;
        try { o = JSON.parse(body.toString('utf8')); } catch { return send(400, { error: 9 }); }
        const m = o?.hw?.led?.matrix;
        if (m && Array.isArray(m.panels) && m.panels[0]) this.cfg.hw.led.matrix = { mpc: 1, panels: [{ b: false, r: false, v: false, s: false, x: 0, y: 0, ...m.panels[0] }] }; // applies after reboot
        if (o?.if?.live) Object.assign(this.cfg.if.live, o.if.live);
        if (o?.def) Object.assign(this.cfg.def, o.def);
        this.files.set('cfg.json', JSON.stringify(this.cfg));
        return send(200, { success: true });
      }
      if (path === '/upload') {
        const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(req.headers['content-type'] || '');
        if (!m) return send(400, 'no boundary', 'text/plain');
        const text = body.toString('latin1');
        const fn = /filename="([^"]*)"/.exec(text);
        const startIdx = text.indexOf('\r\n\r\n');
        const endIdx = text.lastIndexOf(`\r\n--${m[1] || m[2]}`);
        if (!fn || startIdx < 0 || endIdx < startIdx) return send(400, 'bad upload', 'text/plain');
        const name = fn[1].replace(/^\/+/, '');
        const raw = Buffer.from(text.slice(startIdx + 4, endIdx), 'latin1');
        this.files.set(name, name.endsWith('.json') ? raw.toString('utf8') : raw); // binary files (GIFs) stay bytes
        if (name.startsWith('ledmap')) this.enumerateMaps();
        if (name === 'presets.json') this.pmt = Math.floor(Date.now() / 1000);
        if (name === 'cfg.json') { try { this.cfg = JSON.parse(this.files.get(name)); } catch { /* keep */ } this.rebootUntil = Date.now() + 1500; }
        return send(200, 'File Uploaded!', 'text/plain');
      }
    }
    if (req.method === 'DELETE' && path === '/edit') {
      const name = (new URLSearchParams(body.toString('utf8')).get('path') || url.searchParams.get('path') || '').replace(/^\/+/, '');
      if (!this.files.has(name)) return send(404, 'Not found', 'text/plain');
      this.files.delete(name); this.enumerateMaps();
      return send(200, '', 'text/plain');
    }
    return send(404, 'Not found', 'text/plain');
  }

  // ---------- minimal websocket server (live view + state) ----------
  upgrade(req, socket) {
    if (!req.url.startsWith('/ws') || (this.rebootUntil && Date.now() < this.rebootUntil)) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const client = { socket, live: false };
    this.wsClients.add(client);
    const drop = () => { this.wsClients.delete(client); socket.destroy(); };
    socket.on('error', drop);
    socket.on('close', drop);
    let pending = Buffer.alloc(0);
    socket.on('data', (d) => {
      pending = Buffer.concat([pending, d]);
      while (pending.length >= 2) {
        const op = pending[0] & 0x0f;
        let len = pending[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (pending.length < 4) return; len = pending.readUInt16BE(2); off = 4; } else if (len === 127) return drop();
        const masked = pending[1] & 0x80;
        if (pending.length < off + (masked ? 4 : 0) + len) return;
        const mask = masked ? pending.subarray(off, off + 4) : null;
        off += masked ? 4 : 0;
        const payload = Buffer.from(pending.subarray(off, off + len));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        pending = pending.subarray(off + len);
        if (op === 8) return drop();
        if (op === 9) { this.wsSend(client, payload, 10); continue; }
        if (op !== 1) continue;
        let o;
        try { o = JSON.parse(payload.toString('utf8')); } catch { continue; }
        if ('lv' in o) { client.live = !!o.lv; this.wsSend(client, '{"success":true}'); } else { this.applyState(o); this.wsSend(client, JSON.stringify({ state: this.stateJson(), info: this.infoJson() })); }
      }
    });
    this.wsSend(client, JSON.stringify({ state: this.stateJson(), info: this.infoJson() }));
  }

  wsSend(client, data, opcode) {
    const payload = typeof data === 'string' ? Buffer.from(data) : data;
    const op = opcode ?? (typeof data === 'string' ? 1 : 2);
    const head = payload.length < 126 ? Buffer.from([0x80 | op, payload.length]) : Buffer.from([0x80 | op, 126, payload.length >> 8, payload.length & 255]);
    try { client.socket.write(Buffer.concat([head, payload])); } catch { /* client gone */ }
  }

  sendLive(bri) {
    const clients = [...this.wsClients].filter((c) => c.live);
    if (!clients.length) return;
    let frame;
    if (this.matrix) {
      const { w, h } = this.matrix;
      const step = w * h > 1024 ? 2 : 1; // big matrices are sub-sampled
      frame = Buffer.alloc(4 + Math.floor(w / step) * Math.floor(h / step) * 3);
      frame[0] = 76; frame[1] = 2; frame[2] = Math.floor(w / step); frame[3] = Math.floor(h / step);
      let q = 4;
      for (let y = 0; y + step <= h; y += step) for (let x = 0; x + step <= w; x += step) { const p = (y * w + x) * 3; frame[q++] = this.L[p] * bri; frame[q++] = this.L[p + 1] * bri; frame[q++] = this.L[p + 2] * bri; }
    } else {
      frame = Buffer.alloc(2 + this.virt * 3);
      frame[0] = 76; frame[1] = 1;
      for (let i = 0; i < this.virt * 3; i++) frame[2 + i] = this.L[i] * bri;
    }
    for (const c of clients) this.wsSend(c, frame);
  }

  // ---------- lifecycle ----------
  async start({ httpPort = 0, ddpPort = 0, udpPort = 0 } = {}) {
    this.server = http.createServer((req, res) => { this.handle(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* closed */ } }); });
    this.server.on('upgrade', (req, socket) => this.upgrade(req, socket));
    await new Promise((r) => this.server.listen(httpPort, '127.0.0.1', r));
    this.httpPort = this.server.address().port;
    const bind = (port, handler) => new Promise((resolve, reject) => {
      const s = dgram.createSocket('udp4');
      s.on('message', handler);
      s.once('error', reject);
      s.bind(port, '127.0.0.1', () => { s.removeListener('error', reject); s.on('error', () => {}); resolve(s); });
    });
    this.ddpSock = await bind(ddpPort, (m, r) => this.onDdp(m, r));
    this.udpSock = await bind(udpPort, (m, r) => this.onUdp(m, r));
    this.ddpPort = this.ddpSock.address().port;
    this.udpPort = this.udpSock.address().port;
    this.host = `127.0.0.1:${this.httpPort}`;
    this.timer = setInterval(() => this.tick(), 33);
    this.timer.unref?.();
    return this;
  }

  async stop() {
    clearInterval(this.timer);
    this.stopPlaylist();
    for (const c of this.wsClients) c.socket.destroy();
    try { this.ddpSock?.close(); } catch { /* ignore */ }
    try { this.udpSock?.close(); } catch { /* ignore */ }
    this.server?.closeAllConnections?.();
    await new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}

export async function startSimulator(opts = {}) {
  const sim = new WledSim(opts);
  await sim.start(opts);
  return sim;
}
