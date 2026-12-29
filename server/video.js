// Decodes a video of the tree playing the video-scan light sequence (shared/videoscan.js) into LED
// positions. Uses ffmpeg (must be installed) to read the frames.
//  pass 1: a small copy of every frame -> how much LED light is in each frame -> where the cycles start
//          (the marker's off/on rhythm);
//  pass 2: full size; the settled frames of each pattern are averaged over every cycle in the video,
//          then each code bit is decoded by comparing its two complementary halves.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { boxBlur } from '../shared/detect.js';
import { pairImages, hpNoise, dotThreshold, swapCounts } from '../shared/camcheck.js';
import { decodeCoded, findBlobs } from '../shared/codescan.js';
import { videoSequence, findCycleStart, slotCore } from '../shared/videoscan.js';
import { median } from '../shared/util.js';

const FPS = 30;

let tools = null;
/** Paths of ffmpeg / ffprobe, or null when not installed. */
export function findTools() {
  if (tools !== null) return tools;
  const ok = (p) => { try { return spawnSync(p, ['-version'], { windowsHide: true }).status === 0; } catch { return false; } };
  const cands = [['ffmpeg', 'ffprobe']];
  // winget installs (Gyan.FFmpeg) are not always on the PATH of a server started elsewhere
  const base = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
  if (base && fs.existsSync(base)) {
    for (const d of fs.readdirSync(base).filter((x) => /ffmpeg/i.test(x))) {
      const root = path.join(base, d);
      for (const sub of fs.readdirSync(root)) {
        const bin = path.join(root, sub, 'bin');
        if (fs.existsSync(path.join(bin, 'ffmpeg.exe'))) cands.push([path.join(bin, 'ffmpeg.exe'), path.join(bin, 'ffprobe.exe')]);
      }
    }
  }
  tools = cands.find(([f]) => ok(f)) ? (([f, p]) => ({ ffmpeg: f, ffprobe: p }))(cands.find(([f]) => ok(f))) : null;
  return tools;
}

function probe(file) {
  const r = spawnSync(findTools().ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate:stream_tags=rotate:stream_side_data=rotation:format=duration', '-of', 'json', file], { windowsHide: true });
  if (r.status !== 0) throw Object.assign(new Error(`This file could not be read as a video (${String(r.stderr).trim().split('\n').pop()})`), { status: 400 });
  const j = JSON.parse(String(r.stdout));
  const s = j.streams?.[0];
  if (!s) throw Object.assign(new Error('No video in this file.'), { status: 400 });
  const rot = Math.abs(Number(s.side_data_list?.find((x) => x.rotation !== undefined)?.rotation ?? s.tags?.rotate ?? 0)) % 180;
  const [w, h] = rot === 90 ? [s.height, s.width] : [s.width, s.height];
  return { w, h, duration: Number(j.format?.duration) || null };
}

const even = (v) => Math.max(2, Math.round(v / 2) * 2);
function outSize(w, h, short) {
  return w <= h ? { w: even(short), h: even((short * h) / w) } : { w: even((short * w) / h), h: even(short) };
}

/** Stream the video's frames (gray, w x h, FPS) to onFrame(index, Uint8Array). */
function readFrames(file, w, h, onFrame) {
  return new Promise((resolve, reject) => {
    const ff = spawn(findTools().ffmpeg, ['-v', 'error', '-i', file, '-vf', `fps=${FPS},scale=${w}:${h}:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { windowsHide: true });
    const size = w * h;
    let buf = Buffer.alloc(0); let k = 0; let err = '';
    ff.stdout.on('data', (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= size) { onFrame(k++, new Uint8Array(buf.buffer, buf.byteOffset, size)); buf = buf.subarray(size); }
    });
    ff.stderr.on('data', (d) => { err += d; });
    ff.on('error', reject);
    ff.on('close', (code) => (code === 0 ? resolve(k) : reject(Object.assign(new Error(`ffmpeg could not decode the video: ${err.trim().split('\n').pop()}`), { status: 400 }))));
  });
}

/** LED light in a frame: brightness above its smooth surroundings, summed (room light ignored). */
function ledEnergy(g, w, h) {
  const l = Float32Array.from(g);
  const m = Float32Array.from(g);
  boxBlur(m, w, h, 4, 1);
  let s = 0;
  for (let i = 0; i < l.length; i++) { const v = l[i] - m[i]; if (v > 0) s += v; }
  return s / l.length;
}

// Sample one settled frame per pattern *before* averaging cycles. Compare lit spots against
// an all-on view. This also catches moving away and returning to the same spot between markers.
function spotSample(g, w, h, n) {
  // Smooth flat, clipped cores first. A narrow high-pass alone finds the rim of a halo,
  // and a change of exposure can move that rim several pixels on a stationary camera.
  const r = Math.max(1, Math.round(Math.min(w, h) / 120));
  const core = Float32Array.from(g);
  const background = Float32Array.from(g);
  boxBlur(core, w, h, r, 2);
  boxBlur(background, w, h, 4 * r, 1);
  for (let i = 0; i < core.length; i++) core[i] -= background[i];
  return findBlobs(core, w, h, { minPeak: 12, separation: 2 * r }).slice(0, Math.min(n, 600));
}

export function videoStability(samples, w, h) {
  const refs = samples.filter((s) => s.marker && s.points.length >= 6);
  if (!refs.length) return { checked: 0, shifted: 0, unstable: false };
  const reference = refs[Math.floor(refs.length / 2)].points;
  const tolerance = Math.max(2.5, Math.min(w, h) * 0.007);
  // A matching centre can only be in this cell or one of its eight neighbours.
  // Keep exact distances, even at a cell boundary or next to an image edge.
  const cells = new Map();
  const stride = Math.ceil(w / tolerance) + 3;
  const cell = (p) => Math.floor(p.y / tolerance) * stride + Math.floor(p.x / tolerance);
  for (const q of reference) {
    const key = cell(q);
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(q);
  }
  const tol2 = tolerance * tolerance;
  const offsets = [0, -1, 1, -stride, stride, -stride-1, -stride+1, stride-1, stride+1];
  function aligned(p) {
    const key = cell(p);
    for (const offset of offsets) {
      const bucket = cells.get(key + offset);
      if (!bucket) continue;
      for (const q of bucket) {
        if ((p.x - q.x) ** 2 + (p.y - q.y) ** 2 <= tol2) return true;
      }
    }
    return false;
  }
  let checked = 0; let shifted = 0;
  for (const { points } of samples) {
    if (points === reference || points.length < Math.min(10, Math.ceil(reference.length / 3))) continue;
    const target = Math.ceil(0.4 * points.length);
    let near = 0;
    for (const p of points) {
      if (aligned(p) && ++near >= target) break;
    }
    checked++;
    if (near < target) shifted++;
  }
  return { checked, shifted, unstable: checked >= 6 && shifted >= Math.max(3, checked * 0.2) };
}

// A marginal recording must never silently replace a better view on native auto-save.
export function assessVideo(r, n, minConfidence, previous) {
  const count = (points) => points.filter((p) => !p.skipped && p.conf >= minConfidence).length;
  const found = count(r.points);
  const prior = count(previous?.points || []);
  const stability = r.stats?.stability;
  const checked = stability?.checked ?? 0;
  if (stability?.unstable || checked < 6) {
    throw Object.assign(new Error('Could not verify that the phone stayed still. No view was saved. Keep the whole tree in frame and lock the exposure.'), { status: 422 });
  }
  if (found < Math.min(n, Math.max(6, Math.ceil(n * 0.08)))) {
    throw Object.assign(new Error('Only ' + found + ' reliable LEDs. No view was saved. Check the framing, focus and exposure, then record again.'), { status: 422 });
  }
  return { found, prior, checked, weaker: prior > 0 && found < prior * 0.85 };
}

function encodeJpeg(rgb, w, h) {
  const r = spawnSync(findTools().ffmpeg, ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${w}x${h}`, '-i', '-', '-frames:v', '1', '-q:v', '4', '-f', 'mjpeg', '-'], { input: Buffer.from(rgb.buffer, rgb.byteOffset, rgb.length), windowsHide: true, maxBuffer: 64e6 });
  return r.status === 0 ? `data:image/jpeg;base64,${r.stdout.toString('base64')}` : null;
}

/**
 * Decode a video file. n: LED count, slotMs: the sequence's pattern time, short: processing size (short
 * side). Returns { w, h, points, unresolved, stats, preview }.
 */
export async function decodeVideo(file, { n, slotMs = 500, short = 480, log = () => {}, debug = false } = {}) {
  if (!findTools()) throw Object.assign(new Error('ffmpeg is not installed on the computer running TreeMapper (needed to read videos). Install it (winget install Gyan.FFmpeg) and restart the server.'), { status: 500 });
  const seq = videoSequence(n, slotMs);
  const info = probe(file);
  // pass 1: LED light per frame, small frames
  const small = outSize(info.w, info.h, 160);
  const e = [];
  await readFrames(file, small.w, small.h, (k, g) => { e.push(ledEnergy(g, small.w, small.h)); });
  const frames = e.length;
  const sf = (slotMs / 1000) * FPS;
  if (frames < seq.slots.length * sf) {
    throw Object.assign(new Error(`The video is ${(frames / FPS).toFixed(0)} s long; record at least ${Math.ceil((seq.cycleMs * 1.6) / 1000)} s (the light sequence takes ${(seq.cycleMs / 1000).toFixed(0)} s and must be in it completely).`), { status: 400 });
  }
  const cyc = findCycleStart(e, FPS, seq);
  log(`video: ${frames} frames, cycle start ${cyc.start}, marker match ${cyc.score.toFixed(2)}`);
  // pass 2: full size, average the settled frames of every pattern over all cycles
  const size = outSize(info.w, info.h, short);
  const { w, h } = size;
  const L = seq.slots.length;
  const sum = Array.from({ length: L }, () => null);
  const cnt = new Array(L).fill(0);
  const samples = [];
  const noise = [];
  const prevInSlot = new Array(L).fill(null);
  const coreOf = (t) => {
    const rel = t - cyc.start;
    const c = Math.floor(rel / cyc.cycleFrames);
    const f = rel - c * cyc.cycleFrames;
    const k = Math.floor(f / sf);
    if (k < 0 || k >= L) return -1;
    const [a, b] = slotCore(k * sf, sf);
    return f >= a && f <= b ? k : -1;
  };
  await readFrames(file, w, h, (t, g) => {
    const k = coreOf(t);
    if (k < 0) { prevInSlot.fill(null); return; }
    const slot = seq.slots[k];
    const mid = Math.round(k * sf + sf * 0.66);
    if (slot.kind !== 'none' && (t - cyc.start) % cyc.cycleFrames === mid && samples.length < 180) {
      samples.push({ marker: slot.kind === 'all', points: spotSample(g, w, h, n) });
    }
    const l = Float32Array.from(g);
    if (!sum[k]) sum[k] = new Float32Array(w * h);
    const s = sum[k];
    for (let i = 0; i < s.length; i++) s[i] += l[i];
    cnt[k]++;
    if (prevInSlot[k] && seq.slots[k].kind === 'code' && noise.length < 60) noise.push(hpNoise(prevInSlot[k], l, w, h));
    prevInSlot[k] = l;
  });
  const missing = seq.slots.map((s, k) => (cnt[k] ? null : k)).filter((k) => k !== null);
  if (missing.length) throw Object.assign(new Error(`Part of the light sequence is not in the video (${missing.length} of ${L} patterns missing). Record a little longer (at least ${Math.ceil((seq.cycleMs * 1.6) / 1000)} s) with the sequence running.`), { status: 400 });
  const avg = sum.map((s, k) => { const o = new Float32Array(s.length); for (let i = 0; i < s.length; i++) o[i] = s[i] / cnt[k]; return o; });
  const perSlot = median(cnt);
  const nz = noise.length ? median(noise) : 4;
  const minPeak = Math.max(6, Math.round((1.6 * nz) / Math.sqrt(perSlot) + 4));
  // marker check: all-on vs all-off should show many LED spots
  const onK = seq.slots.map((s, k) => (s.marker === 'on' ? k : -1)).filter((k) => k >= 0);
  const offK = seq.slots.map((s, k) => (s.marker === 'off' ? k : -1)).filter((k) => k >= 0);
  const mean = (ks) => { const o = new Float32Array(w * h); for (const k of ks) for (let i = 0; i < o.length; i++) o[i] += avg[k][i] / ks.length; return o; };
  const allOn = mean(onK); const allOff = mean(offK);
  const visible = swapCounts(allOff, allOn, w, h, minPeak).up;
  if (cyc.score < 0.8 || visible < 10) {
    throw Object.assign(new Error(`The light sequence was not found in this video (match ${cyc.score.toFixed(1)}, ${visible} LEDs seen switching). Make sure the sequence is running (the tree blinks all on / all off every ${Math.round(seq.cycleMs / 1000)} s), the whole tree is in the picture, the phone does not move, and the room is dark enough that the LEDs are the brightest thing in view.`), { status: 400 });
  }
  const stability = videoStability(samples, w, h);
  if (stability.unstable) {
    throw Object.assign(new Error('The LED positions shifted or were unclear in ' + stability.shifted + ' of ' +
      stability.checked + ' checks. No view was saved. Rest the phone on a solid support, lock focus and exposure, and record this view again.'), { status: 422 });
  }
  // decode: for each bit, the picture of its phase-1 half against its phase-0 half
  const byBit = [];
  seq.slots.forEach((s, k) => { if (s.kind === 'code') (byBit[s.bit] ||= [])[s.phase] = avg[k]; });
  const pairs = byBit.map(([p0, p1]) => pairImages(p1, p0, w, h));
  const res = decodeCoded(pairs, w, h, n, { minPeak, mergeRadius: Math.max(4, Math.round(Math.min(w, h) / 60)) });
  const stats = {
    frames, seconds: +(frames / FPS).toFixed(1), cycles: +(perSlot / Math.max(1, slotCore(0, sf)[1] - slotCore(0, sf)[0] + 1)).toFixed(1),
    stability, markerScore: +cyc.score.toFixed(2), visible, decoded: res.points.length, blobs: res.blobs, rejected: res.rejected, impure: res.impure,
    noise: +nz.toFixed(1), minPeak, video: [info.w, info.h],
  };
  log(`video: decoded ${res.points.length} LEDs (${visible} visible), noise ${nz.toFixed(1)}, threshold ${minPeak}`);
  // preview: the tree with everything on, decoded LEDs marked
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { const v = Math.max(0, Math.min(255, allOn[i])); rgb[i * 3] = v; rgb[i * 3 + 1] = v; rgb[i * 3 + 2] = v; }
  for (const p of res.points) {
    const col = p.conf >= 0.35 ? [40, 230, 110] : [255, 170, 30];
    for (let a = 0; a < 16; a++) {
      const x = Math.round(p.x + 4 * Math.cos((a / 16) * 2 * Math.PI)); const y = Math.round(p.y + 4 * Math.sin((a / 16) * 2 * Math.PI));
      if (x >= 0 && y >= 0 && x < w && y < h) rgb.set(col, (y * w + x) * 3);
    }
  }
  return { w, h, points: res.points, unresolved: res.unresolved, stats, preview: encodeJpeg(rgb, w, h), markerOk: cyc.score > 0.8 && visible >= 10, ...(debug ? { debug: { pairs, avg, cyc } } : {}) };
}
