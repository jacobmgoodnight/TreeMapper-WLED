// TreeMapper entry point.  node server/index.js [--sim] [--http] [--port 8443]
import http from 'node:http';
import https from 'node:https';
import qrcode from 'qrcode-terminal';
import * as store from './store.js';
import { createApp, createContext } from './app.js';
import { ensureCert } from './cert.js';
import { lanAddresses } from './discovery.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const useHttp = flag('--http') || process.env.TREEMAPPER_HTTP === '1';
const port = Number(opt('--port', process.env.PORT || (useHttp ? 8080 : 8443)));
// --data <dir>: keep scans, settings and reports somewhere else (e.g. a simulator playground next to
// the real tree's data). Simulator sessions default to their own storage.
const dataDir = opt('--data', flag('--sim') && !process.env.TREEMAPPER_DATA ? store.ROOT + '/sim-data' : null);
if (dataDir) {
  const path = await import('node:path');
  const abs = path.resolve(dataDir);
  store.setDataDir(abs);
  store.setDocsDir(path.join(abs, 'docs'));
}

const ctx = await createContext({ forceSim: flag('--sim') });
const app = createApp(ctx);

let server;
export { server, ctx };
if (useHttp) {
  server = http.createServer(app);
} else {
  const cert = ensureCert();
  app.get('/treemapper-cert.crt', (req, res) => res.type('application/x-x509-ca-cert').send(cert.cert));
  server = https.createServer({ key: cert.key, cert: cert.cert }, app);
  if (cert.created) console.log('Created a new self-signed certificate in data/cert (valid 800 days).');
}

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use. Start with --port <other>.` : `Server error: ${e.message}`);
  process.exit(1);
});

server.listen(port, '0.0.0.0', () => {
  const scheme = useHttp ? 'http' : 'https';
  const ips = lanAddresses().map((a) => a.address);
  const main = ips[0] || 'localhost';
  const url = `${scheme}://${main}:${port}`;
  console.log('\n  TreeMapper is running\n');
  console.log(`  On this computer : ${scheme}://localhost:${port}`);
  for (const ip of ips) console.log(`  On your phone    : ${scheme}://${ip}:${port}`);
  console.log(`  Remote control   : ${url}/remote.html`);
  const cfg = store.loadConfig();
  console.log(`  WLED             : ${ctx.sim ? 'SIMULATOR (no hardware)' : cfg.wled.host || 'not set yet - enter it on the Setup tab'}`);
  if (useHttp) console.log('\n  Plain HTTP: the camera only works on this computer (localhost), not on the phone.');
  else console.log('\n  The certificate is self-signed: the phone shows a warning once - see docs/GUIDE.md, "Trusting the certificate".');
  console.log('\n  Scan to open on your phone:\n');
  qrcode.generate(url, { small: true }, (code) => console.log(code.split('\n').map((l) => '  ' + l).join('\n')));
  console.log('  Ctrl+C stops the server and hands the tree back to WLED.\n');
});

let closing = false;
async function shutdown(reason) {
  if (closing) return;
  closing = true;
  console.log(`\n${reason}: stopping the stream and handing the tree back to WLED...`);
  const guard = setTimeout(() => process.exit(0), 5000);
  guard.unref?.();
  await ctx.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref?.();
}
process.on('SIGINT', () => shutdown('Ctrl+C'));
process.on('SIGTERM', () => shutdown('Terminated'));
process.on('SIGHUP', () => shutdown('Terminal closed'));
process.on('uncaughtException', (e) => { console.error('Unexpected error:', e); shutdown('Error'); });
process.on('unhandledRejection', (e) => { console.error('Unhandled rejection:', e?.message || e); });
