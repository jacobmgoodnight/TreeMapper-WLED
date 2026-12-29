import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { choices, encodeRecipe, decodeRecipe, fromRecipe, connectorOrigin } from '../shared/studio.js';
import { build, files } from '../scripts/build-studio.js';

test('only built-in, bounded Studio settings survive the handoff', () => {
  const code = '1.aurora.125.80.35';
  assert.equal(encodeRecipe(decodeRecipe(code)), code);
  const design = fromRecipe(code);
  assert.equal(design.layers.at(-1).opacity, .35);
  design.layers[0].effect = 'changed';
  assert.notEqual(fromRecipe(code).layers[0].effect, 'changed');
  for (const bad of ['2.aurora.100.100.10','1.aurora.20.100.10','1.aurora.100.100.101','1.aurora.100.201.0','1.unknown.100.100.0',code+'?host=x',code+'#x']) {
    assert.throws(() => fromRecipe(bad));
  }
});
test('connector only navigates to local HTTPS origins', () => {
  assert.equal(connectorOrigin('192.168.1.101'), 'https://192.168.1.101:8443');
  assert.equal(connectorOrigin('https://pi.local:9443/'), 'https://pi.local:9443');
  assert.equal(connectorOrigin('localhost'), 'https://localhost:8443');
  for (const host of ['http://localhost','example.org','localhost.example.com','192.168.1.1@evil.org','https://10.0.0.1/path','10.0.0.1?host=x','172.32.0.2','javascript:alert(1)','8.8.8.8','localhost#x']) assert.throws(() => connectorOrigin(host));
});
test('standalone build renders every scene and refuses extra deployment files', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'studio-check-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  fs.writeFileSync(path.join(dir,'package.json'), '{"type":"module"}');
  const out = path.join(dir,'web');
  assert.equal(build(out), build(out));
  const load = file => import(pathToFileURL(path.join(out, file)));
  const { model } = await load('tree.js');
  const { Compositor } = await load('shared/compositor.js');
  const { prepareGeometry } = await load('shared/effects.js');
  const { FALLBACK_PALETTES, XMAS_PALETTES } = await load('shared/palette.js');
  const tree = model();
  const comp = new Compositor(prepareGeometry(tree, 1), [...FALLBACK_PALETTES,...XMAS_PALETTES]);
  const rgb = new Float32Array(tree.length*3);
  for (const { id } of choices) {
    comp.setScene(fromRecipe('1.' + id + '.125.115.40'));
    comp.render(.04, rgb);
    assert.ok(rgb.every(Number.isFinite), id);
  }
  assert.ok(!files.some(file => /data\/|cert|server\/|config|recording/.test(file)));
  fs.writeFileSync(path.join(out,'private.json'), '{}');
  assert.throws(() => build(out), /Unexpected file/);
});
