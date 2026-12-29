// One-LED-at-a-time scan (the WLED-Mapper method) against a simulated phone camera that hands its pictures
// over late, with jitter, repeated frames and a wobbling exposure, like an iPhone in a web page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderSimFrame } from '../shared/simcam.js';
import { findLed, brightnessMap, diagnoseLed, SingleLedScanner, sampleIndices } from '../shared/single.js';
import { mulberry32 } from '../shared/util.js';

const W = 300; const H = 400;

test('one-LED diagnostic shows the changed spot and clipping, and respects the detection area', () => {
  const w = 48; const h = 36;
  const dark = new Uint8ClampedArray(w * h * 4).fill(20);
  const lit = new Uint8ClampedArray(dark);
  for (let y = 16; y < 21; y++) {
    for (let x = 30; x < 35; x++) lit.fill(255, (y * w + x) * 4, (y * w + x) * 4 + 3);
  }
  const result = diagnoseLed(dark, lit, w, h, {});
  assert.equal(result.found, true);
  assert.equal(result.x, 32.5);
  assert.equal(result.y, 18.5);
  assert.equal(result.delta[18 * w + 32], 235);
  assert.equal(result.clipped, 1);
  assert.ok(result.snr > 10);
  assert.equal(diagnoseLed(dark, lit, w, h, { roi: { x: 0, y: 0, w: 0.5, h: 1 } }).found, false);
});

/** A string spiralling up a cone; LEDs on the far side glow through (vis 0.3) or are hidden (vis 0). */
function fakeTree(n, seed = 3) {
  const rnd = mulberry32(seed);
  return Array.from({ length: n }, (_, i) => {
    const v = 0.9 - 0.8 * (i / n) + (rnd() - 0.5) * 0.02;
    const a = i * 0.5;
    const rad = 0.32 * (v - 0.05) + 0.04;
    const front = Math.cos(a);
    return { u: 0.5 + rad * Math.sin(a), v, vis: front > 0.15 ? 1 : front > -0.35 ? 0.3 : 0 };
  });
}

/**
 * A camera that runs `lag` ms (+- jitter) behind the lights, delivers `fps` frames a second, hands some frames
 * over twice and wobbles its exposure. Virtual time: sleeps and frames advance a clock, nothing waits.
 */
function fakePhone(tree, { lag = 250, jitter = 40, dup = 0.15, fps = 30, wobble = 0.06, seed = 1 } = {}) {
  let now = 0; let k = 0; let lastFrame = null;
  const rnd = mulberry32(seed);
  const hist = [{ t: -1e9, lit: -1 }];
  const litAt = (t) => { let lit = -1; for (const e of hist) if (e.t <= t) lit = e.lit; return lit; };
  const period = 1000 / fps;
  return {
    w: W, h: H, hist,
    async light(i) { now += 12; hist.push({ t: now, lit: i }); now += 12; }, // the request there and back
    async frame() {
      now = (Math.floor(now / period) + 1) * period + 4; // the next frame, plus a little processing
      if (lastFrame && rnd() < dup) return lastFrame;
      const lit = litAt(now - lag - (rnd() - 0.5) * 2 * jitter);
      const t = lit >= 0 ? tree[lit] : null;
      const leds = t && t.vis > 0 ? [{ u: t.u, v: t.v, r: 255, g: 255, b: 255, vis: t.vis }] : [];
      lastFrame = renderSimFrame(leds, W, H, { seed: ++k, ambient: 10 * (1 + (rnd() - 0.5) * wobble), noise: 5 });
      return lastFrame;
    },
    async sleep(ms) { now += ms; },
    now: () => now,
  };
}

async function scanAll(tree, phone, opts = {}) {
  const sc = new SingleLedScanner(phone, opts);
  const out = [];
  for (let i = 0; i < tree.length; i++) out.push(await sc.measure(i));
  return { sc, out, seconds: phone.now() / 1000 };
}

/** Found LEDs placed at their own position, at another LED's position (shifted), or elsewhere. */
function grade(tree, out, tolPx = 2.5) {
  let right = 0; let shifted = 0; let wrong = 0;
  for (const r of out) {
    if (!r.found) continue;
    const t = tree[r.i];
    if (Math.hypot(r.x - t.u * W, r.y - t.v * H) <= tolPx) { right++; continue; }
    if (tree.some((o, j) => j !== r.i && o.vis > 0 && Math.hypot(r.x - o.u * W, r.y - o.v * H) <= tolPx)) shifted++; else wrong++;
  }
  return { right, shifted, wrong };
}

test('findLed: exact spot, nothing in pure noise, exposure shift, bloom, detection area', () => {
  const dark = renderSimFrame([], W, H, { seed: 1, noise: 5 });
  const darkB = brightnessMap(dark, W, H);
  const led = { u: 0.3127, v: 0.6211, r: 255, g: 255, b: 255, vis: 1 };
  const r = findLed(darkB, renderSimFrame([led], W, H, { seed: 2, noise: 5 }), W, H);
  assert.ok(r.found && r.conf > 0.8, JSON.stringify(r));
  assert.ok(Math.hypot(r.x - led.u * W, r.y - led.v * H) < 0.7, `off by ${Math.hypot(r.x - led.u * W, r.y - led.v * H)}`);

  for (let s = 0; s < 5; s++) assert.equal(findLed(darkB, renderSimFrame([], W, H, { seed: 10 + s, noise: 5 }), W, H).found, false, 'noise is not an LED');

  // the phone brightened the whole picture since the dark frame
  const brighter = findLed(darkB, renderSimFrame([led], W, H, { seed: 3, noise: 5, ambient: 22 }), W, H);
  assert.ok(brighter.found && Math.hypot(brighter.x - led.u * W, brighter.y - led.v * H) < 0.8);
  assert.equal(findLed(darkB, renderSimFrame([], W, H, { seed: 4, noise: 5, ambient: 22 }), W, H).found, false, 'a brighter picture alone is not an LED');

  // a big blooming LED (high gain in a dark room) is still found, in its middle
  const bloom = findLed(darkB, renderSimFrame([{ ...led, vis: 1, spread: 4 }], W, H, { seed: 5, noise: 5 }), W, H);
  assert.ok(bloom.found && bloom.conf > 0.6 && Math.hypot(bloom.x - led.u * W, bloom.y - led.v * H) < 1.5, JSON.stringify(bloom));

  // glowing through the branches
  const faint = findLed(darkB, renderSimFrame([{ ...led, vis: 0.3 }], W, H, { seed: 6, noise: 5 }), W, H);
  assert.ok(faint.found && faint.conf < r.conf);

  // a brighter reflection outside the detection area is ignored
  const glare = { u: 0.9, v: 0.1, r: 255, g: 255, b: 255, vis: 1, spread: 2 };
  const roi = { x: 0.1, y: 0.3, w: 0.6, h: 0.65 };
  const inRoi = findLed(darkB, renderSimFrame([{ ...led, vis: 0.6 }, glare], W, H, { seed: 7, noise: 5 }), W, H, { roi });
  assert.ok(inRoi.found && Math.hypot(inRoi.x - led.u * W, inRoi.y - led.v * H) < 1, JSON.stringify(inRoi));
});

test('sampleIndices spreads test LEDs along the string', () => {
  assert.deepEqual(sampleIndices(100, 4), [12, 37, 62, 87]);
  assert.equal(sampleIndices(5, 10).length, 5);
});

test('the simulated phone really runs behind: a fixed short settle time puts LEDs at their neighbour', async () => {
  const tree = fakeTree(60);
  const phone = fakePhone(tree, { lag: 250 });
  const darkB = brightnessMap((await phone.light(-1), await phone.sleep(600), await phone.frame()), W, H);
  const out = [];
  for (let i = 0; i < tree.length; i++) {
    await phone.light(i); await phone.sleep(120);
    const r = findLed(darkB, await phone.frame(), W, H);
    out.push({ i, ...r });
  }
  const g = grade(tree, out);
  assert.ok(g.shifted > g.right, `fixed 120 ms: ${JSON.stringify(g)}`);
});

for (const [lag, jitter] of [[60, 15], [250, 40], [450, 90]]) {
  test(`one at a time with a camera ${lag} ms behind: every LED at its own spot, delay learned`, async () => {
    const tree = fakeTree(90, lag);
    const { sc, out, seconds } = await scanAll(tree, fakePhone(tree, { lag, jitter, seed: lag }));
    const g = grade(tree, out);
    const visible = tree.filter((t) => t.vis === 1).length;
    assert.equal(g.shifted, 0, `LEDs placed at a neighbour: ${JSON.stringify(g)}`);
    assert.equal(g.wrong, 0, `LEDs placed elsewhere: ${JSON.stringify(g)}`);
    assert.ok(g.right >= visible * 0.97, `found ${g.right} of ${visible} clearly visible: ${JSON.stringify(sc.stats)}`);
    assert.ok(Math.abs(sc.delayMs - lag) < 90, `learned delay ${sc.delayMs} vs ${lag}`);
    const perLed = (seconds * 1000) / tree.length;
    assert.ok(perLed < lag + 420, `${Math.round(perLed)} ms per LED`);
  });
}

test('detection area and a dark picture renewed every few LEDs', async () => {
  const tree = fakeTree(40, 9);
  const phone = fakePhone(tree, { lag: 200, seed: 9 });
  const { sc, out } = await scanAll(tree, phone, { darkEvery: 10, roi: { x: 0, y: 0, w: 1, h: 0.5 } });
  assert.equal(sc.stats.darks, 4);
  for (const r of out.filter((p) => p.found)) assert.ok(r.y <= H * 0.5 + 1, 'nothing found outside the area');
  assert.ok(out.some((p) => p.found));
});
