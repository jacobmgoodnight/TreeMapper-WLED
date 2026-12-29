// Capture flow. Per view:
//   one at a time (mode 'thorough', the default; the WLED-Mapper method, shared/single.js): a dark picture,
//                  then each LED on its own, taken once the camera shows it; no camera check needed;
//   fast mode:     every LED blinks its own code at once (~23 frames), then LEDs the code missed but
//                  whose string neighbours were found are lit one at a time, plus a few spot checks;
//   video:         the tree loops a light sequence, the page records it, the computer decodes it.
// The phone must stand on a tripod or something solid: motion sensors pause the scan when it moves,
// and reference LEDs are re-measured to detect drift. "Check position" measures how far the tree was
// turned (and distance / aim) compared with view 1 before a view is scanned.
import { h, get, post, put, del, toast, act, confirmBox, slider, check, sleep } from './ui.js';
import { S, saveConfig, loadPixels, loadLayouts, go } from './app.js';
import { coveragePanel, updateCoverage } from './scan-coverage.js';
import { viewAngles } from '/shared/recon.js';
import { renderSimFrame } from '/shared/simcam.js';
import { detectBlob } from '/shared/detect.js';
import { decodeCoded, followUpList, litIndices, balancedOrder, codeLength } from '/shared/codescan.js';
import { singleViewModel, estimateView, adviseView, sameAsView } from '/shared/viewguide.js';
import { yawToViewAngle, wrap180, meterPlausible } from '/shared/turnmeter.js';
import { sensor, startSensor, onTurn, zeroTurn, turnValue } from './turnsensor.js';
import { median } from '/shared/util.js';
import { dotThreshold, MESSAGES, lumaOf, hpNoise, swapCounts, swapSeen, pairImages, assessSwap } from '/shared/camcheck.js';
import { SingleLedScanner, averageFrames, diagnoseLed, sampleIndices } from '/shared/single.js';

let root;
const st = {
  view: 0, source: null, running: false, paused: false, stop: false, moved: false, scans: [], warnings: [], locked: null,
  w: 0, h: 0, guide: false, wake: null, message: '', kind: null, mounted: false, check: null, phase: '',
  // turn meter: per-view readings taken with this phone, an in-progress "phone on the stand" measurement,
  // the latest reading from another device (turn.html), and whether the camera-walk meter was zeroed
  turnFor: {}, meter: null, remoteTurn: null, camZeroed: false,
  lagMs: null, lagSettle: null, repair: null,
};
/** Settle time actually used: the setting, or the measured camera delay if that is longer. */
const settleMs = () => Math.max(S.config.scan.settleMs, st.lagSettle || 0);
const viewChange = () => (S.config.scan.viewChange === 'camera' ? 'camera' : 'tree');
const ui = {};

// ---------------- frame sources ----------------
class CameraSource {
  constructor() { this.kind = 'camera'; this.video = h('video', { playsinline: true, muted: true, autoplay: true }); this.el = this.video; }
  async start() {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(window.isSecureContext ? 'This browser has no camera API.' : 'The camera needs a secure page. Open the https:// address printed by the server (not http://).');
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
    } catch (e) {
      if (e.name === 'NotAllowedError' || e.name === 'SecurityError') throw new Error('Camera permission was denied. Allow camera access for this site in the browser settings, then reload.');
      if (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') throw new Error('No camera was found on this device.');
      if (e.name === 'NotReadableError') throw new Error('The camera is in use by another app.');
      throw new Error(`Camera error: ${e.message}`);
    }
    this.video.srcObject = this.stream;
    await this.video.play().catch(() => {});
    for (let k = 0; k < 50 && !this.video.videoWidth; k++) await sleep(60);
    this.track = this.stream.getVideoTracks()[0];
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  }
  size(procWidth) {
    const vw = this.video.videoWidth || 640; const vh = this.video.videoHeight || 480;
    const s = procWidth / Math.min(vw, vh); // procWidth is the SHORT side so portrait and landscape behave alike
    return { w: Math.round(vw * s), h: Math.round(vh * s) };
  }
  /** Wait for a frame captured after "now", then read it. */
  async grab(w, h, extraFrames = 1) {
    // a paused video (iPhone after the page was rebuilt, or a hiccup) would hand back the same old frame
    if (this.video.paused) await this.video.play().catch(() => {});
    for (let k = 0; k < extraFrames; k++) {
      if (this.video.requestVideoFrameCallback) {
        await new Promise((r) => {
          const t = setTimeout(() => { this.meta = { ...this.meta, timedOut: (this.meta?.timedOut || 0) + 1 }; r(); }, 250);
          // frame timing from the browser, kept for the diagnostics (is the camera delivering new frames?)
          this.video.requestVideoFrameCallback((now, m) => { clearTimeout(t); this.meta = { frames: m.presentedFrames, mediaTime: m.mediaTime, capture: m.captureTime ?? null, timedOut: this.meta?.timedOut || 0 }; r(); });
        });
      } else await sleep(70);
    }
    if (this.canvas.width !== w) { this.canvas.width = w; this.canvas.height = h; }
    this.ctx.drawImage(this.video, 0, 0, w, h);
    return this.ctx.getImageData(0, 0, w, h).data;
  }
  /** Freeze exposure, focus and white balance where the browser allows it. Returns what was locked. */
  async lock() {
    const res = { exposure: false, focus: false, whiteBalance: false, notes: [] };
    const caps = this.track.getCapabilities?.() || {};
    const cur = this.track.getSettings?.() || {};
    const tryApply = async (c) => { try { await this.track.applyConstraints({ advanced: [c] }); return true; } catch { return false; } };
    if (caps.exposureMode?.includes('manual')) {
      const c = { exposureMode: 'manual' };
      if (caps.exposureTime && cur.exposureTime) c.exposureTime = cur.exposureTime;
      res.exposure = await tryApply(c);
    }
    if (caps.focusMode?.includes('manual')) {
      const c = { focusMode: 'manual' };
      if (caps.focusDistance && cur.focusDistance) c.focusDistance = cur.focusDistance;
      res.focus = await tryApply(c);
    }
    if (caps.whiteBalanceMode?.includes('manual')) {
      const c = { whiteBalanceMode: 'manual' };
      if (caps.colorTemperature && cur.colorTemperature) c.colorTemperature = cur.colorTemperature;
      res.whiteBalance = await tryApply(c);
    }
    if (caps.torch) await tryApply({ torch: false });
    this.caps = caps;
    return res;
  }
  async unlock() {
    const caps = this.track.getCapabilities?.() || {};
    const c = {};
    if (caps.exposureMode?.includes('continuous')) c.exposureMode = 'continuous';
    if (caps.focusMode?.includes('continuous')) c.focusMode = 'continuous';
    if (caps.whiteBalanceMode?.includes('continuous')) c.whiteBalanceMode = 'continuous';
    try { await this.track.applyConstraints({ advanced: [c] }); } catch { /* fine */ }
  }
  async setExposure(time) { try { await this.track.applyConstraints({ advanced: [{ exposureMode: 'manual', exposureTime: time }] }); return true; } catch { return false; } }
  async setCompensation(v) { try { await this.track.applyConstraints({ advanced: [{ exposureCompensation: v }] }); return true; } catch { return false; } }
  stop() { this.stream?.getTracks().forEach((t) => t.stop()); }
}

// Simulated placement error per view (degrees x factor), so the position guide has something to report.
const SIM_TURN_PATTERN = [0, 1, -0.8, 0.6, -0.5, 0.4];

class SimSource {
  constructor() { this.kind = 'sim'; this.el = h('canvas', { class: 'simcam' }); this.seed = 1; this.angle = 0; }
  async start() { this.ctx = this.el.getContext('2d'); await this.preview(); this.timer = setInterval(() => { if (!st.running) this.preview().catch(() => {}); }, 500); }
  size(procWidth) { return { w: procWidth, h: Math.round((procWidth * 4) / 3) }; }
  setView(k) { this.angle = angles()[k] + (S.config.sim.turnError || 0) * (SIM_TURN_PATTERN[k] ?? 0); }
  async frame(w, h) {
    const r = await get(`/api/sim/camera?angle=${this.angle}`);
    // optional phone-camera behaviour for testing (Setup: sim.cameraLagMs, sim.autoExposure): the picture
    // runs behind, and the exposure follows how much light there is, with the LEDs lighting the room
    const lagMs = S.config.sim.cameraLagMs || 0;
    let leds = r.leds;
    if (lagMs) {
      // a real camera records all the time: keep recording in the background so a picture grabbed after
      // a wait shows the tree as it was `lagMs` earlier, not as it was at the previous grab
      if (!this.recorder) this.recorder = setInterval(() => { if (S.config.sim.cameraLagMs) get(`/api/sim/camera?angle=${this.angle}`).then((x) => this.record(x.leds)).catch(() => {}); }, 50);
      this.record(leds);
      const now = performance.now();
      while (this.hist.length > 1 && this.hist[1].t <= now - lagMs) this.hist.shift();
      leds = this.hist[0].leds;
    }
    let ambient = 6;
    if (S.config.sim.autoExposure) {
      // like an iPhone: some frames are handed over twice, and the exposure is re-evaluated a few times a
      // second and moves in jumps (with a little wobble), toward what the amount of light calls for
      if (this.lastFrame && Math.random() < 0.15) return this.lastFrame;
      const light = leds.reduce((s, l) => s + ((l.r + l.g + l.b) / 765) * l.vis, 0);
      const target = Math.min(3, Math.max(0.6, 40 / (light + 13)));
      const now = performance.now();
      if (!this.aeT || now - this.aeT > 350) {
        this.aeT = now;
        this.ae = (this.ae ?? target) + (target - (this.ae ?? target)) * 0.6;
        this.ae *= 1 + (Math.random() - 0.5) * 0.08;
      }
      const g = this.ae;
      leds = leds.map((l) => ({ ...l, r: Math.min(255, l.r * g), g: Math.min(255, l.g * g), b: Math.min(255, l.b * g) }));
      ambient = (6 + light * 0.25) * g;
    }
    const out = renderSimFrame(leds, w, h, { seed: this.seed++, ambient, noise: S.config.sim.autoExposure ? 5 : 3 });
    this.lastFrame = out;
    return out;
  }
  async preview() {
    const { w, h } = this.size(S.config.scan.procWidth);
    const data = await this.frame(w, h);
    if (this.el.width !== w) { this.el.width = w; this.el.height = h; }
    this.ctx.putImageData(new ImageData(data, w, h), 0, 0);
  }
  async grab(w, h) {
    const data = await this.frame(w, h);
    if (this.el.width !== w) { this.el.width = w; this.el.height = h; }
    this.ctx.putImageData(new ImageData(data, w, h), 0, 0);
    return data;
  }
  async lock() { return { exposure: true, focus: true, whiteBalance: true, notes: ['simulated camera'] }; }
  async unlock() {}
  record(leds) { (this.hist ||= []).push({ t: performance.now(), leds }); if (this.hist.length > 400) this.hist.shift(); }
  /** While the page records a video, redraw the simulated picture ~20 times a second (like a camera). */
  fast(on) {
    clearInterval(this.fastTimer); this.fastTimer = null;
    if (!on) return;
    let busy = false;
    this.fastTimer = setInterval(() => {
      if (busy) return;
      busy = true;
      this.preview().catch(() => {}).finally(() => { busy = false; });
    }, 50);
  }
  stop() { clearInterval(this.timer); clearInterval(this.recorder); clearInterval(this.fastTimer); }
}

// ---------------- motion: the phone must stand still ----------------
const motion = { available: null, listening: false, lastMove: 0, denied: false };

function onMotion(e) {
  const r = e.rotationRate; const a = e.acceleration;
  if (!r && !a) return;
  if (r?.alpha == null && a?.x == null) return; // desktop browsers fire empty events
  motion.available = true;
  const rot = r ? Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0) : 0; // deg/s
  const acc = a ? Math.hypot(a.x || 0, a.y || 0, a.z || 0) : 0; // m/s^2 without gravity
  if (rot > 4 || acc > 0.35) {
    motion.lastMove = performance.now();
    if (st.running && !st.paused && st.phase !== 'settling') {
      st.paused = true; st.moved = true;
      st.message = 'The phone moved, so the scan paused. Put it back exactly where it was and tap Resume; reference LEDs are re-measured to check it is in the same place.';
      updateStats();
    }
  }
  renderMotion();
}

/** Start listening (on iPhone this must happen inside a tap, which is why it runs from the checkbox). */
async function startMotion() {
  if (motion.listening) return;
  if (typeof DeviceMotionEvent === 'undefined') { motion.available = false; renderMotion(); return; }
  if (typeof DeviceMotionEvent.requestPermission === 'function') {
    try { if ((await DeviceMotionEvent.requestPermission()) !== 'granted') { motion.available = false; motion.denied = true; renderMotion(); return; } } catch { motion.available = false; motion.denied = true; renderMotion(); return; }
  }
  window.addEventListener('devicemotion', onMotion);
  motion.listening = true;
  setTimeout(() => { if (motion.available === null) { motion.available = false; renderMotion(); } }, 1500);
}

/** Wait until the phone has been still for `ms`. Resolves 'ok', 'nosensor' or 'timeout'. */
async function waitSteady(ms = 2000, timeout = 25000) {
  if (!motion.available) return 'nosensor';
  const prev = st.phase; st.phase = 'settling';
  const t0 = performance.now();
  try {
    while (performance.now() - motion.lastMove < ms) {
      if (performance.now() - t0 > timeout) return 'timeout';
      if (ui.count) ui.count.textContent = '✋';
      st.message = 'Waiting for the phone to be still…'; ui.msg && (ui.msg.textContent = st.message);
      await sleep(200);
    }
    return 'ok';
  } finally { st.phase = prev; if (ui.count) ui.count.textContent = ''; }
}

function renderMotion() {
  if (!ui.motion) return;
  const still = motion.available && performance.now() - motion.lastMove > 1500;
  ui.motion.replaceChildren(motion.available
    ? h('span', { class: `tag ${still ? 'ok' : 'warn'}` }, still ? 'Phone steady' : 'Phone moving')
    : h('span', { class: 'tag' }, motion.denied ? 'Motion sensor not allowed: drift is checked with reference LEDs' : motion.available === false ? 'No motion sensor: drift is checked with reference LEDs' : 'Motion sensor: tick the box above'));
}

// ---------------- detection (worker with main-thread fallback) ----------------
let worker = null; let jobId = 0; const jobs = new Map();
function detect(dark, lit, w, hgt) {
  if (worker === null) {
    try {
      worker = new Worker('/js/detect-worker.js', { type: 'module' });
      worker.onmessage = (e) => { const j = jobs.get(e.data.id); jobs.delete(e.data.id); if (j) e.data.error ? j.reject(new Error(e.data.error)) : j.resolve(e.data.result); };
      worker.onerror = () => { worker = false; for (const j of jobs.values()) j.fallback(); jobs.clear(); };
    } catch { worker = false; }
  }
  if (!worker) return Promise.resolve(detectBlob(dark, lit, w, hgt));
  return new Promise((resolve, reject) => {
    const id = ++jobId;
    const d = dark ? dark.slice() : null; const l = lit.slice();
    jobs.set(id, { resolve, reject, fallback: () => resolve(detectBlob(dark, lit, w, hgt)) });
    worker.postMessage({ id, dark: d ? d.buffer : null, lit: l.buffer, w, h: hgt }, d ? [d.buffer, l.buffer] : [l.buffer]);
  });
}

// ---------------- scan data ----------------
const angles = () => viewAngles(S.config.views, S.config.rotation === 'left' ? 'left' : 'right');
function blankScan(view) { return { view, angleDeg: angles()[view], w: st.w, h: st.h, points: [], startedAt: new Date().toISOString(), finishedAt: null, settings: { ...S.config.scan } }; }
const good = (p) => p && p.conf >= S.config.scan.minConfidence;
function counts(scan) {
  const n = S.config.pixelCount;
  const pts = scan ? scan.points : [];
  const found = pts.filter(good).length;
  const skipped = pts.filter((p) => p.skipped).length;
  return { n, done: pts.length, found, skipped, missing: pts.length - found - skipped };
}
const isFast = () => S.config.scan.mode !== 'thorough';
/** A measured angle on the same scale as the planned one (e.g. -75 next to a planned 270 shows as 285). */
function nearAngle(m, planned) {
  let d = m;
  while (d - planned > 180) d -= 360;
  while (d - planned < -180) d += 360;
  return Math.abs(Math.round(d));
}
const driftTolerance = () => Math.max(1.5, 0.004 * st.h);

async function saveScan(scan) { await put(`/api/scans/${scan.view}`, scan); }

function drawOverlay() {
  const c = ui.overlay; if (!c) return;
  const scan = st.scans[st.view];
  const w = c.width = c.clientWidth * (window.devicePixelRatio || 1);
  const hgt = c.height = c.clientHeight * (window.devicePixelRatio || 1);
  const g = c.getContext('2d');
  g.clearRect(0, 0, w, hgt);
  // the media element is letterboxed (object-fit: contain): find the picture rectangle
  const aspect = st.w && st.h ? st.w / st.h : 3 / 4;
  let pw = w; let ph = w / aspect;
  if (ph > hgt) { ph = hgt; pw = hgt * aspect; }
  const ox = (w - pw) / 2; const oy = (hgt - ph) / 2;
  // detection area: everything outside it is dimmed and ignored by the one-LED-at-a-time scan
  const roi = st.roiDrag || (!isFast() && S.config.scan.roi);
  if (roi) {
    const rx = ox + roi.x * pw; const ry = oy + roi.y * ph; const rw = roi.w * pw; const rh = roi.h * ph;
    g.fillStyle = 'rgba(0,0,0,.45)';
    g.fillRect(ox, oy, pw, ry - oy); g.fillRect(ox, ry + rh, pw, oy + ph - ry - rh);
    g.fillRect(ox, ry, rx - ox, rh); g.fillRect(rx + rw, ry, ox + pw - rx - rw, rh);
    g.strokeStyle = 'rgba(255,214,10,.95)'; g.lineWidth = Math.max(1.5, w / 260); g.setLineDash([10, 6]);
    g.strokeRect(rx, ry, rw, rh); g.setLineDash([]);
  }
  if (st.roiDraw && !st.roiDrag) {
    g.fillStyle = 'rgba(255,214,10,.95)'; g.font = `${Math.round(w / 24)}px system-ui`; g.textAlign = 'center';
    g.fillText('Drag a box around the whole tree', ox + pw / 2, oy + ph * 0.08);
  }
  const pts = st.check?.points && (!st.running || st.check.live) ? st.check.points : scan?.points;
  if (!st.running && !pts?.length) {
    // framing guide: keep the whole tree inside the outline, trunk on the centre line
    g.strokeStyle = 'rgba(255,255,255,.55)'; g.lineWidth = Math.max(1, w / 300); g.setLineDash([8, 8]);
    g.beginPath(); g.moveTo(ox + pw * 0.5, oy + ph * 0.06); g.lineTo(ox + pw * 0.9, oy + ph * 0.92); g.lineTo(ox + pw * 0.1, oy + ph * 0.92); g.closePath(); g.stroke();
    g.beginPath(); g.moveTo(ox + pw * 0.5, oy); g.lineTo(ox + pw * 0.5, oy + ph); g.stroke();
    g.setLineDash([]);
    g.fillStyle = 'rgba(255,255,255,.8)'; g.font = `${Math.round(w / 28)}px system-ui`; g.textAlign = 'center';
    g.fillText('Fit the whole tree inside the outline', ox + pw / 2, oy + ph * 0.985);
    return;
  }
  const sw = scan?.w || st.w; const sh = scan?.h || st.h;
  if (!sw) return;
  const r = Math.max(2.5, w / 160);
  // the string from one found LED to the next (WLED-Mapper draws this too): a misplaced LED shows as a long jump
  const chain = (pts || []).filter(good).sort((a, b) => a.i - b.i);
  if (chain.length > 1) {
    g.strokeStyle = 'rgba(255,255,255,.22)'; g.lineWidth = Math.max(1, w / 500);
    g.beginPath();
    let prev = null;
    for (const p of chain) {
      const X = ox + (p.x / sw) * pw; const Y = oy + (p.y / sh) * ph;
      if (prev && p.i === prev.i + 1) g.lineTo(X, Y); else g.moveTo(X, Y);
      prev = p;
    }
    g.stroke();
  }
  for (const p of pts || []) {
    if (!(p.conf > 0.15)) continue; // weaker than that is camera noise, not a dim LED
    g.fillStyle = good(p) ? 'rgba(61,220,132,.9)' : 'rgba(255,176,32,.75)';
    g.beginPath(); g.arc(ox + (p.x / sw) * pw, oy + (p.y / sh) * ph, r, 0, 7); g.fill();
  }
  if (st.check?.est?.angleDeg !== undefined && !st.running) {
    // where the trunk is now (blue) vs where it was in view 1 (dashed)
    const base = singleViewModel(st.scans[0]);
    if (base) {
      const x0 = ox + ((base.uc * sh + sw / 2) / sw) * pw;
      const x1 = x0 + (st.check.est.aimDxPx / sw) * pw;
      g.lineWidth = Math.max(1, w / 250);
      g.setLineDash([6, 6]); g.strokeStyle = 'rgba(255,255,255,.6)'; g.beginPath(); g.moveTo(x0, oy); g.lineTo(x0, oy + ph); g.stroke();
      g.setLineDash([]); g.strokeStyle = 'rgba(77,163,255,.9)'; g.beginPath(); g.moveTo(x1, oy); g.lineTo(x1, oy + ph); g.stroke();
    }
  }
  const last = scan?.points[scan.points.length - 1];
  if (last && st.running && last.conf > 0.02) { g.strokeStyle = '#fff'; g.lineWidth = 2; g.beginPath(); g.arc(ox + (last.x / sw) * pw, oy + (last.y / sh) * ph, r * 2.4, 0, 7); g.stroke(); }
}

let spoken = false;
function speak(text) {
  if (!spoken || !window.speechSynthesis || S.tab !== 'scan') return;
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
}
function nextPrompt(view) {
  const next = st.scans.findIndex((s, k) => k > view && !s?.finishedAt);
  const k = next === -1 ? st.scans.findIndex((s) => !s?.finishedAt) : next;
  if (k < 0) { speak('All views complete. Build the map and check the front of the tree.'); return; }
  const side = S.config.rotation === 'left' ? 'left' : 'right';
  const direction = viewChange() === 'tree' ? 'Turn the tree to the ' + side : 'Move the tripod to your ' + (side === 'left' ? 'right' : 'left');
  speak('View ' + (view + 1) + ' finished. ' + direction + ', to ' + Math.abs(Math.round(angles()[k])) + ' degrees from the starting position. Check the framing before you scan.');
}

function updateStats() {
  if (!ui.bar) return;
  const c = counts(st.scans[st.view]);
  ui.bar.style.width = `${(c.done / c.n) * 100}%`;
  ui.stats.replaceChildren(
    h('div', { class: 'stat' }, h('b', {}, `${c.done}/${c.n}`), h('span', {}, 'handled')),
    h('div', { class: 'stat' }, h('b', {}, c.found), h('span', {}, 'found')),
    h('div', { class: 'stat' }, h('b', {}, c.missing), h('span', {}, 'not detected')),
    c.skipped ? h('div', { class: 'stat' }, h('b', {}, c.skipped), h('span', {}, 'left to other views')) : null,
    h('div', { class: 'stat' }, h('b', {}, st.kind === 'ddp' ? 'DDP' : st.kind === 'json' ? 'JSON' : '—'), h('span', {}, 'lighting')));
  ui.msg.textContent = st.message;
  updateCoverage(ui.coverage, st.scans, S.config, st.running);
  if (ui.lag) ui.lag.textContent = lagText();
  updateCaption();
  drawOverlay();
  renderViews();
  renderButtons();
}

function renderViews() {
  const a = angles();
  ui.views.replaceChildren(a.map((deg, k) => {
    const s = st.scans[k];
    const c = counts(s);
    const metered = s?.turn?.deg;
    return h('button', { class: `chip ${k === st.view ? 'on' : ''}`, disabled: st.running || vs.busy, onclick: () => { if (st.review) reviewOff(); st.view = k; st.check = null; st.meter = null; vs.result = null; if (st.source?.kind === 'sim') st.source.setView(k); updateStats(); renderHelp(); renderGuide(); renderTurn(); if (isVideo()) renderVideo(); } },
      `View ${k + 1} · ${Math.abs(Math.round(deg))}°${metered !== undefined && k > 0 ? ` (meter ${nearAngle(metered, deg)}°)` : ''}${s?.finishedAt ? ` ✓ ${c.found}` : c.done ? ` (${c.done})` : ''}`);
  }));
}

function renderHelp() {
  const a = angles();
  const step = Math.round(360 / S.config.views);
  const dir = S.config.rotation === 'left' ? 'LEFT' : 'RIGHT';
  ui.help.replaceChildren(st.view === 0
    ? h('p', {}, 'View 1: phone on a tripod (or wedged on something solid), 2–4 m from the tree, at about half the tree\'s height, whole tree in the picture. Tap Check framing first.')
    : viewChange() === 'camera'
      ? h('p', {}, `View ${st.view + 1}: carry the tripod ${step}° around the tree to your ${S.config.rotation === 'left' ? 'right' : 'left'} (${Math.abs(Math.round(a[st.view]))}° from the view 1 spot), same distance and height, camera aimed at the trunk. The meter below shows how far you have gone.`)
      : h('p', {}, `View ${st.view + 1}: turn the tree by ${step}° (${Math.abs(Math.round(a[st.view]))}° from the start) so the side that faced the camera moves to the camera's ${dir}. Measure it with the turn meter below, or use the angle ring marks. Then tap Check position for distance and aim.`));
}

function renderGuide() {
  if (!ui.guide) return;
  const c = st.check;
  const items = [];
  if (!st.running && st.repair?.view === st.view) {
    items.push(h('p', { class: 'note' }, `Return to the original view ${st.view + 1} position and framing. The targeted scan checks that the camera matches the saved picture before it retries ${st.repair.indices.length} LEDs.`));
  }
  if (st.camProblem && isFast()) {
    const s = st.camProblem.stats;
    items.push(h('div', { class: 'note bad' }, h('b', {}, 'The camera cannot see the LEDs properly. '), st.camProblem.message,
      h('div', { class: 'small dim' }, `Details: ${s.spots ?? 0} LED spots changed between the two halves (need ${s.need || st.camProblem.need || '?'}), same-half mismatch ${s.mismatch ?? 0}, picture brightness ${s.mean ?? '?'}, noise ${s.noise ?? '?'}${s.step ? `, stuck at switch ${s.step} of 4` : ''}${st.lagMs > 0 ? `, camera delay ${(st.lagMs / 1000).toFixed(1)} s` : ''}.`)));
  }
  if (st.singleProblem && !isFast()) {
    const p = st.singleProblem; const thr = S.config.scan.threshold ?? 30;
    items.push(h('div', { class: 'note bad' }, h('b', {}, `None of the ${p.tested} test LEDs showed up in the camera picture. `),
      'Watch the tree while you tap Check again: one LED at a time should light up. If it does, check that the whole tree is in the picture',
      S.config.scan.roi ? ' and inside the yellow detection area (or tap Clear area)' : '',
      `, and that the room is dark. ${p.bestPeak > 0 && p.bestPeak < thr ? `The brightest change seen was ${p.bestPeak}, below the detection threshold of ${thr}: lower it under Scan settings.` : ''}`,
      h('div', { class: 'small dim' }, 'The camera picture was saved on the computer (data/debug) so it can be looked at.')));
  }
  if (!c || c.view !== st.view) { ui.guide.replaceChildren(...items); drawOverlay(); return; }
  if (c.view === 0) {
    const edge = c.points.filter((p) => p.x < st.w * 0.03 || p.x > st.w * 0.97 || p.y < st.h * 0.03 || p.y > st.h * 0.97).length;
    const ys = c.points.map((p) => p.y);
    const span = ys.length ? (Math.max(...ys) - Math.min(...ys)) / st.h : 0;
    if (c.tested) {
      const mins = Math.max(1, Math.round(((c.perLedMs || 400) * S.config.pixelCount) / 60000));
      items.push(h('p', {}, `${c.points.length} of ${c.tested} test LEDs seen (${c.seconds} s)${c.delayMs ? `; the camera shows a change after about ${c.delayMs} ms` : ''}. A full view takes about ${mins} min.`));
      if (c.points.length < c.tested * 0.3) items.push(h('div', { class: 'note warn' }, 'Few test LEDs were seen. Usually about half are (the rest are at the back): check the whole tree is in the picture and the room is dark.'));
    } else items.push(h('p', {}, `${c.points.length} LEDs identified in one quick pass (${c.seconds} s).`));
    if (edge > 2) items.push(h('div', { class: 'note warn' }, `${edge} LEDs are at the edge of the picture: the tree may not fit. Move back or zoom out.`));
    else if (span < 0.45) items.push(h('div', { class: 'note warn' }, `The tree fills only ${Math.round(span * 100)}% of the picture height: move closer for better accuracy.`));
    else items.push(h('div', { class: 'note ok' }, `Framing looks good: the tree fills ${Math.round(span * 100)}% of the picture height and nothing is cut off.`));
  } else if (!c.advice) {
    items.push(h('div', { class: 'note warn' }, 'Scan view 1 first; positions are measured against it.'));
  } else {
    items.push(h('div', { class: `note ${c.advice.angleOk ? 'ok' : 'warn'}` }, c.advice.lines.map((l) => h('div', {}, l))));
    items.push(h('p', { class: 'small dim' }, `${c.tested ? `${c.tested} test LEDs in ${c.seconds} s` : `Quick pass of ${c.seconds} s`} compared with view 1 (${c.est?.matched ?? 0} LEDs seen in both). Distance and aim come from the LEDs; the angle comes from the turn meter (or the ring marks) and is fine-tuned when the map is built.`));
  }
  ui.guide.replaceChildren(...items);
  drawOverlay();
}

function renderButtons() {
  if (!ui.buttons) return;
  const scan = st.scans[st.view];
  const c = counts(scan);
  const hasCam = !!st.source;
  const ready = hasCam && st.mounted;
  const doneViews = st.scans.filter((s) => s && s.points.filter(good).length > 5).length;
  const missingIdx = scan ? scan.points.filter((p) => !good(p) && !p.skipped).length : 0;
  ui.buttons.replaceChildren(
    !hasCam ? h('button', { class: 'btn primary block', onclick: act(openCamera) }, S.forceSim || S.config.sim.camera ? 'Open simulated camera' : 'Open camera') : null,
    hasCam && !st.mounted ? h('div', { class: 'note warn', style: 'width:100%' }, 'Tick "The phone is on a tripod…" above to enable scanning.') : null,
    ready && !st.running ? h('button', { class: 'btn', onclick: act(checkPosition) }, st.view === 0 ? 'Check framing' : 'Check position') : null,
    ready && !st.running && st.repair?.view === st.view ? h('button', { class: 'btn primary', onclick: act(() => runScan('repair')) }, `Retry ${st.repair.indices.length} suggested LEDs`) : null,
    ready && !st.running ? h('button', { class: 'btn', onclick: () => { ui.testPanel.hidden = !ui.testPanel.hidden; if (!ui.testPanel.hidden) ui.testIndex.focus(); } }, 'Test one LED') : null,
    ready && !st.running && c.done === 0 ? h('button', { class: 'btn primary', onclick: act(() => runScan(isFast() ? 'fast' : 'all')) }, `Scan view ${st.view + 1}`) : null,
    ready && !st.running && c.done > 0 && c.done < c.n ? h('button', { class: 'btn primary', onclick: act(() => runScan('resume')) }, `Resume (${c.n - c.done} left)`) : null,
    ready && !st.running && c.done >= c.n && missingIdx > 0 ? h('button', { class: 'btn', onclick: act(() => runScan('missing')) }, `Re-scan ${missingIdx} not detected`) : null,
    ready && !st.running && c.done > 0 ? h('button', { class: 'btn', onclick: act(async () => { if (await confirmBox('Re-scan this view', `Discard the ${c.done} points of view ${st.view + 1} and scan it again?`, 'Re-scan')) { st.scans[st.view] = null; await del(`/api/scans/${st.view}`); updateStats(); await runScan(isFast() ? 'fast' : 'all'); } }) }, 'Re-scan view') : null,
    st.running && !st.paused ? h('button', { class: 'btn', onclick: () => { st.paused = true; st.message = 'Paused.'; updateStats(); } }, 'Pause') : null,
    st.running && st.paused ? h('button', { class: 'btn primary', onclick: () => { st.paused = false; st.message = ''; updateStats(); } }, 'Resume') : null,
    st.running ? h('button', { class: 'btn danger', onclick: () => { st.stop = true; st.paused = false; } }, 'Stop') : null,
    hasCam && !st.running && !isFast() ? h('button', { class: `btn ${st.roiDraw ? 'primary' : ''}`, onclick: toggleAreaDrawing }, st.roiDraw ? 'Cancel drawing' : S.config.scan.roi ? 'Redraw detection area' : 'Detection area') : null,
    hasCam && !st.running && !isFast() && S.config.scan.roi && !st.roiDraw ? h('button', { class: 'btn', onclick: act(async () => { await saveConfig({ scan: { roi: null } }); drawOverlay(); renderButtons(); }) }, 'Clear area') : null,
    hasCam && !st.running && st.source.kind === 'camera' ? h('button', { class: 'btn', onclick: act(lockCamera) }, st.locked ? 'Re-lock camera' : 'Lock exposure / focus') : null,
    hasCam && !st.running ? h('button', { class: `btn ${st.guide ? 'primary' : ''}`, onclick: act(async () => { st.guide = !st.guide; await post('/api/scan/guide', { on: st.guide }); if (!st.guide) await post('/api/scan/end'); renderButtons(); }) }, st.guide ? 'Guide pixels off' : 'Show guide pixels') : null,
    !st.running && !st.review && c.found > 0 ? h('button', { class: 'btn', onclick: act(showOnTree) }, 'Show on tree') : null,
    !st.running && scan?.finishedAt && c.found >= 6 ? h('button', { class: 'btn', onclick: act(buildFrontFromView) }, 'Build front 2D from this view') : null,
    !st.running && doneViews >= 2 ? h('button', { class: 'btn primary block', onclick: act(reconstructNow) }, `Reconstruct from ${doneViews} views →`) : null,
  );
  renderReview();
}

// ---------------- checking a view on the tree itself (WLED-Mapper's review) ----------------
/** Found LEDs of this view green, the others red, on the real tree. */
async function showOnTree() {
  const scan = st.scans[st.view];
  if (!scan) return;
  const found = scan.points.filter(good).map((p) => p.i);
  const seen = new Set(found);
  const missed = [];
  for (let i = 0; i < S.config.pixelCount; i++) if (!seen.has(i)) missed.push(i);
  await post('/api/scan/show', { groups: [{ color: [0, 200, 40], leds: found }, { color: [255, 0, 0], leds: missed }] });
  st.review = { view: st.view, missed, k: -1 };
  renderButtons();
}
/** One missed LED at a time, red, to see where it is. */
async function stepMissed(d) {
  const r = st.review;
  if (!r?.missed.length) return;
  r.k = r.k < 0 ? (d > 0 ? 0 : r.missed.length - 1) : (r.k + d + r.missed.length) % r.missed.length;
  await post('/api/scan/show', { groups: [{ color: [255, 0, 0], leds: [r.missed[r.k]] }] });
  renderReview();
}
async function reviewOff() {
  if (!st.review) return;
  st.review = null;
  await post('/api/scan/end').catch(() => {});
  renderButtons();
}
function renderReview() {
  if (!ui.review) return;
  const r = st.review;
  if (!r || st.running) { ui.review.replaceChildren(); return; }
  const cur = r.k >= 0 ? r.missed[r.k] : null;
  ui.review.replaceChildren(h('div', { class: 'note' },
    cur === null
      ? `On the tree now: green = found in view ${r.view + 1}, red = not seen (${r.missed.length}). Seen from the camera's spot, red ones should be on the far side or behind branches. A red LED in plain view was missed: check the detection area or lower the detection threshold, then Re-scan not detected.`
      : `LED ${cur} (not seen in view ${r.view + 1}) is lit red on its own, ${r.k + 1} of ${r.missed.length}. On the far side or hidden from the camera? Then that is fine.`,
    h('div', { class: 'btns' },
      r.missed.length ? h('button', { class: 'btn small', onclick: act(() => stepMissed(-1)) }, '◀ Missed') : null,
      r.missed.length ? h('button', { class: 'btn small', onclick: act(() => stepMissed(1)) }, 'Missed ▶') : null,
      cur !== null ? h('button', { class: 'btn small', onclick: act(showOnTree) }, 'All again') : null,
      h('button', { class: 'btn small primary', onclick: act(reviewOff) }, 'Lights off'))));
}

/**
 * Put the live camera (or simulated camera) into the preview box. Called whenever the page is rebuilt:
 * without it a re-render left an empty black box while the camera kept running unseen. iPhones pause a
 * <video> that is moved in the page (frozen or black picture, and black frames for the scan), so it is
 * told to play again every time.
 */
function attachMedia() {
  const src = st.source;
  // the video scan has its own preview box (the live scan's controls are hidden there)
  const box = isVideo() ? ui.vmedia : ui.media;
  if (!src || !box) return;
  box.replaceChildren(src.el, ui.overlay = h('canvas', { class: 'overlay' }), ui.count = h('div', { class: 'count' }));
  if (src.video) {
    src.video.play().catch(() => {});
    if (!src.video.onpause) src.video.onpause = () => { if (src.video.isConnected) src.video.play().catch(() => {}); };
  }
  setupAreaDrawing(ui.overlay);
  drawOverlay();
}

// ---------------- detection area ----------------
const rectOf = (a, b) => ({ x: +Math.min(a.x, b.x).toFixed(4), y: +Math.min(a.y, b.y).toFixed(4), w: +Math.abs(a.x - b.x).toFixed(4), h: +Math.abs(a.y - b.y).toFixed(4) });

/** While "Detection area" is active, a drag on the picture sets the area (0..1 of the picture). */
function setupAreaDrawing(c) {
  c.style.pointerEvents = st.roiDraw ? 'auto' : 'none';
  c.style.touchAction = 'none';
  const at = (e) => {
    const b = c.getBoundingClientRect();
    const aspect = st.w && st.h ? st.w / st.h : 3 / 4;
    let pw = b.width; let ph = b.width / aspect;
    if (ph > b.height) { ph = b.height; pw = b.height * aspect; }
    const ox = (b.width - pw) / 2; const oy = (b.height - ph) / 2;
    return { x: Math.min(1, Math.max(0, (e.clientX - b.left - ox) / pw)), y: Math.min(1, Math.max(0, (e.clientY - b.top - oy) / ph)) };
  };
  let start = null;
  c.onpointerdown = (e) => { if (!st.roiDraw) return; start = at(e); c.setPointerCapture?.(e.pointerId); e.preventDefault(); };
  c.onpointermove = (e) => { if (!start) return; st.roiDrag = rectOf(start, at(e)); drawOverlay(); };
  c.onpointerup = (e) => {
    if (!start) return;
    const r = rectOf(start, at(e));
    start = null; st.roiDrag = null; st.roiDraw = false;
    c.style.pointerEvents = 'none';
    if (r.w > 0.05 && r.h > 0.05) {
      saveConfig({ scan: { roi: r } }).then(() => { toast('Detection area set: LEDs are only looked for inside the yellow box.', 'ok'); drawOverlay(); renderButtons(); });
    } else { toast('That box was too small; tap Detection area and drag again.', 'warn'); drawOverlay(); renderButtons(); }
  };
}

function toggleAreaDrawing() {
  st.roiDraw = !st.roiDraw; st.roiDrag = null;
  if (ui.overlay) ui.overlay.style.pointerEvents = st.roiDraw ? 'auto' : 'none';
  drawOverlay(); renderButtons();
}

async function openCamera() {
  const sim = S.forceSim || S.config.sim.camera;
  const src = sim ? new SimSource() : new CameraSource();
  try { await src.start(); } catch (e) {
    ui.camMsg.replaceChildren(h('div', { class: 'note bad' }, e.message, h('div', {}, h('button', { class: 'btn small', onclick: act(async () => { await saveConfig({ sim: { camera: true } }); toast('Simulated camera enabled (needs the WLED simulator too).', 'warn'); await openCamera(); }) }, 'Use simulated camera instead'))));
    throw e;
  }
  st.source = src;
  if (sim) src.setView(st.view);
  ui.camMsg.replaceChildren();
  attachMedia();
  const s = src.size(S.config.scan.procWidth);
  st.w = s.w; st.h = s.h;
  if (!sim) {
    const caps = src.track.getCapabilities?.() || {};
    const extra = [];
    if (caps.exposureCompensation) extra.push(slider('Exposure compensation', { min: caps.exposureCompensation.min, max: caps.exposureCompensation.max, step: caps.exposureCompensation.step || 0.1, value: src.track.getSettings().exposureCompensation ?? 0, fmt: (v) => v.toFixed(1), onChange: (v) => src.setCompensation(v) }));
    if (caps.exposureTime) extra.push(slider('Exposure time', { min: caps.exposureTime.min, max: Math.min(caps.exposureTime.max, 400), step: caps.exposureTime.step || 1, value: Math.min(src.track.getSettings().exposureTime || 100, 400), fmt: (v) => `${Math.round(v)}`, onChange: (v) => src.setExposure(v) }));
    ui.camCtl.replaceChildren(extra.length ? h('div', {}, h('p', { class: 'small dim' }, 'Darker is better: a short exposure turns each LED into a small sharp dot.'), extra) : h('div', { class: 'note warn' }, 'This browser does not expose manual exposure. Use a dark room, and if the phone\'s own camera app has an exposure lock, tap-and-hold on a lit LED there first.'));
  }
  updateStats();
}

async function lockCamera() {
  // let auto-exposure settle on the lit tree first, then freeze
  if (!st.guide) { await post('/api/scan/guide', { on: true }); await sleep(1500); }
  const r = await st.source.lock();
  if (!st.guide) { await post('/api/scan/guide', { on: false }); if (!st.running) await post('/api/scan/end'); }
  st.locked = r;
  const miss = ['exposure', 'focus', 'whiteBalance'].filter((k) => !r[k]);
  ui.camMsg.replaceChildren(miss.length
    ? h('div', { class: 'note warn' }, `Locked: ${['exposure', 'focus', 'whiteBalance'].filter((k) => r[k]).join(', ') || 'nothing'}. This browser cannot lock ${miss.join(', ')}; the scan still works but keep the room dark and the light steady so the camera does not re-adjust.`)
    : h('div', { class: 'note ok' }, 'Exposure, focus and white balance are locked.'));
  renderButtons();
  return r;
}

async function countdown(seconds) {
  for (let s = seconds; s > 0 && !st.stop; s--) { ui.count.textContent = s; await sleep(1000); }
  ui.count.textContent = '';
}

async function waitWhilePaused() { while (st.paused && !st.stop) await sleep(150); }

/** Call the server with retries, so a Wi-Fi hiccup pauses the scan instead of ruining it. */
async function call(url, body) {
  for (;;) {
    try { return await post(url, body); } catch (e) {
      if (e.status === 400) throw e; // a real refusal, not a network problem
      st.paused = true;
      st.message = `Scan paused: ${e.message} Tap Resume to try again.`;
      updateStats();
      await waitWhilePaused();
      if (st.stop) throw new Error('stopped');
    }
  }
}
const light = (i) => call('/api/scan/pixel', { i });
const pattern = (spec) => call('/api/scan/pattern', spec);

// ---------------- one LED at a time (the WLED-Mapper method, shared/single.js) ----------------
/**
 * A fresh one-LED-at-a-time scanner on this camera. What it learned about the camera's delay is kept from
 * the previous one (e.g. from Check framing), so a scan starts at the right pace.
 */
function newSingle() {
  const cfg = S.config.scan;
  const prev = st.single;
  const sc = new SingleLedScanner({
    w: st.w, h: st.h,
    light: (i) => light(i),
    frame: async () => {
      if (st.paused) throw new Error('paused');
      return st.source.grab(st.w, st.h, 1);
    },
    sleep, now: () => performance.now(), stopped: () => st.stop,
  }, { threshold: cfg.threshold ?? 30, darkEvery: cfg.darkEvery ?? 30, minWaitMs: cfg.settleMs ?? 0, roi: cfg.roi || null });
  if (prev && prev.w === st.w && prev.h === st.h) { sc.seen = prev.seen.slice(); sc.frameMs = prev.frameMs; }
  st.single = sc;
  return sc;
}

/** Light LED i on its own and find it. A pause in the middle (phone moved, page hidden) measures it again. */
async function measure(i) {
  if (!st.single || st.single.w !== st.w) newSingle();
  for (;;) {
    try { return await st.single.measure(i); } catch (e) {
      if (e.message !== 'paused') throw e;
      await waitWhilePaused();
      if (st.stop) throw new Error('stopped');
      st.single.invalidate(); // the phone may have been touched: new dark picture first
    }
  }
}

/** Tested LEDs spread along the string: can the camera see them, and how late is its picture? */
async function samplePass(count) {
  newSingle();
  const idx = sampleIndices(S.config.pixelCount, count);
  const t0 = performance.now();
  const points = []; let bestPeak = 0;
  st.check = { view: st.view, points, live: true };
  for (const [k, i] of idx.entries()) {
    const d = st.single.delayMs;
    st.message = `Testing single LEDs: ${k + 1} of ${idx.length}, ${points.length} seen${d ? ` · camera delay ${d} ms` : ''}`;
    if (ui.msg) ui.msg.textContent = st.message;
    updateCaption();
    const r = await measure(i);
    bestPeak = Math.max(bestPeak, r.peak || 0);
    if (r.found) points.push({ i, x: +r.x.toFixed(2), y: +r.y.toFixed(2), conf: +r.conf.toFixed(3) });
    drawOverlay();
  }
  await light(-1);
  return { points, tested: idx.length, bestPeak: Math.round(bestPeak), seconds: Math.round((performance.now() - t0) / 100) / 10, perLedMs: (performance.now() - t0) / idx.length, delayMs: st.single.delayMs };
}

// ---------------- staying in step with the camera ----------------
// Two things seen on a real iPhone: the picture it hands to the page can run behind the LEDs, and in a dark
// room it keeps re-adjusting its exposure (it cannot be locked from a web page), so the whole picture
// changes when much of the tree lights up. So:
//  - the quick pass only ever switches between complementary halves of the tree (the same amount of light
//    all the time) and decodes each bit by comparing its two halves directly, with no "all off" picture;
//  - after every change it waits until the picture actually shows THAT change (some spots brighter and
//    other spots darker, in the expected proportion; an exposure change moves everything one way), then
//    until the picture holds still, and only then uses the frame.

const freshFrame = async () => (await st.source.grab(st.w, st.h, 1)).slice();
const lumaFrame = async () => { const f = await freshFrame(); return { f, l: lumaOf(f, st.w, st.h) }; };
const metaOf = () => { const m = st.source.meta || {}; return [m.frames ?? null, m.mediaTime != null ? +m.mediaTime.toFixed(3) : null]; };

// Camera noise: from the typical pair of consecutive frames (median of the last few). An iPhone hands
// over some frames twice (exact copies, zero difference); those say nothing about the noise and are skipped.
// The quietest pair is NOT used: with copies around it is zero and every speck of noise looks like a change.
function noiseTracker() {
  const vals = [];
  return {
    add(a, b) { const v = hpNoise(a, b, st.w, st.h); if (v > 0.05) { vals.push(v); if (vals.length > 15) vals.shift(); } return v; },
    get value() { return vals.length ? median(vals) : 4; },
  };
}
// How much the LED picture changed between two frames: only spots that got brighter AND other spots that got
// darker count (2 x the smaller of the two). A one-way change is the camera re-adjusting its brightness,
// which iPhones do in jumps; it does not change which LEDs are lit.
const ledChange = (c) => 2 * Math.min(c.up, c.down);
const quietTol = () => Math.max(8, Math.round(S.config.pixelCount * 0.03));

/**
 * Wait until the LED picture has stopped changing for `stillMs` (and at least `minWait` ms in total).
 * Returns { f, l, noise } or null on timeout.
 */
async function grabStill({ stillMs = 700, timeout = 10000, minWait = 0, log } = {}) {
  const t0 = performance.now();
  const tol = quietTol(); const big = Math.max(30, Math.round(S.config.pixelCount * 0.1));
  const noise = noiseTracker();
  let prev = await lumaFrame();
  let since = null;
  while (performance.now() - t0 < timeout) {
    if (st.stop) throw new Error('stopped');
    const cur = await lumaFrame();
    noise.add(prev.l, cur.l);
    const c = swapCounts(prev.l, cur.l, st.w, st.h, dotThreshold(noise.value));
    const s = ledChange(c);
    log?.push(['still', Math.round(performance.now() - t0), c.up, c.down, +noise.value.toFixed(1), ...metaOf()]);
    const now = performance.now();
    if (s > big) since = null; // LEDs still changing
    else if (s <= tol) { since ??= now; if (now - since >= stillMs && now - t0 >= minWait) return { ...cur, noise: noise.value }; }
    prev = cur;
  }
  return null;
}

/**
 * After switching from one pattern to another (`on` LEDs switched on, `off` switched off): wait until the
 * picture shows that change compared with `prev` ({f, l}) in two frames in a row, then until it holds
 * still. Returns { f, l, lagMs } or { f: null, last, waitedMs } when the change never showed.
 */
async function waitSwap(prev, on, off, perLed, minPeak, timeout, log, tag = 'swap') {
  const t0 = performance.now();
  const W = st.w; const H = st.h;
  let firstSeen = null; let changedAt = null; let last = null; let lastL = null;
  const settle = Math.max(quietTol(), Math.round((on + off) * perLed * 0.08));
  const bigOneWay = Math.max(20, Math.round((on + off) * perLed * 0.3));
  let ref = prev.l; let oneWay = 0;
  while (performance.now() - t0 < timeout) {
    if (st.stop) throw new Error('stopped');
    const cur = await lumaFrame();
    if (changedAt === null) {
      const c = swapCounts(ref, cur.l, W, H, minPeak);
      log?.push([tag, Math.round(performance.now() - t0), c.up, c.down, ...metaOf()]);
      if (swapSeen(c, on, off, perLed)) { if (firstSeen === null) firstSeen = performance.now(); else changedAt = firstSeen; oneWay = 0; } else {
        firstSeen = null;
        // a big one-way change (exposure jump, or an old picture catching up): not our switch, but the
        // reference is out of date; compare with the new picture from now on
        if (Math.max(c.up, c.down) >= bigOneWay && Math.min(c.up, c.down) < Math.max(c.up, c.down) * 0.3) { if (++oneWay >= 2) { ref = cur.l; oneWay = 0; } } else oneWay = 0;
      }
    } else {
      const c = swapCounts(lastL, cur.l, W, H, minPeak);
      log?.push([`${tag}+`, Math.round(performance.now() - t0), c.up, c.down, ...metaOf()]);
      if (ledChange(c) <= settle || performance.now() - changedAt > 3000) return { ...cur, lagMs: Math.round(changedAt - t0) };
    }
    last = cur.f; lastL = cur.l;
  }
  return { f: null, last, waitedMs: Math.round(performance.now() - t0) };
}

/** All LEDs off, then wait for a steady picture (the camera re-adjusts to the darker scene). */
async function settleDark() {
  st.sync = null;
  await pattern({ kind: 'none' }); st.lastSet = new Set();
  await grabStill({ stillMs: 600, timeout: changeTimeout() + 3000 });
}

const changeTimeout = () => Math.max(6000, (st.lagMs > 0 ? st.lagMs : 0) * 3 + 3000);
const flipsBetween = (prevSet, set) => {
  let on = 0; let off = 0;
  for (const i of set) if (!prevSet.has(i)) on++;
  for (const i of prevSet) if (!set.has(i)) off++;
  return { on, off };
};

/**
 * One coded pass: for every code bit, its two complementary halves, each taken once the camera shows it.
 * Starts from the in-step picture the camera check left behind (first half of bit 0 lit).
 */
async function codedPass(label) {
  const n = S.config.pixelCount;
  const plan = balancedOrder(n); // both halves of every bit, every step switching LEDs on and off
  const t0 = performance.now();
  const perLed = st.camCheck?.perLed || 0.35;
  const minPeak = st.camCheck?.minPeak || 10;
  const log = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    st.moved = false;
    // where we are: the check left the first half of bit 0 lit, in step; after a bump, whatever was last sent
    let cur = st.sync;
    if (!cur || attempt > 0) {
      const still = await grabStill({ stillMs: 600, timeout: changeTimeout() + 4000 });
      if (!still) throw new Error('The camera picture never held still (something moving in view, or the camera keeps re-adjusting). Darken the room and try again');
      cur = { ...still, set: st.lastSet || new Set() };
    }
    const lags = [];
    const byBit = []; // byBit[bit] = [picture of phase 0, picture of phase 1]
    const pairs = [];
    for (let k = 0; k < plan.length; k++) {
      await waitWhilePaused();
      if (st.stop) throw new Error('stopped');
      if (st.moved) break;
      const set = new Set(litIndices(plan[k], n));
      const { on, off } = flipsBetween(cur.set, set);
      if (on + off > 0) {
        await pattern(plan[k]); st.lastSet = set;
        let r = await waitSwap(cur, on, off, perLed, minPeak, changeTimeout(), log, `f${k + 1}`);
        if (!r.f) { await pattern(plan[k]); r = await waitSwap(cur, on, off, perLed, minPeak, changeTimeout(), log, `f${k + 1}r`); } // resend once
        if (!r.f) {
          uploadFrame(`${label}-stuck`, r.last || cur.f, { label, view: st.view, result: { reason: 'stuck', frame: k + 1 }, camera: cameraInfo(), timeline: log.slice(-400) });
          throw new Error(`Frame ${k + 1} of the quick pass never showed up in the camera (waited ${Math.round(r.waitedMs / 1000)} s). Keep the room dark and the phone still, and try again`);
        }
        lags.push(r.lagMs);
        cur = { f: r.f, l: r.l, set };
      }
      const { bit, phase } = plan[k];
      (byBit[bit] ||= [])[phase] = cur.l;
      if (byBit[bit][0] && byBit[bit][1]) { pairs[bit] = pairImages(byBit[bit][1], byBit[bit][0], st.w, st.h); byBit[bit] = null; }
      st.message = `${label}: frame ${k + 1} of ${plan.length}${lags.length ? ` (camera delay ${(median(lags) / 1000).toFixed(1)} s)` : ''}`;
      ui.msg.textContent = st.message; updateCaption();
      ui.bar.style.width = `${((k + 1) / plan.length) * 100}%`;
    }
    if (st.moved) { // frames from before and after a bump do not belong together: start over
      st.moved = false; st.paused = false;
      await waitSteady(2000);
      continue;
    }
    st.sync = null;
    await pattern({ kind: 'none' }); st.lastSet = new Set();
    const res = decodeCoded(pairs, st.w, st.h, n, { minPeak });
    res.seconds = Math.round((performance.now() - t0) / 100) / 10;
    res.minPeak = minPeak; res.lagMs = lags.length ? Math.round(median(lags)) : null;
    if (res.lagMs !== null) setLag(res.lagMs);
    post('/api/debug/frame', { name: `${label}-pass`, dataUrl: jpegOf(cur.f), info: { label, view: st.view, result: { reason: 'pass', decoded: res.points.length, blobs: res.blobs, rejected: res.rejected, impure: res.impure, lagMs: res.lagMs, seconds: res.seconds }, camera: cameraInfo(), timeline: log.slice(-600) } }).catch(() => {});
    return res;
  }
  throw new Error('The phone kept moving during the quick pass. Fix it in place and try again.');
}

/** Use a measured camera delay for the one-LED-at-a-time steps (their fixed wait must cover it). */
function setLag(ms) {
  st.lagMs = Math.round(ms);
  st.lagSettle = Math.min(6000, Math.ceil((st.lagMs + 150) / 10) * 10);
  if (ui.lag) ui.lag.textContent = lagText();
}

/** What the camera and browser are doing, stored with each scan and debug upload. */
function cameraInfo() {
  const v = st.source?.video;
  const ts = st.source?.track?.getSettings?.() || {};
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
  return {
    ua: navigator.userAgent, frame: [st.w, st.h], settleMs: settleMs(), lagMs: st.lagMs, locked: st.locked && pick(st.locked, ['exposure', 'focus', 'whiteBalance']),
    video: v ? { w: v.videoWidth, h: v.videoHeight, paused: v.paused, readyState: v.readyState } : null,
    track: pick(ts, ['width', 'height', 'frameRate', 'exposureMode', 'exposureTime', 'exposureCompensation', 'iso', 'focusMode', 'focusDistance', 'whiteBalanceMode', 'colorTemperature', 'zoom']),
  };
}

/** Send a frame to the server (saved in its data/debug folder) so a failed scan can be looked at later. */
function jpegOf(data) {
  const c = document.createElement('canvas'); c.width = st.w; c.height = st.h;
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(data), st.w, st.h), 0, 0);
  return c.toDataURL('image/jpeg', 0.85);
}
function uploadFrame(name, data, info) {
  try { post('/api/debug/frame', { name, dataUrl: jpegOf(data), info }).catch(() => {}); } catch { /* diagnostics only */ }
}

/** Run the camera check; on failure keep the reason on screen (under the preview) and return false. */
async function passCameraCheck(label) {
  const r = await cameraCheck(label);
  st.camProblem = r.ok ? null : r;
  renderGuide();
  if (!r.ok) { st.message = ''; toast('The camera cannot see the LEDs properly; the reason is shown under the preview.', 'bad', 6000); }
  return r.ok;
}

/**
 * Before a quick pass: can the camera see the LEDs, and does its picture keep up? Lights one half of the
 * tree, waits until the picture is steady, then switches between the two halves four times. Each switch
 * must show up as that switch (spots brighter AND other spots darker); the same half must look the same
 * both times. Leaves the first half lit, with its in-step picture in st.sync for the quick pass.
 */
async function cameraCheck(label) {
  const say = (m) => { st.message = m; ui.msg && (ui.msg.textContent = m); updateCaption(); };
  const n = S.config.pixelCount;
  const A = { kind: 'code', bit: 0, phase: 1 }; const B = { kind: 'code', bit: 0, phase: 0 };
  const setA = new Set(litIndices(A, n)); const setB = new Set(litIndices(B, n));
  const log = [];
  st.sync = null;
  let level = null;
  // the picture may still show the tree as it was before (it can run behind): give it time to catch up
  let flush = 2000;
  for (let round = 0; round < 2; round++) {
    say('Checking that the camera sees the LEDs: half the tree on, waiting for a steady picture…');
    const tSent = performance.now();
    level = (await pattern(A))?.level ?? level; st.lastSet = setA;
    const still = await grabStill({ stillMs: 800, timeout: 15000 + flush, minWait: flush - (performance.now() - tSent), log });
    if (!still) {
      const r = { ok: false, reason: 'unsteady', need: 0, stats: { spots: 0, mismatch: 0, need: 0, mean: 0 }, message: 'The camera picture never held still (something moving in view, or the camera keeps re-adjusting its exposure). Keep the room dark and still, and try again.' };
      st.camCheck = { reason: r.reason };
      post('/api/debug/frame', { name: `${label}-unsteady`, dataUrl: jpegOf(await freshFrame()), info: { label, view: st.view, result: { reason: 'unsteady' }, camera: cameraInfo(), timeline: log.slice(-400) } }).catch(() => {});
      return r;
    }
    const minPeak = dotThreshold(still.noise);
    const steps = []; let cur = { ...still, set: setA }; let failed = null;
    for (const [k, spec] of [B, A, B, A].entries()) {
      say(`Checking that the camera sees the LEDs (${k + 1}/4: switching halves)…`);
      const set = spec === A ? setA : setB;
      await pattern(spec); st.lastSet = set;
      const { on, off } = flipsBetween(cur.set, set);
      const ev = await waitSwap(cur, on, off, 0.2, minPeak, 12000, log, `h${k + 1}`);
      if (!ev.f) { failed = { step: k, last: ev.last, waitedMs: ev.waitedMs }; break; }
      steps.push(ev); cur = { f: ev.f, l: ev.l, set };
    }
    let r;
    if (failed) {
      let mean = 0; const f = failed.last || still.f;
      for (let p = 0; p < f.length; p += 4) mean += f[p] + f[p + 1] + f[p + 2];
      mean /= (f.length / 4) * 3;
      const stats = { spots: 0, mismatch: 0, need: 0, mean: +mean.toFixed(1), waitedMs: failed.waitedMs, step: failed.step + 1 };
      r = mean > 110
        ? { ok: false, reason: 'bright', need: 0, stats, message: MESSAGES.bright() }
        : { ok: false, reason: 'lag', need: 0, stats, message: `The tree switched between its two halves, but the camera picture did not show the change within ${Math.round(failed.waitedMs / 1000)} s. Did you see the tree switch? If not, tap Native at the top, wait a few seconds and try again. If it did, make the room darker (the LEDs must be the brightest thing in the picture) and check the whole tree is in view.` };
      r.stats.noise = +still.noise.toFixed(1);
      const info = { label, view: st.view, result: { reason: r.reason, ...r.stats }, level, camera: cameraInfo(), timeline: log.slice(-500) };
      uploadFrame(`${label}-still`, still.f, info);
      if (failed.last) uploadFrame(`${label}-last`, failed.last, { label, view: st.view, result: { reason: r.reason } });
      st.camCheck = info.result;
      return r;
    }
    const lag = median(steps.map((s) => s.lagMs));
    setLag(lag);
    // a delay longer than the catch-up wait means the steady picture may have been an old one: once more
    if (round === 0 && lag * 1.5 + 500 > flush) { flush = Math.round(lag * 2 + 1500); continue; }
    r = assessSwap({ b1: steps[0].l, a1: steps[1].l, b2: steps[2].l, a2: steps[3].l, frameA: steps[3].f }, st.w, st.h, n, minPeak);
    r.stats.noise = +still.noise.toFixed(1);
    r.stats.lags = steps.map((s) => s.lagMs);
    r.stats.perLed = +Math.min(1, Math.max(0.05, r.stats.spots / n)).toFixed(3);
    const info = { label, view: st.view, result: { reason: r.reason, ...r.stats, lagMs: st.lagMs }, level, camera: cameraInfo(), timeline: log.slice(-500) };
    uploadFrame(`${label}-A`, steps[3].f, info);
    uploadFrame(`${label}-B`, steps[2].f, { label, view: st.view, result: { reason: r.reason } });
    st.camCheck = { ...info.result };
    if (r.ok) st.sync = { f: steps[3].f, l: steps[3].l, set: setA }; // tree left on half A, picture in step
    return r;
  }
  return { ok: false, reason: 'lag', need: 0, stats: {}, message: MESSAGES.sync() };
}

/**
 * How long after a lighting change does the phone camera actually show it? Phone cameras buffer a few
 * frames, so this is often 150-300 ms. Measured once per camera session by switching half the LEDs on and
 * timing how long until the picture changes; the settle time is raised to match when it is longer.
 */
async function measureLag() {
  if (st.source.kind !== 'camera' || st.lagMs !== null || st.sync) return;
  const w = st.w; const hh = st.h;
  const luma = (d) => { const o = new Float32Array(w * hh); for (let i = 0, j = 0; j < o.length; i += 4, j++) o[j] = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11; return o; };
  const rise = (base, d) => { let s = 0; for (let i = 0, j = 0; j < base.length; i += 4, j++) { const v = d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11 - base[j]; if (v > 0) s += v; } return s / base.length; };
  const lags = [];
  for (let k = 0; k < 3; k++) {
    st.message = `Measuring the camera's delay (${k + 1}/3)…`; ui.msg && (ui.msg.textContent = st.message); updateCaption();
    await pattern({ kind: 'none' });
    await sleep(500);
    const base = luma(await st.source.grab(w, hh, 2));
    await pattern({ kind: 'code', bit: 0, phase: 1 });
    const t0 = performance.now();
    const samples = [];
    while (performance.now() - t0 < 1200) {
      const d = await st.source.grab(w, hh, 1);
      samples.push([performance.now() - t0, rise(base, d)]);
    }
    const final = median(samples.slice(-6).map((s) => s[1]));
    if (!(final > 0.4)) continue; // too little light change to time it
    const hit = samples.find((s) => s[1] > final * 0.6);
    if (hit) lags.push(hit[0]);
  }
  await pattern({ kind: 'none' });
  if (lags.length >= 2) {
    st.lagMs = Math.round(median(lags));
    st.lagSettle = Math.min(800, Math.ceil((st.lagMs + 30) / 10) * 10);
  } else {
    st.lagMs = -1; // could not tell; keep the setting
  }
  if (ui.lag) ui.lag.textContent = lagText();
}
const lagText = () => (!isFast() ? (st.single?.delayMs ? `Camera delay learned from the LEDs found: ${st.single.delayMs} ms.` : 'Camera delay: learned from the first LEDs found.') : st.lagMs === null ? 'Camera delay: measured when you first check or scan.' : st.lagMs < 0 ? 'Camera delay: could not be measured (too little light change); using the setting above.' : `Camera delay measured: ${st.lagMs} ms, so each frame waits ${settleMs()} ms.`);

// ---------------- turn meter ----------------
/** The view angle the turn meter gives for the current view right now, or null. */
function meterNow() {
  if (st.view === 0) return 0;
  if (viewChange() === 'camera') return st.camZeroed && sensor.available ? +yawToViewAngle(turnValue(), 'camera').toFixed(1) : null;
  if (st.meter) return +(st.meter.base + yawToViewAngle(turnValue(), 'tree')).toFixed(1);
  if (st.turnFor[st.view]) return st.turnFor[st.view].deg;
  if (st.remoteTurn) return st.remoteTurn.deg;
  return null;
}
/** Reading stored with a scan when it starts (null: none available, the planned angle is used). */
function turnForScan() {
  if (st.view === 0) return { deg: 0, mode: viewChange(), by: 'reference' };
  if (viewChange() === 'camera') { const d = meterNow(); return d === null ? null : { deg: d, mode: 'camera', by: 'this phone' }; }
  if (st.turnFor[st.view]) return st.turnFor[st.view];
  if (st.remoteTurn) return { deg: st.remoteTurn.deg, mode: 'tree', by: 'turn meter page' };
  return null;
}
const prevAngle = (k) => { const s = st.scans[k - 1]; return s?.turn && Number.isFinite(s.turn.deg) ? s.turn.deg : angles()[k - 1]; };

function renderTurn() {
  if (!ui.turn) return;
  const k = st.view; const target = angles()[k]; const items = [];
  ui.meterBox = null;
  const big = () => {
    ui.meterBox = h('div', { class: 'meter' }, ui.meterB = h('b', {}), ui.meterS = h('span', {}));
    updateMeter();
    return ui.meterBox;
  };
  if (st.running) { ui.turn.replaceChildren(); return; }
  if (viewChange() === 'camera') {
    if (k === 0) items.push(h('p', { class: 'small dim' }, 'The turn meter starts from here when view 1 is scanned. Then carry the tripod around the tree for each view, aiming at the trunk, same distance and height.'));
    else if (!st.camZeroed) {
      items.push(h('p', { class: 'small' }, 'The turn meter was not running when view 1 was scanned (page reloaded?).'),
        h('button', { class: 'btn small', onclick: act(async () => { if (!(await startSensor())) { toast('No orientation sensor available on this device.', 'warn'); return; } zeroTurn(); st.camZeroed = true; st.view = 0; toast('Meter zeroed: put the camera back exactly at the view 1 spot and re-scan view 1, or carry on if it is there now.', 'ok', 7000); renderViews(); renderHelp(); renderTurn(); }) }, 'Zero it now (camera at the view 1 spot)'));
    } else items.push(big(), h('p', { class: 'small dim' }, `Carry the tripod to your ${S.config.rotation === 'left' ? 'right' : 'left'} around the tree until it says ${Math.abs(Math.round(target))}°, then aim at the trunk. Measured by the phone's gyro: typically within 1–3°.`));
  } else if (k > 0) {
    if (st.meter) {
      items.push(big(),
        h('p', { class: 'small dim' }, 'Turn the tree with this phone lying on it until the number is green. Keep the phone flat and still on the tree while it turns.'),
        h('div', { class: 'btns' },
          h('button', { class: 'btn primary', onclick: () => {
            const deg = meterNow();
            if (!meterPlausible(deg, target)) {
              // e.g. the phone stayed on the tripod: it saw no turn. A wrong reading wrecks the map, the planned angle does not.
              st.meter = null; delete st.turnFor[k];
              toast(`Not recorded: the phone measured ${Math.abs(deg ?? 0).toFixed(0)}° but this view is planned at ${Math.abs(Math.round(target))}°. The phone has to lie on the tree stand and turn WITH the tree. Measure again that way, or just scan: the planned angle is used.`, 'warn', 12000);
              renderTurn(); return;
            }
            st.turnFor[k] = { deg, mode: 'tree', by: 'this phone' }; st.meter = null; toast(`Turn recorded: ${Math.abs(deg).toFixed(1)}°. Put the phone back on the tripod.`, 'ok', 6000); renderTurn();
          } }, 'Done: phone back on tripod'),
          h('button', { class: 'btn', onclick: () => { st.meter = null; renderTurn(); } }, 'Cancel')));
    } else {
      const rec = st.turnFor[k];
      if (rec) items.push(h('div', { class: 'note ok' }, `Turn recorded for view ${k + 1}: ${Math.abs(rec.deg).toFixed(1)}° (from ${by(rec)}).`));
      else if (st.remoteTurn) items.push(big(), h('p', { class: 'small dim' }, `From the turn meter on the tree (${st.remoteTurn.ageS}s ago). It is stored with the scan.`));
      items.push(h('div', { class: 'btns' },
        h('button', { class: `btn ${rec ? '' : 'primary'}`, onclick: act(async () => {
          if (!(await startSensor())) { toast(sensor.denied ? 'Motion & orientation access was refused. Allow it in the browser settings, or use the angle ring.' : 'This device has no orientation sensor. Use the angle ring or marks on the pot.', 'warn', 8000); return; }
          zeroTurn(); st.meter = { base: prevAngle(k) }; renderTurn();
        }) }, rec ? 'Measure again' : 'Measure the turn (phone rides on the tree)'),
        h('a', { class: 'btn', href: '/turn.html', target: '_blank' }, 'Use a second phone'),
        st.source?.kind === 'sim' ? h('button', { class: 'btn', onclick: () => { st.turnFor[k] = { deg: +(st.source.angle + (Math.random() - 0.5) * 3).toFixed(1), mode: 'tree', by: 'simulated meter' }; renderTurn(); renderViews(); } }, 'Simulated meter reading') : null));
      if (!rec) items.push(h('p', { class: 'small dim' }, `Optional. The tree must still be where view ${k} was scanned. Take the phone off the tripod, lay it flat on the tree stand (or tape it to the pot), tap the button, turn the tree, then put the phone back. A phone left on the tripod measures nothing (the tree turning is not seen by the gyro). Without a reading the planned ${Math.abs(Math.round(target))}° is used, which is fine when you turn to marks.`));
    }
  }
  ui.turn.replaceChildren(...items);
}
const by = (rec) => rec.by || 'turn meter';

/** Refresh the big meter number in place (no re-render, so buttons next to it stay clickable). */
function updateMeter() {
  if (!ui.meterBox) return;
  const deg = meterNow() ?? 0;
  const target = angles()[st.view];
  const diff = wrap180(target - deg);
  const ok = Math.abs(diff) <= 2;
  const more = S.config.rotation === 'left' ? diff < 0 : diff > 0;
  ui.meterBox.classList.toggle('ok', ok);
  ui.meterB.textContent = `${Math.abs(deg).toFixed(1)}°`;
  ui.meterS.textContent = ok ? `On target (${Math.abs(Math.round(target))}°)` : `target ${Math.abs(Math.round(target))}° · ${Math.abs(diff).toFixed(0)}° ${more ? 'more' : 'back'}`;
}
let meterTick = 0;
onTurn(() => { const t = performance.now(); if (t - meterTick > 150) { meterTick = t; updateMeter(); } });

async function pollRemoteTurn() {
  if (S.tab !== 'scan' || st.running || viewChange() !== 'tree' || st.view === 0) return;
  let r = null;
  try { r = (await get('/api/turn')).turn; } catch { return; }
  const had = !!st.remoteTurn;
  st.remoteTurn = r;
  if (had !== !!r) renderTurn(); else updateMeter();
}

/** Bring the camera preview to the top of the screen so it is all visible while something runs. */
function showPreview() {
  // instant: a smooth scroll gets cancelled by the status updates that start right away
  ui.cam?.scrollIntoView({ behavior: 'auto', block: 'start' });
}
function updateCaption() {
  if (!ui.caption) return;
  ui.caption.textContent = st.running ? st.message : '';
  ui.caption.style.display = ui.caption.textContent ? '' : 'none';
  if (ui.msg) ui.msg.style.display = ui.caption.textContent ? 'none' : ''; // shown on the picture instead
}

/** Compare a dark frame with one selected LED illuminated. */
async function testOneLed() {
  if (st.running || !st.source || !(await ensureReady())) return;
  const index = Number(ui.testIndex.value);
  if (!ui.testIndex.value || !Number.isInteger(index) || index < 0 || index >= S.config.pixelCount) {
    throw new Error(`Enter an LED index from 0 to ${S.config.pixelCount - 1}.`);
  }
  st.running = true;
  st.stop = false;
  st.paused = false;
  st.moved = false;
  st.phase = 'settling';
  st.review = null;
  st.guide = false;
  st.message = `Testing LED ${index}. Keep the camera still.`;
  ui.testButton.disabled = true;
  ui.testResult.replaceChildren();
  updateStats();
  let began = false;
  try {
    const session = await post('/api/scan/begin');
    began = true;
    st.kind = session.method;
    const scanner = newSingle();
    st.phase = 'testing';
    await scanner.refreshDark();
    await light(index);
    await sleep(Math.max(900, settleMs() + 300));
    const lit = averageFrames([await scanner.frame(), await scanner.frame(), await scanner.frame()]);
    const threshold = S.config.scan.threshold ?? 30;
    const roi = S.config.scan.roi;
    const result = diagnoseLed(scanner.dark, lit, st.w, st.h, { threshold, roi });
    const outside = roi && !result.found && diagnoseLed(scanner.dark, lit, st.w, st.h, { threshold }).found;
    renderLedTest(index, result, lit, threshold, outside);
  } catch (error) {
    if (error.message === 'paused') throw new Error('The test was interrupted. Steady the camera and try again.');
    if (error.message !== 'stopped') throw error;
  } finally {
    if (began) await post('/api/scan/end').catch(() => {});
    st.running = false;
    st.paused = false;
    st.phase = '';
    st.message = '';
    ui.testButton.disabled = false;
    updateStats();
  }
}

function renderLedTest(index, result, lit, threshold, outside) {
  const canvas = h('canvas', { class: 'led-test-frame', width: st.w, height: st.h, 'aria-label': 'Camera image with detected changes highlighted' });
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(st.w, st.h);
  for (let i = 0; i < result.delta.length; i++) {
    const p = i * 4;
    const change = Math.min(1, result.delta[i] / Math.max(threshold, result.peak || 0));
    image.data[p] = lit[p] * 0.35 + change * 230;
    image.data[p + 1] = lit[p + 1] * 0.35 + change * change * 180;
    image.data[p + 2] = lit[p + 2] * 0.35;
    image.data[p + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  if (result.peak > 0) {
    ctx.strokeStyle = result.found ? '#3ddc84' : '#ffd60a';
    ctx.lineWidth = Math.max(2, st.w / 200);
    ctx.beginPath();
    ctx.arc(result.x, result.y, Math.max(8, Math.sqrt(result.size) + 6), 0, Math.PI * 2);
    ctx.stroke();
  }
  const advice = [];
  if (outside) advice.push('A strong spot appears outside the detection area. Redraw it around the whole tree.');
  else if (!result.found && result.peak > 0 && result.snr >= 2.5 && result.peak < threshold) advice.push('If the circle is on the LED, lower Detection threshold in Scan settings and test again.');
  else if (!result.found) advice.push('Try a visible LED and darken the room if the camera image is noisy.');
  if (result.found && result.second > 0.9) advice.push('A second spot is nearly as bright. Check for reflections and narrow the detection area.');
  if (result.clipped >= 0.33) advice.push('The spot is clipped. Lower the camera exposure if the LED looks like a large blob.');
  ui.testResult.replaceChildren(
    h('p', { class: `note ${result.found && !advice.length ? 'ok' : 'warn'}` },
      h('b', {}, `LED ${index} ${result.found ? 'detected' : 'not detected'}.`),
      ` Signal ${Math.round(result.peak)}/255 · threshold ${threshold} · noise ${(result.noise ?? 0).toFixed(1)} · SNR ${result.snr.toFixed(1)} · ${Math.round(100 * result.clipped)}% clipped.`,
      advice.map((line) => h('span', { style: 'display:block' }, line))),
    canvas);
}

/** Quick pass without saving anything: framing for view 1, angle and aim for later views. */
async function checkPosition() {
  if (!(await ensureReady())) return;
  if (st.source.kind === 'camera' && !st.locked) await lockCamera();
  st.running = true; st.stop = false; st.paused = false; st.check = null; st.singleProblem = null; st.review = null;
  showPreview();
  updateStats();
  try {
    const b = await post('/api/scan/begin');
    st.kind = b.method;
    let res;
    if (isFast()) {
      if (b.method !== 'ddp') throw new Error('WLED did not switch to realtime (DDP) lighting within 4 seconds, which Check position needs. Wait a few seconds and try again; if it keeps happening, check "Receive UDP realtime" in WLED Sync settings and that the tree is not running a live sync from elsewhere.');
      await waitSteady(1500);
      if (!(await passCameraCheck('check'))) return;
      await measureLag();
      res = await codedPass('Checking');
    } else {
      // single LEDs spread along the string: works with any camera, no exposure lock needed
      await waitSteady(1500);
      res = await samplePass(st.view === 0 ? 40 : 72); // later views: enough to match ~15 LEDs with view 1
      if (!res.points.length) {
        st.check = null;
        st.singleProblem = res;
        const info = { label: 'test-leds', view: st.view, result: { tested: res.tested, bestPeak: res.bestPeak, threshold: S.config.scan.threshold ?? 30, stats: st.single.stats }, camera: cameraInfo() };
        if (st.single.dark) uploadFrame('test-leds-dark', st.single.dark, info);
        uploadFrame('test-leds-last', await st.source.grab(st.w, st.h, 1), info);
        return;
      }
    }
    const check = { view: st.view, points: res.points, seconds: res.seconds, tested: res.tested, delayMs: res.delayMs, perLedMs: res.perLedMs };
    if (st.view > 0 && st.scans[0]?.points?.length) {
      const base = singleViewModel(st.scans[0]);
      check.est = estimateView(base, { w: st.w, h: st.h, points: res.points });
      if (check.est) check.est.still = sameAsView(st.scans[st.view - 1], res.points, S.config.scan.minConfidence);
      check.advice = adviseView(check.est, angles()[st.view], { turn: S.config.rotation, meterDeg: meterNow() });
    }
    st.check = check;
    speak(check.advice?.lines?.join(' ') || ('Detected ' + check.points.length + ' test lights.'));
    st.message = '';
  } finally {
    st.running = false;
    await post('/api/scan/end').catch(() => {});
    updateStats();
    renderGuide();
  }
}

/** Tripod requirement and camera lock before anything lights up. */
async function ensureReady() {
  if (!st.mounted) { toast('Put the phone on a tripod or something solid and tick the box first.', 'warn'); return false; }
  return true;
}

/** Up to 4 well-separated, clearly detected points of this view, used to check for drift. */
function pickRefs(scan) {
  const cands = scan.points.filter((p) => p.conf >= 0.6 && !p.skipped).sort((a, b) => b.conf - a.conf);
  const refs = [];
  for (const p of cands) {
    if (refs.every((q) => Math.hypot(q.x - p.x, q.y - p.y) > st.h * 0.15)) refs.push(p);
    if (refs.length === 4) break;
  }
  return refs.length >= 3 ? refs : null;
}

/** Re-measure the reference points: how far (median, px) did the picture shift since they were found? */
async function driftCheck(refs) {
  st.single?.invalidate(); // a new dark picture: the phone may have moved
  const shifts = [];
  for (const p of refs) {
    const r = await measure(p.i);
    if (r.conf >= S.config.scan.minConfidence) shifts.push(Math.hypot(r.x - p.x, r.y - p.y));
  }
  return shifts.length >= 2 ? median(shifts) : null;
}

async function runScan(mode) {
  if (st.running) return;
  if (!(await ensureReady())) return;
  const cfg = S.config.scan;
  const n = S.config.pixelCount;
  if (st.source.kind === 'camera' && !st.locked) await lockCamera();
  const prevScan = st.scans[st.view];
  const repair = mode === 'repair';
  if (repair && (!prevScan || prevScan.w !== st.w || prevScan.h !== st.h || !pickRefs(prevScan))) {
    throw new Error('Use the same phone orientation and processing size as the original view. If the reference LEDs cannot be matched, scan the whole view again.');
  }
  if (!repair) st.repair = null;
  const readings = [];
  let repaired = false;
  let camFailed = false;
  // A targeted retry is written only once the original camera position is verified at both ends.
  let scan = repair ? { ...prevScan, points: prevScan.points.slice() } : prevScan;
  if (!scan || mode === 'all' || mode === 'fast') scan = st.scans[st.view] = blankScan(st.view);
  scan.w = st.w; scan.h = st.h; scan.angleDeg = angles()[st.view];
  // how far the tree (or camera) was turned for this view, from the turn meter; kept on resume
  if (mode === 'fast' || mode === 'all' || !scan.turn) {
    if (viewChange() === 'camera' && st.view === 0) { zeroTurn(); st.camZeroed = !!sensor.available; }
    const t = turnForScan();
    if (t && (st.view === 0 || t.by !== 'reference')) scan.turn = t; else delete scan.turn;
  }
  st.meter = null;
  st.running = true; st.stop = false; st.paused = false; st.moved = false; st.guide = false; st.message = ''; st.check = null; st.review = null;
  showPreview();
  renderGuide(); renderTurn();
  try { st.wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
  updateStats();
  let refs = null;
  let began = false;
  try {
    const b = await post('/api/scan/begin');
    began = true;
    st.kind = b.method;
    st.warnings = b.warnings || [];
    if (mode === 'fast' && b.method !== 'ddp') { st.warnings.push('Fast mode needs realtime (DDP) lighting; this view is scanned one LED at a time instead.'); mode = 'all'; }
    ui.warn.replaceChildren(st.warnings.map((w) => h('div', { class: 'note warn' }, w)));
    await countdown(cfg.countdownS);
    const steady = await waitSteady(2000);
    if (steady === 'timeout') throw new Error('The phone did not stay still. Fix it on the tripod and start again');
    // only the coded quick pass needs the camera check (many LEDs switch at once); one LED at a time
    // just starts: the camera's delay is learned from the first LEDs it finds
    if (mode === 'fast') {
      if (!(await passCameraCheck(`view${st.view + 1}`))) {
        camFailed = true; // nothing scanned: leave the view as it was
        throw new Error('stopped');
      }
      await measureLag();
    }
    newSingle();
    scan.debug = { camera: cameraInfo(), camCheck: st.camCheck };

    let todo;
    if (repair) {
      refs = pickRefs(prevScan);
      st.message = 'Matching the camera position to the original view…';
      updateStats();
      const shift = await driftCheck(refs);
      if (shift === null || shift > driftTolerance()) {
        throw new Error('The camera does not match the saved view. Return to its original position and aim, or scan the whole view again.');
      }
      const seen = new Set(scan.points.filter(good).map((p) => p.i));
      const conflicts = new Set(st.repair.conflicts);
      todo = st.repair.indices.filter((i) => !seen.has(i) || conflicts.has(i));
    } else if (mode === 'fast') {
      scan.mode = 'fast';
      const res = await codedPass('Quick pass');
      await settleDark(); // the camera re-adjusts to the dark tree before single LEDs are measured
      scan.coded = { decoded: res.points.length, blobs: res.blobs, rejected: res.rejected, duplicates: res.duplicates, impure: res.impure, seconds: res.seconds, lagMs: res.lagMs };
      scan.points = res.points.map((p) => ({ ...p }));
      const minDecoded = Math.max(10, Math.round(n * 0.08));
      if (res.points.length < minDecoded) {
        // the quick pass did not work here (camera, reflections...): don't save an empty view, do it the slow way
        toast(`The quick pass identified only ${res.points.length} LEDs (${res.blobs} light spots seen). Scanning this view one LED at a time instead (about ${Math.ceil((n * (2 * settleMs() + 150)) / 60000)} min).`, 'warn', 10000);
        scan.coded.fellBack = true;
        scan.points = [];
      }
      // spot checks: a few decoded LEDs lit on their own must appear where the code said
      const pool = scan.points.filter(good);
      const sample = [];
      for (let k = 0; k < 6 && pool.length; k++) sample.push(pool[Math.floor(((k + 0.5) * pool.length) / 6)]);
      let bad = 0; let checked = 0;
      for (const p of sample) {
        if (st.stop) break;
        const r = await measure(p.i);
        if (r.conf < cfg.minConfidence) continue;
        checked++;
        if (Math.hypot(r.x - p.x, r.y - p.y) > 4) bad++;
      }
      scan.coded.spotChecks = { checked, bad };
      if (scan.coded.fellBack) {
        todo = Array.from({ length: n }, (_, i) => i);
      } else if (bad >= 2) {
        toast(`${bad} of ${checked} spot checks disagreed with the quick pass (reflections or camera movement?). Scanning this view one LED at a time instead.`, 'warn', 9000);
        scan.points = [];
        todo = Array.from({ length: n }, (_, i) => i);
      } else {
        const goodSet = new Set(scan.points.filter(good).map((p) => p.i));
        const weak = scan.points.filter((p) => !good(p)).map((p) => p.i);
        scan.points = scan.points.filter(good);
        const unresolved = [...res.unresolved, ...weak].sort((a, b) => a - b);
        todo = followUpList(unresolved, goodSet, 2);
        const skip = new Set(unresolved.filter((i) => !todo.includes(i)));
        for (const i of skip) scan.points.push({ i, x: 0, y: 0, conf: 0, skipped: true });
      }
      refs = pickRefs(scan);
      await saveScan(scan);
      st.message = `Quick pass found ${scan.coded.decoded} LEDs in ${scan.coded.seconds} s. Now ${todo.length} more one at a time.`;
      updateStats();
    } else if (mode === 'missing') {
      todo = scan.points.filter((p) => !good(p) && !p.skipped).map((p) => p.i);
    } else {
      if (st.sync) await settleDark(); // the camera check left half the tree on
      const have = new Set(scan.points.map((p) => p.i));
      todo = [];
      for (let i = 0; i < n; i++) if (!have.has(i)) todo.push(i);
    }

    const t0 = performance.now();
    let k = 0;
    for (const i of todo) {
      await waitWhilePaused();
      if (st.stop) break;
      if (st.moved) {
        st.moved = false;
        await waitSteady(1500);
        refs = refs || pickRefs(scan);
        st.single.invalidate();
        if (refs) {
          const shift = await driftCheck(refs);
          if ((repair && shift === null) || (shift !== null && shift > driftTolerance())) {
            scan.drift = shift === null ? null : +shift.toFixed(1);
            st.restart = true;
            st.message = shift === null ? 'The reference LEDs could not be matched.' : `The picture moved by ${shift.toFixed(1)} px, so this view no longer lines up. Re-scan the view.`;
            break;
          }
          st.message = `Back in place (shift ${shift === null ? '?' : shift.toFixed(1)} px). Continuing.`;
        }
      }
      const r = await measure(i);
      const pt = { i, x: +r.x.toFixed(2), y: +r.y.toFixed(2), conf: +r.conf.toFixed(3), peak: Math.round(r.peak), snr: +r.snr.toFixed(1) };
      if (r.ms != null) pt.ms = r.ms;
      if (r.stale) pt.stale = r.stale;
      if (repair && r.found && good(pt)) readings.push(pt);
      if (!repair) {
        const at = scan.points.findIndex((p) => p.i === i);
        if (at >= 0) scan.points[at] = pt; else scan.points.push(pt);
      }
      if (!refs && scan.points.filter(good).length >= 12) refs = pickRefs(scan);
      k++;
      const per = (performance.now() - t0) / k;
      const left = Math.ceil(((todo.length - k) * per) / 1000);
      const d = st.single.delayMs;
      st.message = `LED ${i} ${good(pt) ? 'found' : 'not seen'} · ${left > 90 ? `about ${Math.ceil(left / 60)} min` : `${left} s`} left${d ? ` · camera delay ${d} ms` : ''}`;
      if (k % 4 === 0 || k === todo.length) updateStats();
      if (!repair && k % 25 === 0) saveScan(scan).catch(() => {});
    }

    // end of view: did the camera stay put the whole time?
    if (!st.stop && !st.restart && refs) {
      const shift = await driftCheck(refs);
      scan.drift = shift === null ? null : +shift.toFixed(1);
      if ((repair && shift === null) || (shift !== null && shift > driftTolerance())) {
        st.restart = true;
        if (!repair) toast(`The camera shifted ${shift.toFixed(1)} px during this view. Re-scan it with the phone fixed more firmly.`, 'bad', 10000);
      }
    }
    if (repair) {
      if (st.restart) throw new Error('The camera shifted or lost its reference LEDs. The original view was kept.');
      if (st.stop) { st.message = 'Targeted scan stopped. The original view was kept.'; return; }
      await post('/api/scan/end');
      began = false;
      const applied = await reviewMap({ view: st.view, savedAt: prevScan.savedAt, points: readings });
      st.message = applied ? 'Improved positions saved. Review the map in Check.' : 'Original view and map kept.';
      if (applied) {
        st.repair = null;
        repaired = true;
      }
      return;
    }
    if (!st.stop && !st.restart && scan.points.length >= n) scan.finishedAt = new Date().toISOString();
    // how far was the tree actually turned? (stored; the map uses it instead of the nominal angle)
    if (st.view > 0 && st.scans[0]?.points?.length) {
      const est = estimateView(singleViewModel(st.scans[0]), scan);
      if (est?.angleDeg !== undefined) { scan.measuredAngleDeg = est.angleDeg; scan.guide = est; }
    }
    await saveScan(scan);
    const c = counts(scan);
    if (!st.stop && !st.restart) {
      const mins = Math.round((Date.now() - new Date(scan.startedAt).getTime()) / 1000);
      st.message = `View ${st.view + 1} done in ${mins} s: ${c.found} LEDs found${c.skipped ? `, ${c.skipped} left to the other views (far side)` : ''}${c.missing ? `, ${c.missing} not detected` : ''}.${st.view > 0 ? (scan.turn ? (meterPlausible(scan.turn.deg, scan.angleDeg) ? ` Turn meter: ${nearAngle(scan.turn.deg, scan.angleDeg)}°.` : ` The turn meter read ${nearAngle(scan.turn.deg, scan.angleDeg)}°, too far from the planned ${Math.abs(Math.round(scan.angleDeg))}° to be real: it is ignored and the planned angle is used.`) : ' No turn meter reading: the planned angle is used.') : ''}`;
      if (c.found < n * 0.2) {
        toast('Very few LEDs were detected. Check: dark room, whole tree in frame, the detection area, the LED count (Setup).', 'warn', 9000);
        // keep what the camera saw on the computer (data/debug) so it can be looked at
        const info = { label: `view${st.view + 1}-few`, view: st.view, result: { found: c.found, stats: st.single?.stats, delayMs: st.single?.delayMs }, camera: cameraInfo() };
        if (st.single?.dark) uploadFrame(`view${st.view + 1}-dark`, st.single.dark, info);
      }
      nextPrompt(st.view);
      if (st.view + 1 < S.config.views && !st.scans[st.view + 1]?.finishedAt) { st.view++; if (st.source.kind === 'sim') st.source.setView(st.view); renderHelp(); }
    } else if (st.stop) st.message = `Stopped at ${c.done}/${n}. Progress is saved; you can resume.`;
  } catch (e) {
    if (e.message !== 'stopped') {
      st.message = repair ? e.message : `Scan interrupted: ${e.message}`;
      toast(st.message, 'bad', 8000);
    }
    if (camFailed) { st.message = ''; st.scans[st.view] = prevScan; } // nothing was scanned: the reason is shown under the preview
    else if (!repair && began) await saveScan(scan).catch(() => {});
  } finally {
    st.running = false; st.paused = false; st.restart = false;
    try { await st.wake?.release(); } catch { /* ignore */ }
    if (began) await post('/api/scan/end').catch(() => {});
    updateStats();
    renderGuide();
    renderTurn();
    if (repaired && S.tab === 'scan') go('map');
  }
}

async function buildFrontFromView() {
  await post('/api/layouts/generate', { frontView: st.view });
  go('wled');
}

async function reconstructNow() { await reviewMap(); }

async function reviewMap(repair) {
  const params = repair ? { repair } : {};
  if (repair || !S.pixels.meta.assumed) {
    const { before, after, revision, recovered } = await post('/api/reconstruct', { ...params, preview: true });
    const metric = (title, get) => h('div', { class: 'row' }, h('span', {}, title),
      h('b', {}, (before ? get(before) : '—') + ' → ' + get(after)));
    const accept = await confirmBox('Review the new map', h('div', {},
      h('p', {}, repair ? recovered + ' new LED measurements passed the 3D checks. Cancel to keep the original view and map.' : 'Compare the saved map with the new scan. Cancel to keep the saved map.'),
      metric('Placed in 3D', (m) => m.counts.tri + ' / ' + m.n),
      metric('Estimated depth', (m) => m.counts.single),
      metric('Filled gaps', (m) => m.counts.interp),
      metric('Rejected heights', (m) => m.heightCheck?.dropped ?? '—'),
      metric('Fit error', (m) => m.rmsPx + ' px'),
      h('p', { class: 'small dim' }, 'Lower fit error is better for the same camera setup. Extra views can expose disagreements.'),
      after.handednessCertain === false ? h('div', { class: 'note warn' }, 'Front and back are uncertain. Run the Facing test after saving.') : null,
      before && before.counts.tri > after.counts.tri ? h('div', { class: 'note warn' }, 'Fewer LEDs have measured depth on the new map.') : null),
    'Use new map');
    if (!accept) return false;
    params.revision = revision;
  }
  const r = await post('/api/reconstruct', params);
  await loadPixels();
  await loadLayouts().catch(() => {});
  const c = r.meta.counts;
  const ang = r.meta.angles;
  toast(`Map built: ${c.tri} triangulated, ${c.single} with estimated depth, ${c.interp} interpolated, ${c.fixed} outliers fixed.${ang?.solved ? ` View angles solved: ${ang.used.map((a) => `${Math.round(a)}°`).join(', ')}.` : ''}`, 'ok', 8000);
  if (!repair) go('map');
  return true;
}

// ---------------- video scan ----------------
// The tree loops a light sequence; the phone's own Camera app records it (exposure can be locked there,
// every frame is kept, nothing is time-critical); the video is uploaded and decoded on the computer.
const isVideo = () => (S.config.scan.capture || 'video') === 'video';
const vs = { status: null, busy: false, phase: '', pct: 0, result: null, error: null };

async function refreshSequence() {
  try { vs.status = await get('/api/scan/sequence'); } catch { vs.status = null; }
  renderVideo();
}

function uploadVideo(file) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/scan/video?view=${st.view}`);
    xhr.setRequestHeader('Content-Type', file.type || 'video/mp4');
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) { vs.pct = e.loaded / e.total; vs.phase = `Uploading the video… ${Math.round(vs.pct * 100)}%`; renderVideo(); } };
    xhr.upload.onload = () => { vs.phase = 'Analysing the video on the computer (about 20–40 s)…'; renderVideo(); };
    xhr.onload = () => {
      let j = null; try { j = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && j) resolve(j); else reject(new Error(j?.error || `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error('The upload failed (network). Check the phone is on the same Wi-Fi and try again.'));
    xhr.send(file);
  });
}

/** A video from the Camera app or the photo library. */
async function onVideoChosen(file) {
  if (!file || vs.busy) return;
  vs.busy = true; vs.error = null; vs.result = null;
  try { await processVideo(file); } catch (e) { vs.error = e.message; } finally { vs.busy = false; vs.phase = ''; renderVideo(); }
}

// ---- recording inside the page ----
// The page records the camera stream itself (MediaRecorder) while the tree plays the light sequence, then
// uploads the recording. Unlike the live scan nothing is judged frame by frame while recording: the
// computer finds the sequence in the recording afterwards and averages the settled frames of each pattern.
const recordSeconds = () => {
  const cycle = (vs.status?.cycleMs || (codeLength(S.config.pixelCount) * 2 + 6) * 500) / 1000;
  return Math.max(30, Math.ceil(cycle * 2.2)); // two full cycles of the sequence, averaged
};

function pickMime() {
  const types = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return types.find((t) => { try { return window.MediaRecorder?.isTypeSupported?.(t); } catch { return false; } }) || '';
}

function recordStream(stream, seconds, onTick) {
  return new Promise((resolve, reject) => {
    const mime = pickMime();
    let rec;
    try { rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: 8_000_000 }); } catch (e) {
      reject(new Error(`This browser could not start recording (${e.message}). Use "the Camera app instead" below.`));
      return;
    }
    const chunks = [];
    let tick = null;
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onerror = (e) => { clearInterval(tick); reject(new Error(`Recording failed: ${e.error?.message || 'unknown error'}`)); };
    rec.onstop = () => { clearInterval(tick); resolve(new Blob(chunks, { type: (rec.mimeType || mime || 'video/mp4').split(';')[0] })); };
    rec.start(1000);
    const t0 = performance.now();
    tick = setInterval(() => {
      const left = Math.max(0, Math.ceil(seconds - (performance.now() - t0) / 1000));
      onTick(left);
      if (left <= 0 && rec.state !== 'inactive') rec.stop();
    }, 250);
  });
}

function setVCaption(text) {
  if (!ui.vcaption) return;
  ui.vcaption.textContent = text;
  ui.vcaption.style.display = text ? '' : 'none';
}

async function openCameraForVideo() {
  try { await openCamera(); } catch (e) { vs.error = e.message; renderVideo(); throw e; }
  if (st.source?.kind === 'sim') st.source.setView(st.view);
}

/** One tap: open the camera if needed, start the light sequence, record two cycles, upload, decode. */
async function recordView() {
  if (vs.busy) return;
  vs.busy = true; vs.error = null; vs.result = null; vs.pct = 0;
  let wake = null;
  try {
    if (!st.source) { vs.phase = 'Opening the camera…'; renderVideo(); await openCameraForVideo(); }
    if (!window.MediaRecorder) throw new Error('This browser cannot record video inside the page. Use "the Camera app instead" below.');
    try { wake = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
    await refreshSequence();
    if (!vs.status?.running) {
      vs.phase = 'Starting the light sequence…'; renderVideo();
      await post('/api/scan/sequence', { on: true });
      await refreshSequence();
    }
    // let the camera adjust to the lit tree, then freeze what this browser allows (white balance on iPhones)
    vs.phase = 'Letting the camera adjust to the lit tree…'; renderVideo();
    await sleep(2500);
    if (st.source.kind === 'camera') { try { st.locked = await st.source.lock(); } catch { /* best effort */ } }
    const secs = recordSeconds();
    const stream = st.source.stream || st.source.el.captureStream?.(30);
    if (!stream) throw new Error('No camera picture to record. Reload the page and try again.');
    if (st.source.kind === 'sim') st.source.fast(true);
    const blob = await recordStream(stream, secs, (left) => {
      vs.phase = `Recording – keep the phone still (${left} s)`;
      vs.pct = 1 - left / secs;
      setVCaption(`● Recording ${left} s – keep still`);
      renderVideo();
    });
    if (st.source?.kind === 'sim') st.source.fast(false);
    setVCaption('');
    if (blob.size < 20000) throw new Error('The recording came out empty. Reload the page and try again, or use the Camera app instead.');
    await processVideo(blob);
  } catch (e) {
    vs.error = e.message;
  } finally {
    if (st.source?.kind === 'sim') st.source.fast(false);
    setVCaption('');
    try { await wake?.release(); } catch { /* ignore */ }
    vs.busy = false; vs.phase = '';
    renderVideo();
  }
}

/** Upload a recording of the current view, save the decoded view, move on to the next view. */
async function processVideo(file) {
  vs.pct = 0; vs.phase = 'Uploading the video…';
  renderVideo();
  const view = st.view;
  const r = await uploadVideo(file);
  if (view !== st.view) throw new Error('The selected view changed during upload. No view was saved.');
  if (r.quality?.savedAt != null || r.quality?.prior > 0) {
    const replace = await confirmBox('Replace view ' + (view + 1) + '?', h('div', {},
      h('p', {}, 'Reliable LEDs in the saved view and new recording'),
      h('b', {}, r.quality.prior + ' → ' + r.quality.found),
      r.quality.weaker ? h('p', { class: 'note warn' }, 'The new recording found substantially fewer LEDs.') : null,
      r.preview ? h('img', { class: 'vprev', src: r.preview, alt: 'New detections' }) : null,
      h('p', {}, 'Cancel keeps the original camera measurements.')), 'Replace view');
    if (!replace) return;
  }
  const scan = blankScan(view);
  scan.w = r.w; scan.h = r.h; scan.angleDeg = angles()[view]; scan.mode = 'video';
  if (viewChange() === 'camera' && view === 0) { zeroTurn(); st.camZeroed = !!sensor.available; }
  const t = turnForScan();
  if (t && (view === 0 || t.by !== 'reference')) scan.turn = t;
  scan.points = [...r.points.map((p) => ({ ...p, via: 'video' })), ...r.unresolved.map((i) => ({ i, x: 0, y: 0, conf: 0, skipped: true }))];
  scan.coded = r.stats;
  scan.finishedAt = new Date().toISOString();
  await saveScan({ ...scan, expectedSavedAt: r.quality?.savedAt, expectedSetup: r.quality?.setup });
  st.scans[view] = scan;
  vs.result = { view, ...r };
  updateCoverage(ui.coverage, st.scans, S.config, false);
  nextPrompt(view);
  st.meter = null;
  if (view + 1 < S.config.views && !st.scans[view + 1]?.finishedAt) st.view = view + 1;
  if (st.source?.kind === 'sim') st.source.setView(st.view);
  renderViews(); renderHelp(); renderTurn(); renderButtons();
}

function renderVideo() {
  if (!ui.video) return;
  const s = vs.status;
  const items = [];
  if (s && s.videoSupported === false) items.push(h('div', { class: 'note bad' }, 'Video scanning needs ffmpeg on the computer running TreeMapper. Install it (in a terminal: winget install Gyan.FFmpeg), then restart the server.'));
  const n = S.config.pixelCount;
  const cycleS = s?.cycleMs ? Math.round(s.cycleMs / 1000) : Math.round(((codeLength(n) * 2 + 6) * 500) / 1000);
  const recS = recordSeconds();
  // the light sequence starts by itself when a scan is started (it keeps running between views)
  const startSeq = () => {
    if (vs.status?.running) return;
    post('/api/scan/sequence', { on: true }).then(refreshSequence).catch((e) => { vs.error = e.message; renderVideo(); });
  };
  const picked = (e) => { const f = e.target.files?.[0]; e.target.value = ''; onVideoChosen(f); };
  // fallbacks: "capture" opens the phone's camera app straight away; the other input opens the photo library
  const camInput = h('input', { type: 'file', accept: 'video/*', capture: 'environment', style: 'display:none', onchange: picked });
  const libInput = h('input', { type: 'file', accept: 'video/*', style: 'display:none', onchange: picked });
  items.push(h('div', { class: 'vstep' },
    camInput, libInput,
    !st.source && !vs.busy ? h('button', { class: 'btn block', onclick: () => { vs.error = null; openCameraForVideo().then(() => renderVideo()).catch(() => {}); } }, 'Open the camera to frame the tree') : null,
    h('button', { class: 'btn primary block big', disabled: vs.busy, onclick: () => recordView() }, vs.busy ? 'Working…' : `● Scan view ${st.view + 1}`),
    h('ol', { class: 'small' },
      h('li', {}, 'Phone on the tripod, whole tree inside the outline. Dark room.'),
      h('li', {}, `Tap Scan. The tree plays its light sequence and this page records it for ${recS} s: keep the phone still and the page open.`),
      h('li', {}, 'It uploads by itself and the computer finds the LEDs (about 30 s). Then turn the tree and scan the next view.')),
    vs.busy ? h('div', {}, h('div', { class: 'progress' }, h('div', { style: `width:${Math.round((vs.phase.startsWith('Analys') ? 1 : vs.pct) * 100)}%` })), h('p', { class: 'small' }, vs.phase)) : null));
  if (vs.error) items.push(h('div', { class: 'note bad' }, vs.error));
  if (vs.result) {
    const r = vs.result; const c = r.stats;
    const nGood = r.points.filter((p) => p.conf >= S.config.scan.minConfidence).length;
    items.push(h('div', { class: `note ${nGood >= n * 0.2 ? 'ok' : 'warn'}` },
      `View ${r.view + 1}: ${nGood} LEDs found (${c.visible} seen switching on, ${c.cycles} cycles of the sequence in the video). `,
      c.stability ? 'Matched LED positions in ' + (c.stability.checked - c.stability.shifted) + ' of ' + c.stability.checked + ' checks. ' : '',
      nGood < n * 0.2 ? 'That is few: check the whole tree is in view, lock the exposure darker, and darken the room.'
        : st.scans.filter((x) => x?.finishedAt).length >= S.config.views ? 'All views recorded: build the map below.'
          : st.view !== r.view ? `Now turn the tree for view ${st.view + 1} and tap Scan view ${st.view + 1}.` : 'Pick the next view above, turn the tree to it and scan again.'));
    if (r.preview) items.push(h('img', { src: r.preview, class: 'vprev', alt: 'Found LEDs' }));
  }
  items.push(h('p', { class: 'small dim' },
    'Light sequence: ', s?.running ? h('span', { style: 'color:var(--accent)' }, `running (repeats every ${cycleS} s)`) : 'off (starts when you scan)',
    s?.running ? h('span', {}, ' · ', h('a', { href: '#', style: 'color:var(--info)', onclick: (e) => { e.preventDefault(); post('/api/scan/sequence', { on: false }).then(refreshSequence).catch(() => {}); } }, 'stop it')) : null,
    '. Other ways: ', h('a', { href: '#', style: 'color:var(--info)', onclick: (e) => { e.preventDefault(); if (vs.busy) return; vs.error = null; startSeq(); camInput.click(); } }, 'the Camera app instead'),
    ' · ', h('a', { href: '#', style: 'color:var(--info)', onclick: (e) => { e.preventDefault(); if (vs.busy) return; vs.error = null; startSeq(); libInput.click(); } }, 'a video recorded earlier'),
    '. Ornaments are fine. Recordings are analysed on the computer and stay on your network.'));
  const done = st.scans.filter((x) => x && x.points.filter(good).length > 5).length;
  const scan = st.scans[st.view];
  if (!vs.busy && scan?.finishedAt && counts(scan).found >= 6) {
    items.push(h('button', { class: 'btn', onclick: act(buildFrontFromView) }, 'Build front 2D from this view'));
  }
  if (done >= 2) items.push(h('div', { class: 'btns' }, h('button', { class: 'btn primary block', onclick: act(reconstructNow) }, `Reconstruct from ${done} views →`)));
  (ui.vbody || ui.video).replaceChildren(...items);
}

function render() {
  const cfg = S.config.scan;
  const mounted = check('The phone is on a tripod or a solid stand (required)', st.mounted, async (v) => {
    st.mounted = v;
    if (v) { await startMotion(); await startSensor(); }
    renderButtons(); renderMotion(); renderTurn();
  });
  const vc = viewChange();
  const video = isVideo();
  const how = video ? 'video' : isFast() ? 'fast' : 'single';
  const pick = (patch) => () => { st.roiDraw = false; saveConfig({ scan: patch }).then(() => { render(); if (isVideo()) refreshSequence(); }); };
  const viewMin = Math.max(1, Math.round((S.config.pixelCount * 0.4) / 60));
  root.replaceChildren(
    h('div', { class: 'card' },
      h('h2', {}, 'Scan'),
      h('div', { class: 'chips' },
        h('button', { class: `chip ${how === 'single' ? 'on' : ''}`, disabled: st.running, onclick: pick({ capture: 'live', mode: 'thorough' }) }, 'One LED at a time (recommended)'),
        h('button', { class: `chip ${how === 'fast' ? 'on' : 'adv'}`, disabled: st.running, onclick: pick({ capture: 'live', mode: 'fast' }) }, 'Fast coded'),
        h('button', { class: `chip ${how === 'video' ? 'on' : 'adv'}`, disabled: st.running, onclick: pick({ capture: 'video' }) }, 'Record a video')),
      h('p', { class: 'small dim' }, {
        single: `The tree stays dark except for one LED at a time, so the phone's automatic exposure has nothing to react to (the method WLED-Mapper uses). Each LED is taken as soon as the camera shows it; the camera's delay is learned from the first LEDs. About ${viewMin} min per view for ${S.config.pixelCount} LEDs. Start with Check framing.`,
        fast: `Fast: all LEDs blink their own code at once (about 23 frames), then the ones that were hidden behind a neighbour are lit one at a time. Needs a camera whose picture keeps up; on iPhones it often does not. LEDs on the far side are left to the other views${S.config.views < 4 ? ', so use 4 views (Setup tab) with this mode' : ''}.`,
        video: 'Tap Scan: this page records the tree for about 30 s while it plays a light sequence, then the computer finds the LEDs in the recording.',
      }[how]),
      h('div', { class: 'small dim', style: 'margin-top:8px' }, 'Between views:'),
      h('div', { class: 'chips' },
        h('button', { class: `chip ${vc === 'tree' ? 'on' : ''}`, disabled: st.running, onclick: () => { st.meter = null; saveConfig({ scan: { viewChange: 'tree' } }).then(render); } }, 'I turn the tree'),
        h('button', { class: `chip ${vc === 'camera' ? 'on' : ''}`, disabled: st.running, onclick: () => { st.meter = null; saveConfig({ scan: { viewChange: 'camera' } }).then(render); } }, 'I move the camera around it')),
      ui.views = h('div', { class: 'chips' }),
      ui.coverage = coveragePanel(),
      'speechSynthesis' in window ? check('Speak positioning tips', spoken, (v) => {
        spoken = v;
        if (v) speak(ui.help.textContent); else window.speechSynthesis.cancel();
      }) : null,
      ui.help = h('div', { class: 'small' }),
      ui.turn = h('div', { class: 'turn' }),
      ui.video = h('div', { class: 'video', style: video ? '' : 'display:none' },
        // its own preview (kept out of the part that is redrawn, so the picture never jumps while recording)
        ui.vcam = h('div', { class: 'cam' },
          ui.vmedia = h('div', {}, h('div', { style: 'aspect-ratio:3/4;max-height:50vh;display:flex;align-items:center;justify-content:center;color:var(--dim)' }, 'Camera preview')),
          ui.vcaption = h('div', { class: 'caption', style: 'display:none' })),
        ui.vbody = h('div', {})),
      h('div', { style: video ? 'display:none' : '' },
        mounted,
        h('p', { class: 'small dim' }, 'Not hand-held: even a few pixels of movement put LEDs in the wrong place. It stays put during a view; between views it may move (to read the turn, or to the next spot).'),
        ui.motion = h('div', { class: 'row' }),
        ui.camMsg = h('div', {}),
        // the preview, with the progress, status and buttons right under it so they fit on one screen
        ui.cam = h('div', { class: 'cam' }, ui.media = h('div', {}, h('div', { style: 'aspect-ratio:3/4;max-height:50vh;display:flex;align-items:center;justify-content:center;color:var(--dim)' }, 'Camera preview')), ui.caption = h('div', { class: 'caption', style: 'display:none' })),
        ui.barWrap = h('div', { class: 'progress' }, ui.bar = h('div', {})),
        ui.msg = h('p', { class: 'small' }),
        ui.buttons = h('div', { class: 'btns' }),
        ui.testPanel = h('div', { class: 'led-test', hidden: true },
          h('div', { class: 'row' },
            h('label', { class: 'field' }, 'LED index', ui.testIndex = h('input', { type: 'number', inputmode: 'numeric', min: 0, max: S.config.pixelCount - 1, step: 1, value: Math.floor(S.config.pixelCount / 2) })),
            ui.testButton = h('button', { class: 'btn small', onclick: act(testOneLed) }, 'Run test')),
          ui.testResult = h('div', {})),
        ui.review = h('div', {}),
        ui.guide = h('div', {}),
        ui.stats = h('div', { class: 'stats' }),
        ui.warn = h('div', {}),
        ui.camCtl = h('div', {}))),
    h('div', { class: 'card adv' },
      h('h2', {}, 'Scan settings'),
      slider('Detection threshold', { min: 8, max: 120, step: 1, value: cfg.threshold ?? 30, fmt: (v) => `${v}`, onChange: (v) => saveConfig({ scan: { threshold: v } }) }),
      h('p', { class: 'small dim' }, 'How much brighter (0–255) a spot must get to count as the lit LED. Lower finds dimmer LEDs; raise it if reflections or flicker are taken for LEDs.'),
      slider('Minimum wait after lighting an LED', { min: 0, max: 600, step: 10, value: cfg.settleMs, fmt: (v) => `${v} ms`, onChange: (v) => saveConfig({ scan: { settleMs: v } }) }),
      slider('New dark picture every … LEDs', { min: 1, max: 60, step: 1, value: cfg.darkEvery, fmt: (v) => (v === 1 ? 'every LED' : `${v} LEDs`), onChange: (v) => saveConfig({ scan: { darkEvery: v } }) }),
      slider('Minimum confidence', { min: 0.05, max: 0.9, step: 0.05, value: cfg.minConfidence, fmt: (v) => v.toFixed(2), onChange: (v) => { saveConfig({ scan: { minConfidence: v } }).then(updateStats); } }),
      slider('Countdown', { min: 0, max: 15, step: 1, value: cfg.countdownS, fmt: (v) => `${v} s`, onChange: (v) => saveConfig({ scan: { countdownS: v } }) }),
      slider('Processing size (short side)', { min: 240, max: 720, step: 40, value: cfg.procWidth, fmt: (v) => `${v} px`, onChange: (v) => saveConfig({ scan: { procWidth: v } }) }),
      h('p', { class: 'small dim' }, 'Each LED is taken once the camera shows it in two frames in a row; the wait is learned from the LEDs already found, so the minimum wait can usually stay low. A dark picture is taken again every few dozen LEDs in case the room light changes.'),
      ui.lag = h('p', { class: 'small' }, lagText())),
    h('div', { class: 'card' },
      h('h2', {}, 'Tips'),
      h('ul', { class: 'small' },
        h('li', {}, 'For exact turns, print the ', h('a', { href: `/angle-ring.html?views=${S.config.views}&turn=${S.config.rotation === 'left' ? 'left' : 'right'}`, target: '_blank', style: 'color:var(--info)' }, 'angle ring'), ' and put it under the tree stand, or mark the pot with tape at equal spacing.'),
        h('li', {}, 'Dark room, curtains closed, screens off. Lock the phone\'s rotation.'),
        h('li', {}, 'Tripod or a solid stand; a phone clamp on a chair back works. Tapping the screen nudges it: the scan waits until it is still again.'),
        h('li', {}, 'Short exposure: LEDs should be small dots, not blooming blobs.'),
        h('li', {}, 'Baubles, tinsel, windows and glossy floors reflect LEDs. Reflections are usually dimmer and get rejected, but covering a mirror or TV behind the tree helps.'),
        h('li', {}, 'Leave this page open and the screen on; the scan pauses if the phone locks.'))),
  );
  attachMedia();
  renderViews(); renderHelp(); renderMotion(); renderGuide(); renderTurn(); updateStats();
  if (video) { renderVideo(); refreshSequence(); }
}

export function init(el) {
  root = el;
  document.addEventListener('visibilitychange', () => { if (document.hidden && st.running && !st.paused) { st.paused = true; st.message = 'Paused because the page went to the background. Tap Resume.'; updateStats(); updateCaption(); } });
  window.addEventListener('resize', drawOverlay);
  setInterval(() => { if (S.tab === 'scan') { renderMotion(); pollRemoteTurn(); } }, 1000);
}

export async function show() {
  try { st.scans = (await get('/api/scans')).scans; } catch { st.scans = []; }
  while (st.scans.length < S.config.views) st.scans.push(null);
  if (!st.running) { st.repair = null; st.message = ''; }
  if (S.scanRecommendation) {
    st.repair = S.scanRecommendation;
    S.scanRecommendation = null;
    st.view = st.repair.view;
  }
  if (st.view >= S.config.views) st.view = 0;
  render();
}

export function hide() {
  if (spoken) window.speechSynthesis?.cancel();
  if (st.running || vs.busy) return; // keep scanning / recording in the background tab of the app
  if (st.guide || st.review) { st.guide = false; st.review = null; post('/api/scan/end').catch(() => {}); }
  st.source?.stop();
  st.source = null; st.locked = null; st.lagMs = null; st.lagSettle = null; st.single = null; st.roiDraw = false;
}
