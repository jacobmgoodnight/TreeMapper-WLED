// Realtime pixel streaming to WLED: DDP (port 4048) and WLED's UDP realtime protocols (port 21324).
import dgram from 'node:dgram';

export const DDP_PORT = 4048;
export const DDP_HEADER = 10;
export const DDP_MAX_DATA = 1440; // 480 RGB pixels per packet
const DDP_VER1 = 0x40;
const DDP_PUSH = 0x01;
const DDP_TYPE_RGB8 = 0x0b; // RGB, 8 bits per channel
const DDP_ID_DISPLAY = 1;

/**
 * Split one RGB frame into DDP packets. The last packet carries the PUSH flag.
 * seq: 1..15 sequence number of the first packet (0 = "not used"). Returns [Buffer].
 */
export function ddpPackets(rgb, seq = 1, { maxData = DDP_MAX_DATA, offset = 0 } = {}) {
  const packets = [];
  const total = rgb.length;
  let pos = 0;
  let s = seq;
  do {
    const len = Math.min(maxData, total - pos);
    const last = pos + len >= total;
    const buf = Buffer.allocUnsafe(DDP_HEADER + len);
    buf[0] = DDP_VER1 | (last ? DDP_PUSH : 0);
    buf[1] = s & 0x0f;
    buf[2] = DDP_TYPE_RGB8;
    buf[3] = DDP_ID_DISPLAY;
    buf.writeUInt32BE(offset + pos, 4);
    buf.writeUInt16BE(len, 8);
    Buffer.from(rgb.buffer, rgb.byteOffset + pos, len).copy(buf, DDP_HEADER);
    packets.push(buf);
    pos += len;
    s = nextSeq(s);
  } while (pos < total);
  return packets;
}

export function nextSeq(s) {
  return s >= 15 ? 1 : s + 1;
}

export function parseDdp(buf) {
  if (buf.length < DDP_HEADER || (buf[0] & 0xc0) !== DDP_VER1) return null;
  const len = buf.readUInt16BE(8);
  return {
    push: !!(buf[0] & DDP_PUSH),
    seq: buf[1] & 0x0f,
    type: buf[2],
    id: buf[3],
    offset: buf.readUInt32BE(4),
    length: len,
    data: buf.subarray(DDP_HEADER, DDP_HEADER + len),
  };
}

/** WLED UDP realtime "DRGB" (protocol 2): all pixels from 0, max 490. timeoutS 1..255 (255 = never). */
export function drgbPacket(rgb, timeoutS = 2) {
  const buf = Buffer.allocUnsafe(2 + rgb.length);
  buf[0] = 2;
  buf[1] = timeoutS;
  Buffer.from(rgb.buffer, rgb.byteOffset, rgb.length).copy(buf, 2);
  return buf;
}

/** WLED UDP realtime "DNRGB" (protocol 4): start index + up to 489 pixels per packet. */
export function dnrgbPackets(rgb, timeoutS = 2) {
  const packets = [];
  const per = 489;
  const n = rgb.length / 3;
  for (let start = 0; start < n; start += per) {
    const count = Math.min(per, n - start);
    const buf = Buffer.allocUnsafe(4 + count * 3);
    buf[0] = 4;
    buf[1] = timeoutS;
    buf.writeUInt16BE(start, 2);
    Buffer.from(rgb.buffer, rgb.byteOffset + start * 3, count * 3).copy(buf, 4);
    packets.push(buf);
  }
  return packets;
}

/** A UDP realtime packet with timeout 0 tells WLED to leave realtime mode immediately. */
export function udpExitPacket() {
  return Buffer.from([2, 0]);
}

/** Sends frames to one controller. protocol: 'ddp' | 'udp'. */
export class RealtimeSender {
  constructor({ host, ddpPort = DDP_PORT, udpPort = 21324, protocol = 'ddp', timeoutS = 2 }) {
    this.address = String(host).replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
    this.ddpPort = ddpPort;
    this.udpPort = udpPort;
    this.protocol = protocol;
    this.timeoutS = timeoutS;
    this.seq = 1;
    this.sent = 0;
    this.errors = 0;
    this.lastError = null;
    this.sock = dgram.createSocket('udp4');
    this.sock.on('error', (e) => { this.errors++; this.lastError = e.message; });
  }

  _send(buf, port) {
    return new Promise((resolve) => {
      this.sock.send(buf, port, this.address, (err) => {
        if (err) { this.errors++; this.lastError = err.message; }
        resolve(!err);
      });
    });
  }

  /** rgb: Uint8Array n*3. */
  async send(rgb) {
    let ok = true;
    if (this.protocol === 'udp') {
      const packets = rgb.length / 3 <= 490 ? [drgbPacket(rgb, this.timeoutS)] : dnrgbPackets(rgb, this.timeoutS);
      for (const p of packets) ok = (await this._send(p, this.udpPort)) && ok;
    } else {
      const packets = ddpPackets(rgb, this.seq);
      for (const p of packets) { ok = (await this._send(p, this.ddpPort)) && ok; this.seq = nextSeq(this.seq); }
    }
    if (ok) this.sent++;
    return ok;
  }

  /** Ask WLED to drop out of realtime mode now (best effort; the HTTP {"live":false} is the backup). */
  async exit() {
    await this._send(udpExitPacket(), this.udpPort);
  }

  close() {
    try { this.sock.close(); } catch { /* already closed */ }
  }
}
