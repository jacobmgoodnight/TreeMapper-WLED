// Developer-only capture aid. No web routes, uploads, map writes, preset edits or firmware changes.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { createContext } from '../../server/app.js';
import * as store from '../../server/store.js';

export function makeFrames(book, level) {
  // Symbols in the video decoder are BGR channel numbers. WLED takes RGB.
  const n = book.length;
  if (n < 40 || n > 600 || book.some((row) => row.length !== 12 || row.some((x) => ![0, 1, 2].includes(x)))) {
    throw new Error('Invalid optical labels');
  }
  // A white reference uses the same combined channel level as each coloured slot.
  const v = Math.floor(level / 3);
  const slots = [[{ color: [v, v, v], leds: book.map((_, i) => i) }]];
  for (let k = 0; k < 12; k++) {
    const groups = [[0, 0, level], [0, level, 0], [level, 0, 0]].map((color) => ({ color, leds: [] }));
    book.forEach((word, i) => groups[word[k]].leds.push(i));
    slots.push(groups);
  }
  return slots;
}

export async function collect(ctx, book, cycles, signal) {
  const cfg = store.loadConfig();
  const info = await ctx.wled.info();
  const n = cfg.pixelCount;
  if (!Number.isInteger(cycles) || cycles <= 0 || cycles > 50) throw new Error('Invalid duration');
  if (info.live || ctx.scan.active || ctx.engine.running || info.leds.matrix || info.leds.count !== n || book.length !== n) {
    throw new Error('Stop other streams and use a matching, single 1D string.');
  }
  const budget = Math.min(cfg.engine.maxCurrentmA, info.leds.maxpwr || Infinity, 4000);
  const level = Math.min(90, Math.floor(cfg.engine.brightnessCap * 255),
    Math.floor(765 * (0.75 * budget - n) / (n * Math.max(60, cfg.engine.mAPerPixel))));
  if (!Number.isFinite(level) || level < 24) throw new Error('Insufficient configured brightness or current budget.');
  const frames = makeFrames(book, level);
  if (signal?.aborted) return;
  if (!ctx.sim && await ctx.wled.readFile('ledmap.json')) throw new Error('An unmapped string is required.');
  try {
    const started = await ctx.scan.begin();
    if (started.method !== 'ddp' || ctx.scan.count !== n || ctx.scan.toLogical) {
      throw new Error('This experiment needs DDP and an unmapped physical string.');
    }
    const start = performance.now();
    for (let k = 0; k < cycles * frames.length; k++) {
      const due = start + k * 100;
      await sleep(Math.max(0, due - performance.now()));
      if (signal?.aborted) break;
      if (performance.now() - due > 50) throw new Error('Timing slipped. Discard this recording.');
      await ctx.scan.show(frames[k % frames.length]);
    }
    if (!signal?.aborted) await sleep(100);
  } finally {
    const restored = await ctx.scan.end();
    if (!restored.ok) throw new Error('Check WLED manually. Restore failed: ' + restored.reason);
  }
}

async function main() {
  const real = process.argv.includes('--real');
  const cfg = store.loadConfig();
  if (real) {
    if (!process.stdin.isTTY || cfg.sim.wled || !cfg.wled.host) throw new Error('Requires a terminal and a configured physical WLED controller.');
    console.warn('Rapid colour changes and white pulses for 65 seconds. Do not run around anyone sensitive to flashing lights.');
    console.warn('Clear the walking path, stop other streams and start recording the whole tree. Ctrl+C stops the sequence.');
    const term = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await term.question('Type the configured controller address to light ' + cfg.pixelCount + ' LEDs on ' + cfg.wled.host + ': ');
      if (answer.trim() !== cfg.wled.host) return;
    } finally { term.close(); }
  }
  const python = process.env.WALK_PYTHON || 'python';
  const book = JSON.parse(execFileSync(python, ['-B', '-c',
    'from walk import labels; import json,sys; print(json.dumps(labels(int(sys.argv[1])).tolist()))', String(cfg.pixelCount)],
  { cwd: fileURLToPath(new URL('.', import.meta.url)), windowsHide: true, encoding: 'utf8' }));
  const stop = new AbortController();
  process.on('SIGINT', () => stop.abort());
  process.on('SIGTERM', () => stop.abort());
  const ctx = await createContext({ forceSim: !real });
  try {
    console.log(real ? 'Starting the test sequence.' : 'Simulator only. Testing two cycles.');
    await collect(ctx, book, real ? 50 : 2, stop.signal);
    console.log('Sequence ended. No measurements or maps were saved.');
  } finally { await ctx.shutdown(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
