// Minimal mDNS browse for WLED controllers (they advertise _wled._tcp.local).
// No dependencies: builds one DNS question, listens for answers for a short time.
import dgram from 'node:dgram';
import os from 'node:os';

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;

function encodeName(name) {
  const parts = name.split('.').filter(Boolean);
  const bufs = parts.map((p) => {
    const b = Buffer.from(p, 'utf8');
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

export function buildQuery(name, qtype = 12 /* PTR */) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // QDCOUNT
  const q = Buffer.alloc(4);
  q.writeUInt16BE(qtype, 0);
  q.writeUInt16BE(0x8001, 2); // class IN + unicast-response bit
  return Buffer.concat([header, encodeName(name), q]);
}

function readName(buf, off, depth = 0) {
  const labels = [];
  let jumped = false;
  let end = off;
  let guard = 0;
  while (off < buf.length && guard++ < 64) {
    const len = buf[off];
    if (len === 0) { off += 1; if (!jumped) end = off; break; }
    if ((len & 0xc0) === 0xc0) {
      if (off + 1 >= buf.length || depth > 8) break;
      const ptr = ((len & 0x3f) << 8) | buf[off + 1];
      if (!jumped) end = off + 2;
      jumped = true;
      off = ptr;
      depth++;
      continue;
    }
    labels.push(buf.toString('utf8', off + 1, off + 1 + len));
    off += 1 + len;
    if (!jumped) end = off;
  }
  return { name: labels.join('.'), end };
}

export function parseResponse(buf) {
  const out = { ptr: [], srv: [], a: [] };
  if (buf.length < 12) return out;
  const qd = buf.readUInt16BE(4);
  const total = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let off = 12;
  try {
    for (let i = 0; i < qd; i++) off = readName(buf, off).end + 4;
    for (let i = 0; i < total && off < buf.length; i++) {
      const n = readName(buf, off);
      off = n.end;
      const type = buf.readUInt16BE(off);
      const rdlen = buf.readUInt16BE(off + 8);
      const rd = off + 10;
      if (type === 12) out.ptr.push({ name: n.name, target: readName(buf, rd).name });
      else if (type === 33) out.srv.push({ name: n.name, port: buf.readUInt16BE(rd + 4), target: readName(buf, rd + 6).name });
      else if (type === 1 && rdlen === 4) out.a.push({ name: n.name, ip: [...buf.subarray(rd, rd + 4)].join('.') });
      off = rd + rdlen;
    }
  } catch { /* truncated packet: keep what we have */ }
  return out;
}

export function lanAddresses() {
  const list = [];
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) list.push({ ifname, address: a.address, netmask: a.netmask });
    }
  }
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : ip.startsWith('169.254.') ? 9 : 5);
  return list.sort((a, b) => rank(a.address) - rank(b.address));
}

/** Browse the LAN for WLED controllers. Resolves with [{name, host, ip, port}]. */
export function discoverWled({ timeoutMs = 2500 } = {}) {
  return new Promise((resolve) => {
    const found = new Map();
    const sockets = [];
    const finish = () => {
      for (const s of sockets) { try { s.close(); } catch { /* ignore */ } }
      resolve([...found.values()]);
    };
    const ifaces = lanAddresses();
    if (!ifaces.length) return resolve([]);
    const query = buildQuery('_wled._tcp.local');
    for (const iface of ifaces) {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sockets.push(sock);
      sock.on('error', () => {});
      sock.on('message', (msg, rinfo) => {
        const r = parseResponse(msg);
        const ptr = r.ptr.find((p) => p.name.toLowerCase() === '_wled._tcp.local');
        if (!ptr) return;
        const srv = r.srv.find((s) => s.name === ptr.target) || r.srv[0];
        const a = (srv && r.a.find((x) => x.name === srv.target)) || r.a[0];
        const ip = a?.ip || rinfo.address;
        found.set(ip, {
          name: ptr.target.replace(/\._wled\._tcp\.local$/i, ''),
          host: srv?.target || null,
          ip,
          port: srv?.port || 80,
        });
      });
      sock.bind(0, iface.address, () => {
        try {
          sock.setMulticastTTL(255);
          sock.setMulticastInterface(iface.address);
          sock.send(query, MDNS_PORT, MDNS_ADDR);
          setTimeout(() => { try { sock.send(query, MDNS_PORT, MDNS_ADDR); } catch { /* closed */ } }, 600);
        } catch { /* interface not multicast capable */ }
      });
    }
    setTimeout(finish, timeoutMs);
  });
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('discovery.js')) {
  discoverWled({ timeoutMs: 3500 }).then((list) => {
    console.log(JSON.stringify({ interfaces: lanAddresses(), found: list }, null, 2));
  });
}
