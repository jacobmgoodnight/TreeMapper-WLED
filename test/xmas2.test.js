// Christmas set 2: icicles, frost, snow globe, baubles, Advent candles, tinsel, Yule log, stained glass, mirror ball.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Compositor, defaultLayer, moreScenes, wandScene } from '../shared/compositor.js';
import { prepareGeometry, adventLit } from '../shared/effects.js';
import { FALLBACK_PALETTES, XMAS_PALETTES } from '../shared/palette.js';
import { assumedSpiral } from '../shared/recon.js';

const G = prepareGeometry(assumedSpiral(300, 1.8).pixels, 1.8);
const PALS = [...FALLBACK_PALETTES, ...XMAS_PALETTES];
const IDS = ['icicles', 'frost', 'snow-globe', 'baubles', 'advent', 'tinsel', 'trimmed-tree', 'yule-log', 'stained-glass', 'mirror-ball'];

function run(scene, seconds, each) {
  const comp = new Compositor(G, PALS, { viewerAngle: 0, input: {} });
  comp.setScene(scene);
  const out = new Float32Array(G.n * 3);
  for (let t = 0; t < seconds; t += 1 / 30) { comp.render(1 / 30, out); each?.(out, t, comp); }
  return { comp, out };
}

test('every new Christmas scene exists, stays in range and lights part of the tree', () => {
  const scenes = moreScenes();
  for (const id of IDS) {
    const sc = scenes.find((s) => s.id === id);
    assert.ok(sc, id);
    let maxLit = 0; let bad = 0;
    run(sc, 8, (out) => {
      let lit = 0;
      for (let i = 0; i < out.length; i++) if (!(out[i] >= 0 && out[i] <= 1)) bad++;
      for (let i = 0; i < G.n; i++) if (Math.max(out[i * 3], out[i * 3 + 1], out[i * 3 + 2]) > 0.25) lit++;
      maxLit = Math.max(maxLit, lit);
    });
    assert.equal(bad, 0, `${id}: values outside 0..1`);
    assert.ok(maxLit > 5 && maxLit < G.n, `${id}: ${maxLit} bulbs lit`);
  }
});

test('frost starts at the bottom and climbs', () => {
  const sc = { id: 'f', layers: [{ ...defaultLayer('frost'), id: 'f', params: { cycle: 30, ragged: 0.05, glint: 0 } }] };
  const meanFrozenHeight = [];
  run(sc, 16, (out, t) => {
    if (Math.abs(t - 4) < 0.02 || Math.abs(t - 14) < 0.02) {
      let top = 0; for (let i = 0; i < G.n; i++) if (out[i * 3 + 2] > 0.3) top = Math.max(top, G.h[i]);
      meanFrozenHeight.push(top);
    }
  });
  assert.ok(meanFrozenHeight[0] < 0.4 && meanFrozenHeight[1] > meanFrozenHeight[0] + 0.3, JSON.stringify(meanFrozenHeight));
});

test('the snow globe settles into a pile, and a shake (wand burst) throws the snow up again', () => {
  const input = {};
  const comp = new Compositor(G, PALS, { input });
  comp.setScene({ id: 'g', layers: [{ ...defaultLayer('snowglobe'), id: 'g', params: { every: 120, fall: 0.3 } }] });
  const out = new Float32Array(G.n * 3);
  for (let k = 0; k < 30 * 20; k++) comp.render(1 / 30, out);
  const st = comp.layers[0].st;
  assert.equal(st.fl.filter((s) => !s.down).length, 0, 'all settled after 20 s');
  input.wand = { x: 0, y: 0.5, on: true, burst: 777 };
  for (let k = 0; k < 15; k++) comp.render(1 / 30, out);
  assert.ok(st.fl.filter((s) => !s.down && s.y > 0.2).length > st.N / 2, 'shaken up');
  const ws = wandScene(true);
  assert.deepEqual(ws.layers.map((l) => l.effect), ['snowglobe', 'wand']);
  assert.equal(wandScene(false).layers.length, 1);
});

test('Advent candles light one more each Sunday of Advent', () => {
  assert.equal(adventLit(new Date(2026, 10, 28)), 4, 'before Advent: all lit');
  assert.equal(adventLit(new Date(2026, 10, 29)), 1, 'first Sunday of Advent 2026 is 29 November');
  assert.equal(adventLit(new Date(2026, 11, 10)), 2);
  assert.equal(adventLit(new Date(2026, 11, 13)), 3);
  assert.equal(adventLit(new Date(2026, 11, 24)), 4);
  assert.equal(adventLit(new Date(2027, 10, 28)), 1, '2027: Christmas on a Saturday, Advent starts 28 November');
  assert.equal(adventLit(new Date(2022, 10, 27)), 1, '2022: Christmas on a Sunday, Advent starts 27 November');
  assert.equal(adventLit(new Date(2022, 11, 18)), 4);
});
