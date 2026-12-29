// Thin client for the WLED JSON API, file upload/list/delete and the live-view websocket.
// Everything the phone does with WLED goes through here (HTTPS page -> this proxy -> http://wled).

export class WledError extends Error {
  constructor(message, { status = 0, kind = 'error' } = {}) {
    super(message);
    this.status = status;
    this.kind = kind; // unreachable | timeout | http | parse | config
  }
}

export class Wled {
  /** getTarget: () => ({ host, ddpPort, udpPort, timeoutMs }) so config changes apply immediately. */
  constructor(getTarget) {
    this.getTarget = getTarget;
    this.cache = new Map();
  }

  get target() { return this.getTarget(); }

  base() {
    const host = (this.target.host || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (!host) throw new WledError('No WLED address set. Enter it on the Setup tab.', { kind: 'config' });
    return `http://${host}`;
  }

  async request(path, { method = 'GET', body, headers, timeoutMs, raw = false } = {}) {
    const url = this.base() + path;
    let res;
    try {
      res = await fetch(url, {
        method,
        body,
        headers,
        signal: AbortSignal.timeout(timeoutMs ?? this.target.timeoutMs ?? 4000),
      });
    } catch (e) {
      const timeout = e.name === 'TimeoutError' || e.name === 'AbortError';
      throw new WledError(
        timeout ? `WLED did not answer in time (${url})` : `WLED unreachable at ${this.base()} (${e.cause?.code || e.message})`,
        { kind: timeout ? 'timeout' : 'unreachable' },
      );
    }
    if (raw) return res;
    if (!res.ok) throw new WledError(`WLED answered HTTP ${res.status} for ${path}`, { status: res.status, kind: 'http' });
    return res;
  }

  async getJson(path, opts) {
    const res = await this.request(path, opts);
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new WledError(`WLED sent invalid JSON for ${path}`, { kind: 'parse' }); }
  }

  async postJson(path, obj, opts = {}) {
    const res = await this.request(path, {
      method: 'POST', body: JSON.stringify(obj), headers: { 'Content-Type': 'application/json' }, ...opts,
    });
    const text = await res.text();
    try { return JSON.parse(text); } catch { return { raw: text }; }
  }

  /** POST a settings form the way WLED's own settings pages do (application/x-www-form-urlencoded). */
  async postForm(path, fields, opts = {}) {
    const res = await this.request(path, {
      method: 'POST', body: new URLSearchParams(fields).toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, ...opts,
    });
    return res.text();
  }

  info() { return this.getJson('/json/info'); }
  state() { return this.getJson('/json/state'); }
  cfg() { return this.getJson('/json/cfg'); }
  setState(obj, opts) { return this.postJson('/json/state', obj, opts); }

  async cached(key, fn, ttlMs = 5 * 60_000) {
    const k = `${this.target.host}|${key}`;
    const hit = this.cache.get(k);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = await fn();
    this.cache.set(k, { at: Date.now(), value });
    return value;
  }

  effects() { return this.cached('eff', () => this.getJson('/json/eff')); }
  fxdata() { return this.cached('fxdata', () => this.getJson('/json/fxdata').catch(() => [])); }
  paletteNames() { return this.cached('pal', () => this.getJson('/json/pal')); }

  /** All pages of /json/palx merged into { "<id>": def }. */
  palx() {
    return this.cached('palx', async () => {
      const all = {};
      let max = 0;
      for (let page = 0; page <= max && page < 40; page++) {
        const r = await this.getJson(`/json/palx?page=${page}`);
        max = r.m ?? 0;
        Object.assign(all, r.p || {});
      }
      return all;
    });
  }

  /** Files on the controller: [{ name, size }] with names like "ledmap1.json". null if listing is unavailable. */
  async listFiles() {
    try {
      const list = await this.getJson('/edit?list=/');
      if (!Array.isArray(list)) return null;
      return list.filter((f) => f.type !== 'dir').map((f) => ({ name: String(f.name).replace(/^\/+/, ''), size: f.size ?? null }));
    } catch (e) {
      if (e.kind === 'unreachable' || e.kind === 'timeout' || e.kind === 'config') throw e;
      return null;
    }
  }

  /** Text of a file on the controller, or null when it does not exist. */
  async readFile(name) {
    const res = await this.request('/' + name.replace(/^\/+/, ''), { raw: true });
    if (res.status === 404) return null;
    if (!res.ok) throw new WledError(`Reading ${name} failed with HTTP ${res.status}`, { status: res.status, kind: 'http' });
    return res.text();
  }

  /** Upload a file exactly the way WLED's own pages do: multipart POST /upload. */
  async upload(name, content, type = 'application/json') {
    const clean = name.replace(/^\/+/, '');
    const fd = new FormData();
    fd.append('data', new Blob([content], { type }), '/' + clean);
    const res = await this.request('/upload', { method: 'POST', body: fd, timeoutMs: 30000 });
    await res.text();
    return true;
  }

  /** Bytes of a file on the controller, or null when it does not exist. */
  async readBytes(name) {
    const res = await this.request('/' + name.replace(/^\/+/, ''), { raw: true, timeoutMs: 15000 });
    if (res.status === 404) return null;
    if (!res.ok) throw new WledError(`Reading ${name} failed with HTTP ${res.status}`, { status: res.status, kind: 'http' });
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Delete a file. Tries the WLED 16 editor call, then the older DELETE /edit form. */
  async deleteFile(name) {
    const clean = name.replace(/^\/+/, '');
    const attempts = [
      () => this.request(`/edit?func=delete&path=${encodeURIComponent('/' + clean)}`, { raw: true }),
      () => this.request('/edit', {
        method: 'DELETE', raw: true,
        body: new URLSearchParams({ path: '/' + clean }),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
    ];
    for (const attempt of attempts) {
      try { await (await attempt()).text(); } catch { /* try the next form */ }
      if ((await this.readFile(clean)) === null) return true;
    }
    return false;
  }

  /**
   * Live view ("peek"): what WLED is rendering right now, in LOGICAL pixel order.
   * onFrame({ rgb: Uint8Array, count, width?, height?, at }). Returns { close(), ready }.
   */
  openLive(onFrame) {
    const url = this.base().replace(/^http/, 'ws') + '/ws';
    let ws;
    let closed = false;
    let resolveReady;
    const ready = new Promise((r) => { resolveReady = r; });
    try { ws = new WebSocket(url); } catch (e) { resolveReady(false); return { close() {}, ready }; }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { ws.send('{"lv":true}'); };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') return;
      const b = new Uint8Array(ev.data);
      if (b[0] !== 76) return; // 'L'
      const is2d = b[1] === 2;
      const off = is2d ? 4 : 2;
      resolveReady(true);
      if (closed) return;
      try {
        onFrame({ rgb: b.subarray(off), count: Math.floor((b.length - off) / 3), width: is2d ? b[2] : 0, height: is2d ? b[3] : 0, at: Date.now() });
      } catch (e) {
        console.error('Live view frame handler failed:', e.message); // never let a viewer bug take the server down
      }
    };
    ws.onerror = () => { resolveReady(false); };
    ws.onclose = () => { closed = true; resolveReady(false); };
    return {
      ready,
      get closed() { return closed; },
      close() {
        closed = true; // stop delivering frames right away, even if a few are still in flight
        try { if (ws.readyState === 1) ws.send('{"lv":false}'); } catch { /* ignore */ }
        setTimeout(() => { try { ws.close(); } catch { /* ignore */ } }, 50);
      },
    };
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
