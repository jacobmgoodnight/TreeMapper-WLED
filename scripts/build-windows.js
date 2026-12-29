// Build a per-user Windows setup from a clean dependency install and tracked runtime files.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

if (process.platform !== 'win32' || !process.env.npm_execpath) throw Error('Run npm run build:windows on Windows.');
const root = process.cwd();
const version = JSON.parse(fs.readFileSync('package.json')).version;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Stable version required');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-build-'));
const tools = path.join(root, 'dist/win-tools');
const exe = path.join(root, 'dist/TreeMapper-Windows-x64.exe');
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function check(rel, hash) {
  const src = path.join(tools, rel);
  if (sha(src) !== hash) throw Error('Unexpected checksum for ' + rel);
  return src;
}
try {
  const compiler = check('nsis/makensis.exe', '93a7890720e3e9ff5676aca1415714976fd0d120d5003ca323361dab157ba7f5');
  fs.copyFileSync(check('runtime/package/bin/node.exe', '48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e'), path.join(tmp, 'node.exe'));
  fs.copyFileSync(check('node-LICENSE.txt', '0d3371e921ea91519c5fb046f169eb2fb3ac3a9cee53d06a7e87604425dc491b'), path.join(tmp, 'node-LICENSE.txt'));
  const tracked = execFileSync('git', ['-c', 'safe.directory=' + root.replaceAll('\\', '/'), 'ls-files', '-z', '--', 'public', 'shared', 'server'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  if (!tracked.includes('server/index.js') || !tracked.includes('public/index.html')) throw Error('Missing checkout');
  for (const file of [...tracked, 'package.json', 'package-lock.json', 'windows/launch.js', 'windows/update.js', 'windows/release.pem']) {
    if (!fs.lstatSync(file).isFile() || /\.(?:key|dpapi|p12|mov|mp4)$/i.test(file)) throw Error('Unexpected file: ' + file);
    fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
    fs.copyFileSync(file, path.join(tmp, file));
  }
  execFileSync(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: tmp, stdio: 'inherit', windowsHide: true });
  const png = fs.readFileSync('public/studio/icon-192.png');
  const header = Buffer.from([0,0,1,0,1,0,192,192,0,0,1,0,32,0,0,0,0,0,22,0,0,0]);
  header.writeUInt32LE(png.length, 14);
  fs.writeFileSync('dist/treemapper.ico', Buffer.concat([header,png]));
  fs.copyFileSync('dist/treemapper.ico', path.join(tmp, 'treemapper.ico'));
  execFileSync(compiler, ['/V2', '/DVERSION=' + version, '/DPAYLOAD=' + tmp, 'windows/installer.nsi'], { stdio: 'inherit', windowsHide: true, env: { ...process.env, NSISDIR: path.dirname(compiler) } });
  const hash = sha(exe);
  fs.writeFileSync(exe + '.sha256', hash + '  ' + path.basename(exe) + '\n');
  console.log('TreeMapper', version, fs.statSync(exe).size, 'bytes, SHA256', hash);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
