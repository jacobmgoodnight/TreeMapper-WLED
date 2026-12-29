import test from 'node:test';
import assert from 'node:assert/strict';
import { videoStability } from '../server/video.js';
import { mulberry32 } from '../shared/util.js';
import * as store from '../server/store.js';
import path from 'node:path';

test('generated reports stay under the selected data directory', () => {
  assert.equal(store.docsDir(), store.dataPath('docs'));
  store.setDataDir(path.resolve('sim-data'));
  assert.equal(store.docsDir(), path.resolve('sim-data/docs'));
  store.setDocsDir(null);
  assert.equal(store.docsDir(), null);
});

test('spatial index agrees with exhaustive distance checks, including threshold cases', () => {
  const random = mulberry32(84);
  for (const w of [240, 360, 480, 1080]) {
    const h = w * 1.5;
    const tolerance = Math.max(2.5, w * .007);
    const ref = Array.from({ length: 120 }, () => ({ x: random() * w, y: random() * h }));
    ref[0] = { x: 0, y: 0 };
    const samples = [{ marker: true, points: ref }];
    let shifted = 0;
    for (let k = 0; k < 55; k++) {
      const points = ref.slice(0, 40).map((p, i) => {
        if (i === 0) return { x: tolerance, y: 0 };
        const d = i < 13 + k % 6 ? tolerance * .8 : tolerance * 1.1;
        return { x: p.x + d * .8, y: p.y + d * .6 };
      });
      const hits = points.filter(p => ref.some(q => (p.x-q.x)**2 + (p.y-q.y)**2 <= tolerance**2));
      if (hits.length < points.length * .4) shifted++;
      samples.push({ points });
    }
    assert.deepEqual(videoStability(samples, w, h), { checked: 55, shifted, unstable: shifted >= 11 });
  }
});
