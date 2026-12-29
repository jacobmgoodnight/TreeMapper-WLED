// Adding WLED versions of the 3D favourites to a playlist the user already has.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planLooks, LOOKS } from '../server/wledlooks.js';

const EFFECTS = ['Solid', 'Blink', 'Breathe', 'Wipe', 'Wipe Random', 'Random Colors', 'Sweep', 'Dynamic', 'Colorloop', 'Rainbow', 'Scan', 'Scan Dual', 'Fade', 'Theater', 'Theater Rainbow', 'Running', 'Saw',
  ...Array.from({ length: 24 }, (_, i) => `x${i}`), 'Lighthouse', ...Array.from({ length: 47 }, (_, i) => `y${i}`), 'Fireworks Starburst'];
const PALETTES = ['Default', '* Random Cycle', '* Color 1', '* Colors 1&2', '* Color Gradient', '* Colors Only', 'Party', 'Cloud', 'Lava', 'Ocean', 'Forest', 'Rainbow'];
const INFO = { leds: { count: 100 } };
const LAYOUTS = [{ id: 'L0', slot: null }, { id: 'L1', slot: 1 }, { id: 'L2', slot: 2 }, { id: 'L3', slot: 3 }];
// WLED pads its file; the user's presets must keep every byte apart from the added key
const TEXT = '{"0":{},"1":{"n":"Warm","mainseg":0,"seg":[{"id":0,"fx":0}]},  "2":{"n":"Rainbow wrap","seg":[{"fx":9}]},"3":{"n":"Xmas","on":true,"playlist":{"ps":[1,2],"dur":[300,300],"transition":[20,20],"repeat":0,"r":1}},"4":{"n":"Mapped already","ledmap":0,"seg":[{"fx":1}]}}';

test('looks are added as new presets, appended to the playlist, and the user\'s presets get "no map"', () => {
  const p = planLooks({ text: TEXT, effects: EFFECTS, palettes: PALETTES, info: INFO, layouts: LAYOUTS, playlistId: 3, seconds: 40 });
  assert.deepEqual(p.problems, []);
  const after = JSON.parse(p.out);
  assert.equal(p.added.length, LOOKS.length);
  assert.deepEqual(p.added.map((a) => a.id), [40, 41, 42, 43, 44, 45, 46]);
  assert.deepEqual(after[3].playlist.ps, [1, 2, 40, 41, 42, 43, 44, 45, 46], 'the user\'s own order is kept, new ones at the end');
  assert.equal(after[3].playlist.dur.at(-1), 400);
  assert.equal(after[3].playlist.transition.at(-1), 20);
  assert.deepEqual(p.noMap.map((x) => x.id).sort(), [1, 2]);
  for (const id of [1, 2]) assert.equal(after[id].ledmap, 0);
  assert.equal(after[3].ledmap, undefined, 'the playlist itself is left alone');
  assert.deepEqual(after[4], { n: 'Mapped already', ledmap: 0, seg: [{ fx: 1 }] });
  assert.equal(after[40].ledmap, 2, 'colour wheel runs through the angle map');
  assert.equal(after[40].seg[0].fx, EFFECTS.indexOf('Rainbow'));
  assert.equal(after[43].seg[0].ix, 16);
  assert.ok(p.out.includes('"1":{"ledmap":0,"n":"Warm","mainseg":0,"seg":[{"id":0,"fx":0}]},  "2":'), 'bytes around the user\'s presets are untouched');
});

test('running it again changes nothing; a subset only adds what is missing', () => {
  const once = planLooks({ text: TEXT, effects: EFFECTS, palettes: PALETTES, info: INFO, layouts: LAYOUTS, playlistId: 3, keys: ['wheel', 'candy'] });
  const after = JSON.parse(once.out);
  assert.deepEqual(after[3].playlist.ps, [1, 2, 40, 41]);
  const again = planLooks({ text: once.out, effects: EFFECTS, palettes: PALETTES, info: INFO, layouts: LAYOUTS, playlistId: 3, keys: ['wheel', 'candy'] });
  assert.equal(again.changes, 0);
  assert.equal(again.out, once.out);
  const more = planLooks({ text: once.out, effects: EFFECTS, palettes: PALETTES, info: INFO, layouts: LAYOUTS, playlistId: 3, keys: ['wheel', 'candy', 'scanner'] });
  assert.deepEqual(more.looks.map((l) => `${l.key}:${l.status}:${l.id}`), ['wheel:reused:40', 'candy:reused:41', 'scanner:new:42']);
  assert.deepEqual(JSON.parse(more.out)[3].playlist.ps, [1, 2, 40, 41, 42]);
});

test('refuses a preset that is not a playlist, and reports maps that were never generated', () => {
  assert.throws(() => planLooks({ text: TEXT, effects: EFFECTS, palettes: PALETTES, info: INFO, layouts: LAYOUTS, playlistId: 1 }), /not a playlist/);
  const p = planLooks({ text: TEXT, effects: EFFECTS, palettes: PALETTES, info: INFO, layouts: [{ id: 'L1', slot: 1 }], playlistId: 3, keys: ['wheel'] });
  assert.match(p.problems.join(' '), /L2 map has not been generated/);
});
