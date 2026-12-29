// Recordings: scenes saved as looping GIFs (record.js) and put on WLED 16 as a preset that plays them
// with the "Image" effect, optionally added to one of the user's playlists. presets.json is written as one
// verified file after a backup, like everything else that touches presets.
import fs from 'node:fs';
import * as store from './store.js';
import { recordScene, gifName, recordingPlan } from './record.js';
import { adventLit } from '../shared/effects.js';
import { parsePresets, usedIds, pickFreeIds, layoutSegments, scanEntries, appendEntries, removeEntries, replacePresetsFile, deviceOf } from './presets.js';
import { snapshot, restore, stopPlaylist } from './wledstate.js';
import { sleep } from './wled.js';

const DIR = 'recordings';
const INDEX = `${DIR}/index.json`;
const NAME_OK = /^tm-[a-z0-9-]{1,24}\.gif$/;

export function listRecordings() {
  return store.readJson(INDEX, []).filter((r) => NAME_OK.test(r.file) && store.exists(`${DIR}/${r.file}`));
}

export function recordingPath(file) {
  if (!NAME_OK.test(file)) throw Object.assign(new Error('Not a recording.'), { status: 400 });
  return store.dataPath(DIR, file);
}

/** Render, encode and keep a recording of a scene on this computer. */
export function makeRecording({ scene, pixels, heightM, palettes, seconds = 15, fps = 20, viewerAngle = 0, sceneHash: hash = null }) {
  const plan = recordingPlan(scene, { seconds, fps });
  if (plan.liveOnly) throw Object.assign(new Error(`${scene.name}: ${plan.liveOnly}`), { status: 409 });
  const r = recordScene({ pixels, heightM, palettes, scene, seconds: plan.seconds, fps: plan.fps, viewerAngle });
  const file = gifName(scene.name);
  fs.mkdirSync(store.dataPath(DIR), { recursive: true });
  fs.writeFileSync(recordingPath(file), r.gif);
  const entry = { file, sceneId: scene.id, sceneHash: hash, name: scene.name, seconds: r.seconds, loop: r.loop, fps: r.fps, frames: r.frames, w: r.w, h: r.h, leds: r.leds, bytes: r.gif.length, at: new Date().toISOString() };
  const list = listRecordings().filter((x) => x.file !== file);
  list.push(entry);
  store.writeJson(INDEX, list);
  return entry;
}

export function deleteRecording(file) {
  const p = recordingPath(file);
  if (fs.existsSync(p)) fs.unlinkSync(p);
  store.writeJson(INDEX, listRecordings().filter((x) => x.file !== file));
}

/** Can this controller play recordings? WLED 16 or newer with the "Image" effect. */
export async function imageSupport(ctx) {
  const [info, effects] = await Promise.all([ctx.wled.info(), ctx.wled.effects()]);
  const major = parseInt(String(info.ver).split('.')[0], 10) || 0;
  const imageFx = effects.indexOf('Image');
  return {
    ver: info.ver, ok: major >= 16 && imageFx >= 0, imageFx, leds: info.leds?.count,
    freeKB: info.fs ? info.fs.t - info.fs.u : null,
    reason: major < 16 ? `This WLED is ${info.ver}; playing recordings needs WLED 16 or newer.` : imageFx < 0 ? 'This WLED build has no "Image" effect.' : null,
    info,
  };
}

/**
 * Pure: presets.json text with a "TM ▶ <name>" preset that plays `file` (new, or our existing one
 * updated), optionally appended to a playlist. Every other preset is left byte for byte.
 */
export function planRecordingPreset(text, { name, file, imageFx, info, playlistId = null, seconds = 30, startId = 60 }) {
  const before = parsePresets(text);
  if (before === null) throw new Error('presets.json on the controller is not valid JSON; nothing was planned.');
  const n = `TM ▶ ${name}`.slice(0, 32);
  const json = { n, mainseg: 0, ledmap: 0, seg: layoutSegments({ kind: '1d' }, info, { fx: imageFx, sx: 128, ix: 0, pal: 0, col: [[255, 255, 255], [0, 0, 0], [0, 0, 0]], n: file }) };
  const existing = usedIds(before).find((id) => before[id].n === n);
  const id = existing ?? pickFreeIds(before, startId, 1)[0];
  if (!id) throw new Error(`No unused preset id from ${startId} upward.`);
  const spans = scanEntries(text);
  const valueSpan = (pid) => { const s = spans.find((x) => x.id === String(pid)); const v = text.indexOf('{', s.start + String(pid).length + 2); return { pos: v, del: s.end + 1 - v }; };
  const edits = [];
  if (existing) edits.push({ ...valueSpan(id), ins: JSON.stringify(json) });
  let addedToPlaylist = false;
  if (playlistId) {
    const pl = before[playlistId]?.playlist;
    if (!pl) throw new Error(`Preset ${playlistId} is not a playlist.`);
    if (!pl.ps.includes(id)) {
      const after = structuredClone(before[playlistId]);
      after.playlist.ps.push(id);
      if (Array.isArray(after.playlist.dur)) after.playlist.dur.push(Math.round(seconds * 10));
      if (Array.isArray(after.playlist.transition)) after.playlist.transition.push(after.playlist.transition[0] ?? 7);
      edits.push({ ...valueSpan(playlistId), ins: JSON.stringify(after) });
      addedToPlaylist = true;
    }
  }
  edits.sort((a, b) => b.pos - a.pos);
  let out = text;
  for (const e of edits) out = out.slice(0, e.pos) + e.ins + out.slice(e.pos + e.del);
  if (!existing) out = appendEntries(out, [{ id, json }]);
  const after = JSON.parse(out);
  const stray = Object.keys(before).filter((k) => Number(k) !== id && Number(k) !== Number(playlistId) && JSON.stringify(after[k]) !== JSON.stringify(before[k]));
  if (stray.length) throw new Error(`Refusing: presets ${stray.join(', ')} would change.`);
  return { out, id, n, status: existing ? 'updated' : 'new', addedToPlaylist, playlistName: playlistId ? before[playlistId].n : null };
}

/** Upload a recording and its preset (and playlist entry) to WLED, verified. */
export async function putOnWled(ctx, file, { playlistId = null, seconds = 30 } = {}, log = () => {}) {
  const rec = listRecordings().find((r) => r.file === file);
  if (!rec) throw Object.assign(new Error('Unknown recording.'), { status: 404 });
  const sup = await imageSupport(ctx);
  if (!sup.ok) throw Object.assign(new Error(sup.reason), { status: 409 });
  if (sup.leds !== rec.leds) throw Object.assign(new Error(`The recording is for ${rec.leds} LEDs but WLED has ${sup.leds}. Record it again.`), { status: 409 });
  const bytes = fs.readFileSync(recordingPath(file));
  const { wled } = ctx;
  const old = await wled.readBytes(file).catch(() => null);
  const needKB = Math.ceil(bytes.length / 1024) - (old ? Math.ceil(old.length / 1024) : 0) + 16;
  if (sup.freeKB != null && needKB > sup.freeKB) throw Object.assign(new Error(`Not enough room on WLED: ${needKB} KB needed, ${sup.freeKB} KB free. Delete a recording from WLED first.`), { status: 409 });
  await wled.upload(file, bytes, 'image/gif');
  const back = await wled.readBytes(file);
  if (!back || back.length !== bytes.length || !back.every((v, i) => v === bytes[i])) throw new Error(`${file} did not arrive intact on WLED; nothing else was changed.`);
  log(`${file} uploaded and read back identical (${bytes.length} bytes)`);

  const text = await wled.readFile('presets.json');
  const plan = planRecordingPreset(text ?? '{"0":{}}', { name: rec.name, file, imageFx: sup.imageFx, info: sup.info, playlistId, seconds });
  const backup = store.backup('presets.json', text ?? '{}', deviceOf(ctx));
  log(`Backed up presets.json to data/${backup}`);
  const snap = await snapshot(wled);
  try {
    await stopPlaylist(wled, snap.state);
    await sleep(250);
    await replacePresetsFile(ctx, plan.out, text ?? '{"0":{}}', log);
  } finally {
    await restore(wled, snap);
  }
  const ok = (await wled.readFile('presets.json')) === plan.out;
  return { ok, file, bytes: bytes.length, presetId: plan.id, presetName: plan.n, status: plan.status, addedToPlaylist: plan.addedToPlaylist, playlistName: plan.playlistName, backup };
}

/** Play a recording's preset now (for a first look on the tree). */
export async function playOnWled(ctx, presetId) {
  await ctx.wled.setState({ on: true, ps: Number(presetId) });
}


/**
 * Pure: presets.json text without our "TM ▶" presets that play `file`, and without their entries in any
 * playlist (each playlist keeps its other items, durations and transitions in order). Returns
 * { out, removed: [ids], playlists: [{ id, n }] }. A playlist that would become empty is left alone and
 * reported, since WLED cannot run an empty playlist.
 */
export function planRemoval(text, file) {
  const before = parsePresets(text);
  if (before === null) throw new Error('presets.json on the controller is not valid JSON; nothing was planned.');
  const ours = usedIds(before).filter((id) => String(before[id].n || '').startsWith('TM ▶') && (before[id].seg || []).some((s) => s && s.n === file));
  const spans = scanEntries(text);
  const valueSpan = (pid) => { const s = spans.find((x) => x.id === String(pid)); const v = text.indexOf('{', s.start + String(pid).length + 2); return { pos: v, del: s.end + 1 - v }; };
  const edits = []; const playlists = []; const blocked = [];
  for (const id of usedIds(before)) {
    const pl = before[id].playlist;
    if (!pl || !Array.isArray(pl.ps) || !pl.ps.some((p) => ours.includes(p))) continue;
    const keep = pl.ps.map((p, k) => (ours.includes(p) ? -1 : k)).filter((k) => k >= 0);
    if (!keep.length) { blocked.push({ id, n: before[id].n }); continue; }
    const after = structuredClone(before[id]);
    const pick = (arr) => (Array.isArray(arr) && arr.length === pl.ps.length ? keep.map((k) => arr[k]) : arr);
    after.playlist.ps = keep.map((k) => pl.ps[k]);
    after.playlist.dur = pick(pl.dur);
    after.playlist.transition = pick(pl.transition);
    edits.push({ ...valueSpan(id), ins: JSON.stringify(after) });
    playlists.push({ id, n: before[id].n });
  }
  if (blocked.length) throw Object.assign(new Error(`"${blocked[0].n}" would be left with nothing in it. Add something else to it first.`), { status: 409 });
  edits.sort((a, b) => b.pos - a.pos);
  let out = text;
  for (const e of edits) out = out.slice(0, e.pos) + e.ins + out.slice(e.pos + e.del);
  out = removeEntries(out, ours);
  const after = JSON.parse(out);
  const touched = new Set([...ours, ...playlists.map((p) => p.id)].map(String));
  const stray = Object.keys(before).filter((k) => !touched.has(k) && JSON.stringify(after[k]) !== JSON.stringify(before[k]));
  if (stray.length) throw new Error(`Refusing: presets ${stray.join(', ')} would change.`);
  return { out, removed: ours, playlists };
}

/** Take a recording off WLED: its preset(s), its playlist entries, then the file. Verified, backed up. */
export async function removeFromWled(ctx, file, log = () => {}) {
  if (!NAME_OK.test(file)) throw Object.assign(new Error('Not a recording.'), { status: 400 });
  const { wled } = ctx;
  const text = await wled.readFile('presets.json');
  const plan = planRemoval(text ?? '{"0":{}}', file);
  let backup = null;
  if (plan.removed.length) {
    backup = store.backup('presets.json', text, deviceOf(ctx));
    log(`Backed up presets.json to data/${backup}`);
    const snap = await snapshot(wled);
    const playing = plan.removed.includes(snap.state.ps);
    try {
      await stopPlaylist(wled, snap.state);
      await sleep(250);
      await replacePresetsFile(ctx, plan.out, text, log);
    } finally {
      if (!playing) await restore(wled, snap);
    }
  }
  // if it was playing, hand WLED its boot preset (usually the main playlist) instead of a missing file
  const now = await wled.state().catch(() => null);
  if (now && plan.removed.includes(now.ps)) {
    let boot = 0; try { boot = JSON.parse(await wled.readFile('cfg.json'))?.def?.ps || 0; } catch { /* no cfg */ }
    if (boot > 0 && !plan.removed.includes(boot)) await wled.setState({ ps: boot }).catch(() => {});
  }
  const hadFile = (await wled.readBytes(file).catch(() => null)) !== null;
  const fileGone = hadFile ? await wled.deleteFile(file) : true;
  const ok = (!plan.removed.length || (await wled.readFile('presets.json')) === plan.out) && fileGone;
  return { ok, file, removedPresets: plan.removed, fromPlaylists: plan.playlists, fileDeleted: hadFile && fileGone, backup };
}

/** Which recording files are on the controller now. */
export async function filesOnWled(ctx) {
  const list = await ctx.wled.listFiles().catch(() => null);
  return list ? list.filter((f) => NAME_OK.test(f.name)).map((f) => f.name) : null;
}

/** Advent candles lit today, when the scene lights them by date (else null): a recording shows one day's count. */
export function candlesToday(scene, now = new Date()) {
  const dated = (scene?.layers || []).some((l) => l.effect === 'candles' && (l.opacity ?? 1) > 0 && (l.params?.lit ?? 'Advent (by date)') === 'Advent (by date)');
  return dated ? adventLit(now) : null;
}

/** What a recording depends on: the scene itself, the front of the tree, the map it was rendered on, and the date for Advent candles. */
export function sceneHash(scene, viewerAngle, pixelsMeta, n, now = new Date()) {
  // recorder: bump when recordings get better, so favourites already on WLED are re-recorded once (2 = perfect loops)
  const candles = candlesToday(scene, now);
  const key = JSON.stringify({ recorder: 2, layers: scene.layers, speed: scene.speed ?? 1, size: scene.size ?? 1, viewerAngle, map: pixelsMeta?.createdAt || null, edited: pixelsMeta?.userMirrored ?? null, n, ...(candles != null ? { candles } : {}) });
  let hsh = 2166136261;
  for (let i = 0; i < key.length; i++) { hsh ^= key.charCodeAt(i); hsh = Math.imul(hsh, 16777619); }
  return (hsh >>> 0).toString(16);
}

/**
 * Record (only what changed) and put every favourite on WLED, into one playlist. Runs in the
 * background; `job` is updated as it goes so the page can show progress.
 */
export async function sendFavourites(ctx, { scenes, render, playlistId, seconds = 35 }, job) {
  job.running = true; job.error = null; job.done = false;
  job.items = scenes.map((s) => ({ sceneId: s.id, name: s.name, state: 'waiting', note: '' }));
  try {
    const sup = await imageSupport(ctx);
    if (!sup.ok) throw new Error(sup.reason);
    const text = await ctx.wled.readFile('presets.json');
    const presets = parsePresets(text) || {};
    const pl = presets[playlistId]?.playlist;
    if (!pl) throw new Error(`Preset ${playlistId} is not a playlist.`);
    const onWled = new Set((await filesOnWled(ctx)) || []);
    // plan: which need a new recording, and is there room?
    const plan = scenes.map((s) => {
      const liveOnly = recordingPlan(s).liveOnly;
      if (liveOnly) return { s, liveOnly, upToDate: true };
      const hash = sceneHash(s, render.viewerAngle, render.pixelsMeta, render.pixels.length);
      const rec = listRecordings().find((r) => r.sceneId === s.id);
      const fresh = rec && rec.sceneHash === hash;
      const presetId = usedIds(presets).find((id) => presets[id].n === `TM ▶ ${s.name}`.slice(0, 32));
      const upToDate = fresh && onWled.has(rec.file) && presetId && pl.ps.includes(presetId);
      return { s, hash, rec, fresh, upToDate };
    });
    const needKB = plan.filter((p) => !p.upToDate && !(p.rec && onWled.has(p.rec.file))).length * 80;
    if (sup.freeKB != null && needKB > sup.freeKB - 16) throw new Error(`Not enough room on WLED for all of them: about ${needKB} KB needed, ${sup.freeKB} KB free. Remove some recordings from WLED, or unstar a few favourites.`);
    for (let k = 0; k < plan.length; k++) {
      const p = plan[k]; const it = job.items[k];
      if (p.liveOnly) { it.state = 'skipped'; it.note = p.liveOnly; continue; }
      const candles = candlesToday(p.s);
      const candleNote = candles != null && candles < 4 ? ` ${candles} candle${candles === 1 ? '' : 's'} lit; send your favourites again after next Sunday to light the next one.` : '';
      if (p.upToDate) { it.state = 'skipped'; it.note = `already on WLED and up to date.${candleNote}`; continue; }
      try {
        let file = p.rec?.file;
        if (!p.fresh) {
          it.state = 'recording';
          const entry = makeRecording({ scene: p.s, pixels: render.pixels, heightM: render.heightM, palettes: render.palettes, seconds: 15, fps: 20, viewerAngle: render.viewerAngle, sceneHash: p.hash });
          file = entry.file;
        }
        it.state = 'uploading';
        const r = await putOnWled(ctx, file, { playlistId, seconds });
        it.state = 'done'; it.note = `${r.status === 'new' ? 'new' : 'updated'} preset ${r.presetId}${r.addedToPlaylist ? ', added to the playlist' : ''}.${candleNote}`;
      } catch (e) { it.state = 'failed'; it.note = e.message; }
    }
  } catch (e) { job.error = e.message; }
  job.running = false; job.done = true;
  return job;
}
