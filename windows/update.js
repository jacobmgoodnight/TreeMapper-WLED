// Updates are checked by the desktop process. There is no HTTP install endpoint.
import { createHash, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const repository = 'jacobmgoodnight/TreeMapper-WLED';
const name = 'TreeMapper-Windows-x64.exe';
const maxBytes = 180 * 1024 * 1024;
const publicKey = fs.readFileSync(new URL('./release.pem', import.meta.url));

export function newer(candidate, current) {
  const valid = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
  if (!valid.test(candidate) || !valid.test(current)) return false;
  const a = candidate.split('.').map(Number), b = current.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function selectRelease(release, current) {
  const tag = release.tag_name;
  if (release.draft || release.prerelease || typeof tag !== 'string' || !tag.startsWith('v') || !newer(tag.slice(1), current)) return null;
  const url = 'https://github.com/' + repository + '/releases/download/' + tag + '/' + name;
  const asset = release.assets.find(a => a.name === name && a.browser_download_url === url);
  const sig = release.assets.find(a => a.name === name + '.sig' && a.browser_download_url === url + '.sig');
  if (!asset || !sig || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxBytes ||
      sig.size !== 384 || !/^sha256:[0-9a-f]{64}$/.test(asset.digest)) throw Error('Incomplete or invalid release');
  return { version: tag.slice(1), size: asset.size, hash: asset.digest.slice(7), url };
}

function signed(meta, key) {
  const message = Buffer.from(name + '\n' + meta.version + '\n' + meta.hash + '\n');
  return verify('sha256', message, key, Buffer.from(meta.signature, 'base64'));
}

export function verifyPending(dir, current, key = publicKey) {
  const metadata = path.join(dir, 'pending.json');
  if (!fs.existsSync(metadata)) return null;
  const meta = JSON.parse(fs.readFileSync(metadata, 'utf8'));
  if (!newer(meta.version, current)) return null;
  if (!signed(meta, key)) throw Error('Update signature rejected');
  const file = path.join(dir, name);
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size > maxBytes || info.size !== meta.size ||
      createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== meta.hash) throw Error('Update checksum rejected');
  return { file, version: meta.version };
}

async function request(url, signal) {
  const response = await fetch(url, { signal, headers: { 'User-Agent': 'TreeMapper-Windows' } });
  if (!response.ok || !response.url.startsWith('https://')) throw Error('Release server unavailable');
  return response;
}

export async function stage(dir, current, get = request, key = publicKey) {
  const latest = await get('https://api.github.com/repos/' + repository + '/releases/latest', AbortSignal.timeout(10000));
  const meta = selectRelease(await latest.json(), current);
  if (!meta) return null;
  const sig = await get(meta.url + '.sig', AbortSignal.timeout(15000));
  meta.signature = Buffer.from(await sig.arrayBuffer()).toString('base64');
  if (!signed(meta, key)) throw Error('Update signature rejected');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(dir, 'incoming-'));
  try {
    const file = path.join(tmp, name);
    const response = await get(meta.url, AbortSignal.timeout(180000));
    let bytes = 0;
    const limit = new Transform({ transform(chunk, enc, done) {
      bytes += chunk.length;
      if (bytes > meta.size) return done(Error('Oversized update'));
      done(null, chunk);
    } });
    await pipeline(Readable.fromWeb(response.body), limit, fs.createWriteStream(file, { flags: 'wx' }));
    fs.writeFileSync(path.join(tmp, 'pending.json'), JSON.stringify(meta));
    verifyPending(tmp, current, key);
    fs.renameSync(file, path.join(dir, name));
    fs.renameSync(path.join(tmp, 'pending.json'), path.join(dir, 'pending.json'));
    return meta.version;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
