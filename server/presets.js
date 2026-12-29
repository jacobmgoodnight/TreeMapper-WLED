// Mode A: WLED presets + a playlist that switch layouts as part of a show.
// Rules: never touch an existing preset id, back up presets.json first, show the plan before writing.
// Presets are added by replacing presets.json as one verified file (see replacePresetsFile for why).
import { sleep } from './wled.js';
import { snapshot, restore, stopPlaylist } from './wledstate.js';
import * as store from './store.js';
import { loadFor } from './capabilities.js';

export function parsePresets(text) {
  if (!text) return {};
  try { const o = JSON.parse(text); return o && typeof o === 'object' ? o : {}; } catch { return null; }
}

export function usedIds(presets) {
  return Object.keys(presets).map(Number).filter((id) => id > 0 && presets[id] && Object.keys(presets[id]).length);
}

/** `count` unused ids starting at startId (skipping every id that exists). */
export function pickFreeIds(presets, startId, count) {
  const used = new Set(usedIds(presets));
  const ids = [];
  for (let id = Math.max(1, startId); id <= 250 && ids.length < count; id++) if (!used.has(id)) ids.push(id);
  return ids;
}

function findByName(list, wanted, fallbackId = 0) {
  if (typeof wanted === 'number') return wanted;
  const names = Array.isArray(wanted) ? wanted : [wanted];
  for (const n of names) {
    const i = list.findIndex((x) => String(x).toLowerCase() === String(n).toLowerCase());
    if (i >= 0) return i;
  }
  return fallbackId;
}

/** Segment list for one layout: one segment covering it, every other segment removed. */
export function layoutSegments(layout, info, seg = {}, maxExtra = 8) {
  const m = info.leds?.matrix;
  const n = store.loadConfig().pixelCount;
  let range;
  if (layout.kind === '2d') range = { start: 0, stop: layout.w, startY: 0, stopY: layout.h };
  else if (m) range = { start: 0, stop: m.w, startY: 0, stopY: Math.min(m.h, Math.ceil(n / m.w)), m12: 0 }; // 1D order inside a matrix setup
  else range = { start: 0, stop: info.leds.count };
  const main = { id: 0, ...range, grp: 1, spc: 0, of: 0, on: true, frz: false, bri: 255, sel: true, rev: false, mi: false, ...seg };
  const rest = [];
  for (let id = 1; id <= maxExtra; id++) rest.push({ id, stop: 0 });
  return [main, ...rest];
}

/**
 * show: { name, bri, fade, fadeTenths, repeat, steps: [{ layout:'L0'.., effect, palette, sx, ix, colors, seconds, copyPreset }] }
 * Returns a plan: presets to create with their ids, the playlist, warnings and a diff. Writes nothing.
 */
export async function planShow(ctx, show, { startId = 100 } = {}) {
  const { wled } = ctx;
  const info = await wled.info();
  const text = await wled.readFile('presets.json');
  const presets = parsePresets(text);
  if (presets === null) throw new Error('presets.json on the controller is not valid JSON; refusing to add to it.');
  const effects = await wled.effects();
  const palettes = await wled.paletteNames();
  const layoutData = store.readJson('layouts.json', null);
  const layouts = layoutData?.layouts || [{ id: 'L0', name: 'Native', kind: '1d', slot: null }];
  const caps = loadFor(ctx);
  const warnings = [];
  const blockers = [];
  if (caps?.strategies?.A_presetSwitching?.viable === false) blockers.push('The capability test could not confirm runtime ledmap switching on this controller.');
  const steps = (show.steps || []).filter((s) => s && s.layout);
  if (!steps.length) blockers.push('The show has no steps.');
  const fade = show.fade !== false;
  const T = Math.max(0, Math.round(show.fadeTenths ?? 7));
  const deviceFiles = (await wled.listFiles().catch(() => null)) || [];

  const items = [];
  const nameOf = (s) => String(s).slice(0, 32);
  steps.forEach((step, k) => {
    const layout = layouts.find((l) => l.id === step.layout);
    if (!layout) { blockers.push(`Step ${k + 1}: layout ${step.layout} has not been generated.`); return; }
    if (layout.kind === '2d' && !info.leds.matrix) blockers.push(`Step ${k + 1}: "${layout.name}" needs a 2D matrix configured in WLED (see the Layouts tab).`);
    if (layout.kind === '2d' && info.leds.matrix && (info.leds.matrix.w !== layout.w || info.leds.matrix.h !== layout.h)) blockers.push(`Step ${k + 1}: WLED's matrix is ${info.leds.matrix.w}x${info.leds.matrix.h} but "${layout.name}" was generated as ${layout.w}x${layout.h}.`);
    if (layout.slot != null && deviceFiles.length && !deviceFiles.some((f) => f.name === layout.file)) warnings.push(`Step ${k + 1}: ${layout.file} is not on the controller yet - upload the layouts first.`);
    let json;
    if (step.copyPreset && presets[step.copyPreset]) {
      json = { ...structuredClone(presets[step.copyPreset]) };
      delete json.ql; delete json.playlist;
      if (presets[step.copyPreset].playlist) warnings.push(`Step ${k + 1}: preset ${step.copyPreset} is a playlist and cannot be copied; using its other settings only.`);
    } else {
      const fx = findByName(effects, step.effect ?? 'Rainbow', 9);
      const pal = findByName(palettes, step.palette ?? 'Default', 0);
      const seg = { fx, sx: step.sx ?? 128, ix: step.ix ?? 128, pal, col: step.colors || [[255, 160, 0], [0, 0, 0], [0, 0, 0]] };
      json = { on: true, mainseg: 0, seg: layoutSegments(layout, info, seg) };
    }
    json.n = nameOf(`TM ${show.name || 'Show'} ${k + 1} ${layout.name}`);
    json.on = true;
    if (show.bri) json.bri = show.bri;
    json.transition = fade ? T : 0;
    json.ledmap = layout.slot ?? 0; // every step names its map, so Native really is native again
    items.push({ role: 'step', step: k, seconds: Math.max(1, step.seconds || 60), json });
  });
  if (fade) items.push({ role: 'fade', json: { n: nameOf(`TM ${show.name || 'Show'} fade`), on: false, transition: T } });
  items.push({ role: 'native', json: { n: 'TM Back to native', on: true, transition: T, ledmap: 0, seg: layoutSegments({ kind: '1d' }, info, {}) } });

  const need = items.length + 1;
  const ids = pickFreeIds(presets, startId, need);
  if (ids.length < need) blockers.push(`Not enough unused preset ids from ${startId} upward (need ${need}).`);
  items.forEach((it, k) => { it.id = ids[k]; });
  const playlistId = ids[items.length];
  const fadeId = items.find((i) => i.role === 'fade')?.id;
  const nativeId = items.find((i) => i.role === 'native')?.id;
  const ps = []; const dur = []; const transition = [];
  for (const it of items.filter((i) => i.role === 'step')) {
    ps.push(it.id); dur.push(it.seconds * 10); transition.push(fade ? T : 0);
    if (fade && fadeId) { ps.push(fadeId); dur.push(T + 3); transition.push(T); }
  }
  const playlist = { id: playlistId, json: { n: nameOf(`TM ${show.name || 'Show'}`), on: true, playlist: { ps, dur, transition, repeat: show.repeat || 0, end: show.repeat ? nativeId : 0, r: false } } };

  const switchMs = caps?.ledmaps?.httpMsMedian ?? null;
  const flicker = caps?.visual?.['ledmap-flicker']?.answer ?? null;
  const diff = [...items, { ...playlist, role: 'playlist' }].map((it) => ({ id: it.id, role: it.role, name: it.json.n, before: null, after: it.json }));
  return {
    show, startId, blockers, warnings, items, playlist, playlistId, nativeId, fadeId,
    existing: usedIds(presets).map((id) => ({ id, name: presets[id].n || `Preset ${id}` })),
    untouchedCount: usedIds(presets).length,
    diff, switchMs, flicker, capsSource: caps?.source || null,
    presetsBytesBefore: text ? text.length : 0,
  };
}

/**
 * Top-level entries of a presets.json text: [{ id, start, end }] where start is the opening quote of
 * the key and end the closing brace of its value. Works on the raw text so that every byte of the
 * user's existing presets (including WLED's padding) can be kept exactly as it is.
 */
export function scanEntries(text) {
  const out = [];
  let depth = 0; let inStr = false; let esc = false; let keyStart = -1; let id = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') { inStr = false; if (depth === 1 && id === null && keyStart >= 0) id = text.slice(keyStart + 1, i); }
      continue;
    }
    if (c === '"') { inStr = true; if (depth === 1 && id === null) keyStart = i; continue; }
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 1 && id !== null) { out.push({ id, start: keyStart, end: i }); id = null; keyStart = -1; }
    }
  }
  return out;
}

/** Add presets at the end of the file without touching anything that is already there. */
export function appendEntries(text, entries) {
  const base = (text && text.trim()) || '{"0":{}}';
  const close = base.lastIndexOf('}');
  const head = base.slice(0, close).replace(/\s+$/, '');
  const add = entries.map((e) => `${JSON.stringify(String(e.id))}:${JSON.stringify(e.json)}`).join(',');
  return `${head}${head.endsWith('{') ? '' : ','}${add}}`;
}

/** Remove the given ids, leaving every other byte as it is. */
export function removeEntries(text, ids) {
  const want = new Set(ids.map(String));
  let out = text;
  for (const e of scanEntries(text).filter((x) => want.has(x.id)).reverse()) {
    let from = e.start; let to = e.end + 1;
    let k = from - 1;
    while (k >= 0 && /\s/.test(out[k])) k--;
    if (out[k] === ',') from = k; // the comma in front of the entry goes with it
    else { let m = to; while (m < out.length && /\s/.test(out[m])) m++; if (out[m] === ',') to = m + 1; }
    out = out.slice(0, from) + out.slice(to);
  }
  return out;
}

/**
 * Replace presets.json as one whole file (the mechanism behind WLED's own "Restore presets") and
 * check the result byte for byte. If the controller does not hold exactly what was sent after three
 * tries, the original text is put back.
 *
 * Why not {"psave":id,"o":true}: on WLED 0.15.1 that call (followed by "pdel") patched the file in
 * place and damaged bytes inside two unrelated presets during the capability test. A whole-file
 * upload can be verified, an in-place patch cannot.
 */
export async function replacePresetsFile(ctx, newText, originalText, log = () => {}) {
  const { wled } = ctx;
  JSON.parse(newText); // never send something that is not valid JSON
  const verify = async (want) => {
    for (let k = 0; k < 2; k++) { await sleep(350); if ((await wled.readFile('presets.json')) !== want) return false; }
    return true;
  };
  for (let attempt = 1; attempt <= 3; attempt++) {
    await wled.upload('presets.json', newText);
    if (await verify(newText)) { log(`presets.json written and read back identical (${newText.length} bytes)`); return { ok: true, attempts: attempt }; }
    log(`Read-back differs from what was sent (attempt ${attempt})`);
  }
  if (originalText != null) {
    await wled.upload('presets.json', originalText);
    const back = await verify(originalText);
    throw new Error(back ? 'The controller did not store the new presets file correctly; the previous file was put back.' : 'The controller did not store the presets file correctly and putting the previous file back could not be verified. Restore it from data/backups (Setup tab).');
  }
  throw new Error('The controller did not store the presets file correctly.');
}

/** Write a plan made by planShow. Re-checks every id against the controller right before writing. */
export async function writeShow(ctx, plan, log = () => {}) {
  const { wled } = ctx;
  if (plan.blockers?.length) throw new Error(`Cannot save: ${plan.blockers[0]}`);
  const text = await wled.readFile('presets.json');
  const before = parsePresets(text);
  if (before === null) throw new Error('presets.json on the controller is not valid JSON; nothing was written. Restore it from a backup first (Setup tab).');
  const used = new Set(usedIds(before));
  const all = [...plan.items, plan.playlist];
  const clash = all.filter((it) => used.has(it.id));
  if (clash.length) throw new Error(`Preset id ${clash.map((c) => c.id).join(', ')} is in use now; nothing was written. Make a new plan.`);
  const backup = store.backup('presets.json', text ?? '{}', deviceOf(ctx));
  log(`Backed up presets.json to data/${backup}`);
  const newText = appendEntries(text, all);
  const snap = await snapshot(wled);
  let result;
  try {
    await stopPlaylist(wled, snap.state); // nothing should be reading the file while it is replaced
    await sleep(250);
    result = await replacePresetsFile(ctx, newText, text ?? '{"0":{}}', log);
  } finally {
    await restore(wled, snap);
  }
  const after = parsePresets(await wled.readFile('presets.json')) || {};
  const missing = all.filter((it) => !after[it.id] || !Object.keys(after[it.id]).length).map((it) => it.id);
  const changed = [...used].filter((id) => JSON.stringify(after[id]) !== JSON.stringify(before[id]));
  const shows = store.readJson('shows.json', []);
  shows.push({ name: plan.show.name, at: new Date().toISOString(), ids: all.map((i) => i.id), playlistId: plan.playlistId, nativeId: plan.nativeId, backup, show: plan.show });
  store.writeJson('shows.json', shows);
  return { ok: result.ok && !missing.length && !changed.length, written: all.map((i) => i.id), missing, existingChanged: changed, backup, playlistId: plan.playlistId, nativeId: plan.nativeId };
}

/** Remove presets this app created (ids recorded in data/shows.json, names starting with "TM "). */
export async function removeShow(ctx, index) {
  const { wled } = ctx;
  const shows = store.readJson('shows.json', []);
  const entry = shows[index];
  if (!entry) throw new Error('Unknown show.');
  const text = await wled.readFile('presets.json');
  const presets = parsePresets(text);
  if (presets === null) throw new Error('presets.json on the controller is not valid JSON; nothing was changed.');
  const backup = store.backup('presets.json', text ?? '{}', deviceOf(ctx));
  const mine = entry.ids.filter((id) => String(presets[id]?.n || '').startsWith('TM ')); // renamed or reused ids are left alone
  if (mine.length) {
    const snap = await snapshot(wled);
    try {
      await stopPlaylist(wled, snap.state);
      await sleep(250);
      await replacePresetsFile(ctx, removeEntries(text, mine), text);
    } finally {
      await restore(wled, snap);
    }
  }
  shows.splice(index, 1);
  store.writeJson('shows.json', shows);
  return { removed: mine, backup };
}

/** Tag of the controller ctx talks to, as used in backup file names. */
export function deviceOf(ctx) {
  const t = typeof ctx.target === 'function' ? ctx.target() : ctx.target;
  return store.deviceTag(t?.host, !!ctx.sim);
}

/** Backups of presets.json taken from THIS controller, newest first. */
export function listPresetBackups(ctx) {
  const tag = `__${deviceOf(ctx)}__presets.json`;
  return store.list('backups').filter((f) => f.endsWith(tag)).sort().reverse().map((f) => {
    const text = store.readText(`backups/${f}`, '');
    const p = parsePresets(text);
    return { file: f, bytes: text.length, valid: p !== null, presets: p ? usedIds(p).length : 0 };
  });
}

/** Compare the controller's presets.json with a backup: which presets differ, is the file valid. */
export async function comparePresetsBackup(ctx, file) {
  if (!listPresetBackups(ctx).some((b) => b.file === file)) throw new Error('That backup was not taken from this controller.');
  const text = store.readText(`backups/${file}`, null);
  if (text === null) throw new Error('Backup not found.');
  const current = await ctx.wled.readFile('presets.json');
  const cur = parsePresets(current);
  const bak = parsePresets(text) || {};
  const spans = scanEntries(text);
  const diffAt = [];
  for (let i = 0; i < Math.max(text.length, (current || '').length); i++) if ((current || '')[i] !== text[i]) diffAt.push(i);
  const hit = [...new Set(diffAt.map((p) => spans.find((s) => p >= s.start && p <= s.end)?.id).filter(Boolean))];
  return {
    identical: current === text, controllerValid: cur !== null, controllerBytes: current?.length ?? 0, backupBytes: text.length,
    differingBytes: diffAt.length, affected: hit.map((id) => ({ id: Number(id), name: bak[id]?.n || '' })),
  };
}

/** Put one of those backups back on the controller, verified byte for byte. */
export async function restorePresetsBackup(ctx, file) {
  if (!/^[\w.-]+__presets\.json$/.test(file)) throw new Error('Not a presets backup.');
  if (!listPresetBackups(ctx).some((b) => b.file === file)) throw new Error('That backup was not taken from this controller; refusing to upload it here.');
  const text = store.readText(`backups/${file}`, null);
  if (text === null) throw new Error('Backup not found.');
  if (parsePresets(text) === null) throw new Error('That backup is not valid JSON; refusing to upload it.');
  const { wled } = ctx;
  const current = await wled.readFile('presets.json');
  const safety = current !== null && current !== text ? store.backup('replaced-by-restore.json', current, deviceOf(ctx)) : null;
  const snap = await snapshot(wled);
  let r;
  try {
    await stopPlaylist(wled, snap.state);
    await sleep(250);
    r = await replacePresetsFile(ctx, text, null);
  } finally {
    await restore(wled, snap);
  }
  return { ...r, bytes: text.length, replacedCopy: safety };
}

export const SHOW_TEMPLATES = [
  {
    name: 'Evening', fade: true, fadeTenths: 7, repeat: 0,
    steps: [
      { layout: 'L0', effect: 'Rainbow', palette: 'Default', sx: 128, ix: 128, seconds: 60 },
      { layout: 'L4', effect: ['Fire 2012', 'Firenoise'], palette: 'Fire', sx: 64, ix: 160, seconds: 60 },
      { layout: 'L5', effect: ['Hiphotic', 'Plasma Rotozoom', 'Plasmoid', 'Plasma'], palette: 'Party', sx: 128, ix: 128, seconds: 60 },
    ],
  },
  {
    name: '1D tour', fade: true, fadeTenths: 7, repeat: 0,
    steps: [
      { layout: 'L0', effect: 'Rainbow', palette: 'Default', seconds: 45 },
      { layout: 'L1', effect: ['Fire 2012'], palette: 'Fire', sx: 64, ix: 160, seconds: 45 },
      { layout: 'L2', effect: ['Chase', 'Chase 2'], palette: 'Rainbow', seconds: 45 },
      { layout: 'L3', effect: ['Colorwaves', 'Palette'], palette: 'Party', seconds: 45 },
    ],
  },
];
