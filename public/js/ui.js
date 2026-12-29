// Tiny DOM + API helpers shared by all tabs (no framework).

// The tabs re-render with el.replaceChildren(a, cond ? b : null, list.map(...)). Natively that would
// print "null" and stringify arrays, so (for this app's pages only) make it accept nested arrays and
// skip null / undefined / false, the same way h() treats its children.
const nativeReplaceChildren = Element.prototype.replaceChildren;
Element.prototype.replaceChildren = function replaceChildren(...kids) {
  return nativeReplaceChildren.apply(this, kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
};

export const $ = (sel, root = document) => root.querySelector(sel);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** h('div', {class:'x', onclick: fn}, child, 'text', [more]) */
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.append(c.nodeType ? c : document.createTextNode(String(c)));
  };
  kids.forEach(add);
  return el;
}

export class ApiError extends Error {
  constructor(message, status, kind) { super(message); this.status = status; this.kind = kind; }
}

export async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Cannot reach the TreeMapper server. Is it still running on your computer?', 0, 'server');
  }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new ApiError(data?.error || `Request failed (${res.status})`, res.status, data?.kind);
  return data;
}
export const get = (url) => api('GET', url);
export const post = (url, body = {}) => api('POST', url, body);
export const put = (url, body = {}) => api('PUT', url, body);
export const del = (url) => api('DELETE', url);

export function toast(msg, kind = '', ms = 4200) {
  const t = h('div', { class: `toast ${kind}` }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), ms);
}

/** Run an async action from a button: disables it meanwhile and shows errors as a toast. */
export function act(fn, { okMsg } = {}) {
  return async (ev) => {
    const btn = ev?.currentTarget;
    if (btn) btn.disabled = true;
    try {
      const r = await fn(ev);
      if (okMsg) toast(okMsg, 'ok');
      return r;
    } catch (e) {
      toast(e.message || String(e), 'bad', 7000);
      return undefined;
    } finally {
      if (btn) btn.disabled = false;
    }
  };
}

/** Modal sheet. buttons: [[label, value, class]]. Resolves with the chosen value (null if dismissed). */
export function modal(title, body, buttons = [['OK', true, 'primary']]) {
  return new Promise((resolve) => {
    const m = $('#modal');
    const close = (v) => { m.classList.add('hidden'); m.replaceChildren(); resolve(v); };
    const sheet = h('div', { class: 'sheet' },
      h('h2', {}, title),
      typeof body === 'string' ? h('p', {}, body) : body,
      h('div', { class: 'btns' }, buttons.map(([label, value, cls]) => h('button', { class: `btn ${cls || ''}`, onclick: () => close(value) }, label))));
    m.replaceChildren(sheet);
    m.classList.remove('hidden');
    m.onclick = (e) => { if (e.target === m) close(null); };
  });
}
export const confirmBox = (title, body, yes = 'Yes', cls = 'primary') => modal(title, body, [['Cancel', false, ''], [yes, true, cls]]);

/** Labelled slider that shows its value. onInput(value) fires while dragging. */
export function slider(label, { min, max, step = 1, value, fmt = (v) => v, onInput, onChange }) {
  const out = h('span', { class: 'val' }, fmt(value));
  const input = h('input', {
    type: 'range', min, max, step, value,
    oninput: () => { out.textContent = fmt(+input.value); onInput?.(+input.value); },
    onchange: () => onChange?.(+input.value),
  });
  const row = h('div', { class: 'row' }, h('label', {}, label), h('div', { class: 'ctl' }, input, out));
  row.input = input;
  row.set = (v) => { input.value = v; out.textContent = fmt(+v); };
  return row;
}

export function select(options, value, onChange, props = {}) {
  const s = h('select', { ...props, onchange: () => onChange?.(s.value) },
    options.map((o) => {
      const [val, label] = Array.isArray(o) ? o : [o, o];
      return h('option', { value: val, selected: String(val) === String(value) }, label);
    }));
  return s;
}

export function field(label, control) {
  return h('label', { class: 'field' }, h('span', {}, label), control);
}

export function check(label, checked, onChange) {
  const c = h('input', { type: 'checkbox', checked: !!checked, onchange: () => onChange?.(c.checked) });
  const row = h('label', { class: 'row' }, c, h('span', {}, label));
  row.input = c;
  return row;
}

export const hex2rgb = (hex) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
export const rgb2hex = (c) => '#' + c.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

export function debounce(fn, ms = 250) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}
