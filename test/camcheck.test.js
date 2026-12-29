// "Can the camera see the LEDs?": each kind of bad picture gets its own plain reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assessCamera } from '../shared/camcheck.js';
import { renderSimFrame } from '../shared/simcam.js';
import { makeTree, projectTree } from '../server/simulator/tree.js';
import { litIndices } from '../shared/codescan.js';

const W = 240; const H = 320; const n = 200;
const tree = makeTree(n, 4);
const spec = { kind: 'code', bit: 0, phase: 1 };
const frame = (level, seed) => {
  const col = new Uint8Array(n * 3);
  if (level) for (const i of litIndices(spec, n)) col.fill(level, i * 3, i * 3 + 3);
  return renderSimFrame(projectTree(tree, col, 0), W, H, { seed });
};
const map = (f, fn) => { const o = new Uint8ClampedArray(f.length); for (let p = 0; p < f.length; p += 4) { const [r, g, b] = fn(f[p], f[p + 1], f[p + 2]); o[p] = r; o[p + 1] = g; o[p + 2] = b; o[p + 3] = 255; } return o; };
const expected = litIndices(spec, n).length;

test('camera check: a good picture passes', () => {
  const r = assessCamera(frame(0, 1), frame(80, 2), W, H, expected);
  assert.equal(r.reason, 'ok', JSON.stringify(r.stats));
  assert.ok(r.stats.spots >= r.need);
});

test('camera check: frozen, black, unseen, auto-exposure, too bright and overexposed pictures are told apart', () => {
  const dark = frame(0, 1); const lit = frame(80, 2);
  assert.equal(assessCamera(dark, dark, W, H, expected).reason, 'frozen');
  const black = map(dark, () => [0, 0, 0]);
  const blackLit = map(lit, (r, g, b) => [r + g + b > 150 ? 4 : 0, 0, 0]); // LEDs barely register
  assert.equal(assessCamera(black, blackLit, W, H, expected).reason, 'black');
  assert.equal(assessCamera(dark, frame(0, 3), W, H, expected).reason, 'unseen', 'LEDs never lit: only noise changes');
  // a uniform brightness change with the LEDs still clear is fine (blob finding is relative)...
  const shifted = map(lit, (r, g, b) => [Math.min(255, r + 25), Math.min(255, g + 25), Math.min(255, b + 25)]);
  assert.equal(assessCamera(dark, shifted, W, H, expected).reason, 'ok');
  // ...but the camera re-adjusting so the whole picture changes and the LEDs are lost is not
  const washed = map(frame(0, 4), (r, g, b) => [Math.min(255, r + 25), Math.min(255, g + 25), Math.min(255, b + 25)]);
  assert.equal(assessCamera(dark, washed, W, H, expected).reason, 'autoexposure');
  // a bright room: the LEDs drown (clipped picture, nothing distinct changes)
  const up = (f) => map(f, (r, g, b) => [Math.min(255, r + 250), Math.min(255, g + 250), Math.min(255, b + 250)]);
  assert.equal(assessCamera(up(dark), up(lit), W, H, expected).reason, 'bright');
  // one huge glow over the middle of the picture
  const glow = map(dark, (r, g, b) => [r, g, b]);
  for (let y = 60; y < 260; y++) for (let x = 40; x < 200; x++) { const p = (y * W + x) * 4; glow[p] = glow[p + 1] = glow[p + 2] = 255; }
  const g = assessCamera(dark, glow, W, H, expected);
  assert.equal(g.reason, 'overexposed', JSON.stringify(g.stats));
});

test('camera check: a picture that runs behind the LEDs is caught ("off" frame shows lit LEDs)', () => {
  // what the iPhone delivered: the "off" picture still shows earlier lit LEDs, the "on" picture shows them off
  const earlier = (() => { const col = new Uint8Array(n * 3); for (let i = 0; i < n; i += 3) col.fill(200, i * 3, i * 3 + 3); return renderSimFrame(projectTree(tree, col, 0), W, H, { seed: 7 }); })();
  const r = assessCamera(earlier, frame(0, 8), W, H, expected);
  assert.equal(r.reason, 'sync', JSON.stringify(r.stats));
  assert.match(r.message, /do not follow the LEDs/);
});

test('picture-change helpers: noise is measured, LED changes are counted, noise alone is not', async () => {
  const { noiseLevel, dotThreshold, changeDots } = await import('../shared/camcheck.js');
  const a = frame(0, 11); const b = frame(0, 12);
  const noise = noiseLevel(a, b, W, H);
  const T = dotThreshold(noise);
  assert.ok(changeDots(a, b, W, H, T) < 3, 'two dark frames: no change');
  assert.ok(changeDots(a, frame(80, 13), W, H, T) >= 15, 'half the LEDs on: many changes');
  // a noisy (bright, high-gain) picture: noise must not be counted as LEDs once the threshold follows it
  const rnd = (() => { let s = 5; return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); })();
  const noisy = (f) => map(f, (r, g, bb) => { const d = (rnd() - 0.5) * 40; return [r + 100 + d, g + 100 + d, bb + 100 + d]; });
  const na = noisy(a); const nb = noisy(b);
  const Tn = dotThreshold(noiseLevel(na, nb, W, H));
  assert.ok(Tn > T, `threshold follows the noise (${T} -> ${Tn})`);
  assert.ok(changeDots(na, noisy(frame(0, 14)), W, H, Tn) < 5, 'noise alone is not counted as LEDs');
  const low = assessCamera(na, nb, W, H, expected, { minPeak: 6 });
  assert.notEqual(low.reason, 'ok', 'with a fixed low threshold noise used to pass as LEDs');
});
