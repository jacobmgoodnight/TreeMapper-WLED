// Windows shortcut entry point. Only the installed build checks for releases.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stage, verifyPending } from './update.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const home = path.join(process.env.LOCALAPPDATA, 'TreeMapper');
const data = process.env.TREEMAPPER_DATA || path.join(home, process.argv.includes('--sim') ? 'sim-data' : 'data');
const cache = path.join(home, 'updates');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version;
const port = Number(process.env.PORT || 8443);
const skip = process.argv.includes('--no-updates') || fs.existsSync(path.join(home, 'disable-updates.txt'));
const open = () => {
  if (!process.argv.includes('--no-open')) {
    const browser = spawn(path.join(process.env.SystemRoot, 'explorer.exe'), ['https://localhost:' + port], {
      windowsHide: true, detached: true, stdio: 'ignore',
    });
    browser.on('error', () => console.log('Open https://localhost:' + port + ' in your browser.'));
    browser.unref();
  }
};

async function alreadyRunning() {
  const busy = await new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1');
    socket.setTimeout(1500);
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('timeout', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
  });
  if (!busy) return false;
  try {
    const ca = fs.readFileSync(path.join(data, 'cert', 'cert.pem'));
    const verified = await new Promise(resolve => {
      const req = https.get({ host: '127.0.0.1', port, ca, path: '/api/status', timeout: 4000 }, r => {
        r.resume(); resolve(r.statusCode === 200);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(false));
    });
    if (verified) { open(); return true; }
  } catch { /* A different installation may already own the port. */ }
  console.error('Port ' + port + ' is already in use. Close the other server before starting TreeMapper.');
  await new Promise(resolve => setTimeout(resolve, 8000));
  return true;
}

function apply() {
  const pending = verifyPending(cache, version);
  if (!pending) return false;
  const next = path.resolve(root, '..', 'v' + pending.version);
  console.log('Installing verified TreeMapper ' + pending.version + '…');
  const setup = spawnSync(pending.file, ['/S'], { timeout: 180000, windowsHide: true });
  if (setup.status !== 0 || !fs.existsSync(path.join(next, 'node.exe')) || !fs.existsSync(path.join(next, 'windows', 'launch.js'))) {
    throw Error('Installation failed. Continuing with ' + version);
  }
  fs.unlinkSync(path.join(cache, 'pending.json'));
  fs.unlinkSync(pending.file);
  const result = spawn(path.join(next, 'node.exe'), ['--use-system-ca', path.join(next, 'windows', 'launch.js'), ...process.argv.slice(2)],
    { stdio: 'inherit', windowsHide: true });
  result.on('error', () => console.error('Reopen the TreeMapper shortcut to start the new version.'));
  result.unref();
  return Boolean(result.pid);
}

async function run() {
  if (await alreadyRunning()) return;
  if (!skip) {
    try { if (apply()) return; }
    catch (e) { console.warn('Update skipped:', e.message); }
  }
  process.argv.push('--data', data, '--desktop');
  const { server, ctx } = await import('../server/index.js');
  ctx.desktop = { updates: skip ? 'disabled' : 'checking' };
  const check = async () => {
    try {
      const next = await stage(cache, version);
      ctx.desktop.updates = next ? 'ready' : 'current';
      if (next) {
        ctx.desktop.next = next;
        console.log('TreeMapper ' + next + ' is ready for the next launch.');
      }
    } catch (e) {
      ctx.desktop.updates = 'offline';
      console.warn('Update check unavailable:', e.message);
    }
  };
  const ready = () => {
    open();
    if (!skip) {
      check();
      setInterval(() => { if (!ctx.desktop.next) check(); }, 86400000).unref();
    }
  };
  if (server.listening) ready();
  else server.once('listening', ready);
}
await run();
