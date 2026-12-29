// Run the Phase 0 capability tests from the terminal.
//   node server/cli-phase0.js --sim [--matrix 30x64] [--profile 15]
//   node server/cli-phase0.js --host 192.168.1.50 [--passive] [--probe-slots]
import { Wled } from './wled.js';
import { runPhase0, startVisual, VISUAL_TESTS, load } from './capabilities.js';
import { startSimulator } from './simulator/wled-sim.js';
import * as store from './store.js';

const args = process.argv.slice(2);
const arg = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] ?? true : null; };
if (args.includes('--sim') && !process.env.TREEMAPPER_DATA) store.setDataDir(store.ROOT + '/sim-data');
const cfg = store.loadConfig();
let sim = null;
let target;
if (args.includes('--sim')) {
  const mx = arg('--matrix');
  const matrix = typeof mx === 'string' ? { w: +mx.split('x')[0], h: +mx.split('x')[1] } : null;
  sim = await startSimulator({ ledCount: +(arg('--leds') || cfg.pixelCount), profile: arg('--profile') || '16', matrix });
  target = { host: sim.host, ddpPort: sim.ddpPort, udpPort: sim.udpPort, timeoutMs: 4000 };
} else {
  const host = arg('--host') || cfg.wled.host;
  if (!host) { console.error('Give --host <address> or --sim'); process.exit(1); }
  target = { ...cfg.wled, host };
}
const wled = new Wled(() => target);
const ctx = { wled, target, sim, simulated: !!sim, probeSlots: !!sim || args.includes('--probe-slots'), log: (m) => console.log('  ·', m) };
const R = await runPhase0(ctx, { active: !args.includes('--passive') });
if (sim && !args.includes('--passive')) {
  for (const kind of Object.keys(VISUAL_TESTS)) { console.log('  · visual check', kind); await startVisual(ctx, kind); }
}
const out = load() || R;
console.log(JSON.stringify({ strategies: out.strategies, visual: out.visual, errors: out.errors, restored: out.restored, leftover: out.leftoverFiles }, null, 2));
console.log('Report written to', store.docsDir() + '/wled-capabilities.md');
if (sim) await sim.stop();
process.exit(0);
