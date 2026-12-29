// Self-signed certificate so the phone gets a secure context (camera access needs HTTPS).
import fs from 'node:fs';
import os from 'node:os';
import selfsigned from 'selfsigned';
import * as store from './store.js';
import { lanAddresses } from './discovery.js';

export function ensureCert() {
  const ips = ['127.0.0.1', ...lanAddresses().map((a) => a.address)];
  const meta = store.readJson('cert/meta.json', null);
  const keyPath = store.dataPath('cert', 'key.pem');
  const certPath = store.dataPath('cert', 'cert.pem');
  const fresh = meta && ips.every((ip) => meta.ips.includes(ip)) && Date.now() < meta.expires - 7 * 864e5 && fs.existsSync(keyPath) && fs.existsSync(certPath);
  if (fresh) return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath), created: false, ips: meta.ips };
  const host = os.hostname();
  const days = 800; // iOS rejects server certificates valid for more than 825 days
  const altNames = [{ type: 2, value: 'localhost' }, { type: 2, value: host }, { type: 2, value: `${host}.local` }, ...ips.map((ip) => ({ type: 7, ip }))];
  const pems = selfsigned.generate([{ name: 'commonName', value: 'TreeMapper (local)' }], {
    keySize: 2048, days, algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: true, critical: true },
      { name: 'keyUsage', keyCertSign: true, digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });
  store.writeText('cert/key.pem', pems.private);
  store.writeText('cert/cert.pem', pems.cert);
  store.writeJson('cert/meta.json', { ips, created: Date.now(), expires: Date.now() + days * 864e5 });
  return { key: pems.private, cert: pems.cert, created: true, ips };
}
