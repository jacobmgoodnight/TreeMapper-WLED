// Builds a synthetic phone video of the simulated tree playing the video-scan light sequence, with the
// faults seen on a real iPhone: exposure that drifts and jumps, room light from the LEDs, low-light
// smoothing that smears every change over several frames, noise, and recording starting mid-cycle.
import { spawn } from 'node:child_process';
import { renderSimFrame } from '../../shared/simcam.js';
import { projectTree } from '../../server/simulator/tree.js';
import { litIndices } from '../../shared/codescan.js';
import { videoSequence } from '../../shared/videoscan.js';
import { mulberry32 } from '../../shared/util.js';

export function writeSynthVideo(file, { ffmpeg, tree, n, angle = 0, W = 360, H = 640, seconds = 32, slotMs = 500, startOffsetMs = 3700, smear = 0.5, seed = 3, fps = 30 } = {}) {
  const seq = videoSequence(n, slotMs);
  const rnd = mulberry32(seed);
  const levels = { code: 179, all: 89 };
  const ledsFor = (slot) => {
    const col = new Uint8Array(n * 3);
    if (slot.kind !== 'none') for (const i of litIndices(slot, n)) col.fill(levels[slot.kind], i * 3, i * 3 + 3);
    return projectTree(tree, col, angle);
  };
  const cache = new Map();
  return new Promise((resolve, reject) => {
    const ff = spawn(ffmpeg, ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-r', String(fps), '-i', '-', '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', file], { windowsHide: true });
    let err = '';
    ff.stderr.on('data', (d) => { err += d; });
    ff.on('close', (c) => (c === 0 ? resolve(seq) : reject(new Error(err))));
    let prev = null; let gain = 1.4;
    const total = Math.round(seconds * fps);
    const write = async () => {
      for (let f = 0; f < total; f++) {
        const tMs = startOffsetMs + (f * 1000) / fps;
        const k = Math.floor(tMs / slotMs) % seq.slots.length;
        const slot = seq.slots[k];
        if (!cache.has(k)) cache.set(k, ledsFor(slot));
        const leds = cache.get(k);
        // exposure: re-evaluated in jumps every ~0.4 s, wobbling
        if (f % 12 === 0) gain = Math.min(2.2, Math.max(0.7, gain * (1 + (rnd() - 0.5) * 0.3)));
        const light = leds.reduce((s, l) => s + ((l.r + l.g + l.b) / 765) * l.vis, 0);
        const scaled = leds.map((l) => ({ ...l, r: Math.min(255, l.r * gain), g: Math.min(255, l.g * gain), b: Math.min(255, l.b * gain) }));
        const img = renderSimFrame(scaled, W, H, { seed: (rnd() * 1e9) | 0, ambient: (8 + light * 0.3) * gain, noise: 5 });
        // low-light smoothing: each frame blends with the previous output
        const out = new Uint8Array(W * H * 3);
        for (let i = 0, p = 0; i < W * H; i++, p += 4) {
          for (let c = 0; c < 3; c++) {
            const v = prev ? prev[i * 3 + c] * smear + img[p + c] * (1 - smear) : img[p + c];
            out[i * 3 + c] = v;
          }
        }
        prev = out;
        if (!ff.stdin.write(Buffer.from(out.buffer))) await new Promise((r) => ff.stdin.once('drain', r));
      }
      ff.stdin.end();
    };
    write().catch(reject);
  });
}
