import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newer, selectRelease, stage, verifyPending } from '../windows/update.js';

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
const name = 'TreeMapper-Windows-x64.exe';
const base = 'https://github.com/jacobmgoodnight/TreeMapper-WLED/releases/download/v1.2.0/' + name;
const payload = Buffer.from('inert update test fixture');
const hash = createHash('sha256').update(payload).digest('hex');
const signature = sign('sha256', Buffer.from(name + '\n1.2.0\n' + hash + '\n'), privateKey);
const release = { tag_name: 'v1.2.0', assets: [
  { name, size: payload.length, digest: 'sha256:' + hash, browser_download_url: base },
  { name: name + '.sig', size: signature.length, browser_download_url: base + '.sig' },
] };
function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function server(file = payload, sig = signature) {
  return async url => {
    if (url.endsWith('/latest')) return Response.json(release);
    if (url === base + '.sig') return new Response(sig);
    if (url === base) return new Response(file);
    throw Error('Unexpected request');
  };
}
test('only newer stable versions and assets from the official project qualify', () => {
  assert.ok(newer('1.10.0', '1.9.0'));
  for (const candidate of ['1.1.0','1.0.99','1.2.0-rc1','1.02.0','1.2.3/../','1.2.3.4','2.0']) {
    assert.equal(newer(candidate, '1.1.0'), false);
  }
  for (const change of [{ draft:true }, { prerelease:true }, { tag_name:'v1.1.0' }]) {
    assert.equal(selectRelease({ ...release, ...change }, '1.1.0'), null);
  }
  for (const change of [{ digest: null }, { size: 3e9 }, { browser_download_url:'https://example.org/fake.exe' }]) {
    const bad = structuredClone(release);
    Object.assign(bad.assets[0], change);
    assert.throws(() => selectRelease(bad,'1.1.0'));
  }
});
test('download is staged only after verification and checked again at startup', async t => {
  const dir = workspace(t);
  assert.equal(await stage(dir,'1.1.0',server(),publicKey),'1.2.0');
  assert.equal(verifyPending(dir,'1.1.0',publicKey).version,'1.2.0');
  assert.equal(verifyPending(dir,'1.2.0',publicKey),null);
  assert.throws(() => verifyPending(dir,'1.1.0'), /signature/);
  fs.writeFileSync(path.join(dir, name), Buffer.alloc(payload.length));
  assert.throws(() => verifyPending(dir,'1.1.0',publicKey), /checksum/);
});
test('offline, invalid, partial and oversized downloads leave no runnable update', async t => {
  const dir = workspace(t);
  for (const get of [async () => { throw Error('offline'); }, server(payload,Buffer.alloc(384)),
    server(payload.subarray(0, 6)), server(Buffer.alloc(payload.length)), server(Buffer.alloc(payload.length + 1))]) {
    await assert.rejects(stage(dir, '1.1.0', get, publicKey));
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});
