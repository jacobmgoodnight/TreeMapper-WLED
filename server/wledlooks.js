// WLED versions of the favourite 3D scenes: WLED's own effects run through the tree's maps, saved as
// presets ("TM …") and added to a playlist the user already has. WLED cannot run the 3D engine's effects
// itself; these are the closest it gets, and they keep running with the computer off.
//
// Adding a map preset to an existing playlist has one catch: a map stays active until a preset changes
// it, so the user's own presets that come next would run through it. Every one of the user's presets
// without a "ledmap" key therefore gets "ledmap":0 (no map); their look is otherwise unchanged.
// Everything happens as one whole-file presets.json write (see presets.js for why), with a backup.
import { parsePresets, usedIds, pickFreeIds, layoutSegments, scanEntries, appendEntries, replacePresetsFile, deviceOf } from './presets.js';
import { snapshot, restore, stopPlaylist } from './wledstate.js';
import * as store from './store.js';
import { sleep } from './wled.js';

const BLACK = [0, 0, 0]; const AMBER = [255, 160, 0];
/** Tuned on a real 373-LED tree by reading WLED's own output back through the maps (Dec 2026). */
export const LOOKS = [
  { key: 'wheel', n: 'TM Colour wheel', layout: 'L2', fx: 'Rainbow', sx: 80, ix: 128, pal: 'Default', col: [AMBER, BLACK, BLACK], like: 'Spinning colour wheel' },
  { key: 'spiral', n: 'TM Spiral chase', layout: 'L3', fx: 'Running', sx: 110, ix: 24, pal: 'Rainbow', col: [AMBER, BLACK, BLACK], like: 'Spiral chase' },
  { key: 'rings', n: 'TM Rising rings', layout: 'L1', fx: 'Running', sx: 70, ix: 8, pal: 'Rainbow', col: [AMBER, BLACK, BLACK], like: 'Rising rings' },
  // ix 16 makes one stripe per turn of the 6-turn spiral, so the stripes join up round the tree
  { key: 'candy', n: 'TM Candy cane', layout: 'L3', fx: 'Running', sx: 60, ix: 16, pal: 'Default', col: [[255, 0, 0], [255, 255, 255], BLACK], like: 'Barber pole' },
  { key: 'bursts', n: 'TM Starbursts', layout: 'L1', fx: 'Fireworks Starburst', sx: 150, ix: 160, pal: 'Rainbow', col: [AMBER, BLACK, BLACK], like: 'Expanding spheres / Fireworks' },
  { key: 'scanner', n: 'TM Scanner', layout: 'L1', fx: 'Scan', sx: 90, ix: 60, pal: 'Rainbow', col: [AMBER, BLACK, BLACK], like: 'Sweeping planes' },
  { key: 'lighthouse', n: 'TM Lighthouse', layout: 'L2', fx: 'Lighthouse', sx: 200, ix: 235, pal: 'Rainbow', col: [AMBER, BLACK, BLACK], like: 'Rotating cones / Lighthouse' },
];

const sortKeys = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])])) : Array.isArray(o) ? o.map(sortKeys) : o);

/**
 * Pure: the new presets.json text and what changes. Writes nothing.
 * { text, effects: [names], palettes: [names], info, layouts: [{id, slot}], playlistId, keys, seconds, startId }
 */
export function planLooks({ text, effects, palettes, info, layouts, playlistId, keys, seconds = 35, startId = 40 }) {
  const before = parsePresets(text);
  if (before === null) throw new Error('presets.json on the controller is not valid JSON; nothing was planned.');
  const pl = before[playlistId]?.playlist;
  if (!pl || !Array.isArray(pl.ps)) throw new Error(`Preset ${playlistId} is not a playlist.`);
  const chosen = LOOKS.filter((l) => !keys || keys.includes(l.key));
  const problems = [];
  const byName = new Map(usedIds(before).map((id) => [String(before[id].n || ''), id]));
  const missing = chosen.filter((l) => !byName.has(l.n));
  const ids = pickFreeIds(before, startId, missing.length);
  if (ids.length < missing.length) throw new Error(`Not enough unused preset ids from ${startId} upward.`);
  const entries = [];
  const looks = chosen.map((l) => {
    if (byName.has(l.n)) return { ...l, id: byName.get(l.n), status: 'reused' };
    const id = ids[entries.length];
    const layout = layouts.find((x) => x.id === l.layout);
    if (!layout?.slot) problems.push(`${l.n}: the ${l.layout} map has not been generated.`);
    const fx = effects.indexOf(l.fx); const pal = palettes.indexOf(l.pal);
    if (fx < 0) problems.push(`${l.n}: this WLED has no "${l.fx}" effect.`);
    const json = { n: l.n, mainseg: 0, ledmap: layout?.slot ?? 0, seg: layoutSegments({ kind: '1d' }, info, { fx: Math.max(0, fx), sx: l.sx, ix: l.ix, pal: Math.max(0, pal), col: l.col }) };
    entries.push({ id, json });
    return { ...l, id, status: 'new' };
  });
  const toAdd = looks.filter((l) => !pl.ps.includes(l.id));
  // playlists are left alone: the presets they load set the map themselves
  const noMap = usedIds(before).filter((id) => !String(before[id].n || '').startsWith('TM ') && !('ledmap' in before[id]) && !before[id].playlist);

  // text edits, back to front so the offsets stay valid
  const spans = scanEntries(text);
  const valueStart = (id) => { const s = spans.find((x) => x.id === String(id)); return { s, v: text.indexOf('{', s.start + String(id).length + 2) }; };
  const pid = Number(playlistId);
  const rewritePl = toAdd.length > 0; // the playlist entry is then rewritten whole
  const edits = noMap.filter((id) => !(rewritePl && id === pid)).map((id) => ({ pos: valueStart(id).v + 1, del: 0, ins: '"ledmap":0,' }));
  if (rewritePl) {
    const after = structuredClone(noMap.includes(pid) ? { ledmap: 0, ...before[pid] } : before[pid]);
    const { dur, transition: tr } = after.playlist;
    for (const l of toAdd) {
      after.playlist.ps.push(l.id);
      if (Array.isArray(dur)) dur.push(Math.round(seconds * 10));
      if (Array.isArray(tr)) tr.push(tr[0] ?? 7);
    }
    const { s, v } = valueStart(pid);
    edits.push({ pos: v, del: s.end + 1 - v, ins: JSON.stringify(after) });
  }
  edits.sort((a, b) => b.pos - a.pos);
  let out = text;
  for (const e of edits) out = out.slice(0, e.pos) + e.ins + out.slice(e.pos + e.del);
  if (entries.length) out = appendEntries(out, entries);

  // check: only the intended presets differ
  const after = JSON.parse(out);
  for (const id of Object.keys(before)) {
    if (Number(id) === pid) continue;
    const want = noMap.includes(Number(id)) ? { ledmap: 0, ...before[id] } : before[id];
    if (JSON.stringify(sortKeys(after[id])) !== JSON.stringify(sortKeys(want))) problems.push(`preset ${id} would change unexpectedly`);
  }
  const p1 = after[pid].playlist;
  if (JSON.stringify(p1.ps.slice(0, pl.ps.length)) !== JSON.stringify(pl.ps)) problems.push('the playlist order would change');
  const { playlist: a1, ledmap: m1, ...restAfter } = after[pid];
  const { playlist: a0, ledmap: m0, ...restBefore } = before[pid];
  if (JSON.stringify(sortKeys(restAfter)) !== JSON.stringify(sortKeys(restBefore)) || (m1 ?? null) !== (noMap.includes(pid) ? 0 : m0 ?? null)) problems.push('the playlist preset would change beyond its list');
  return {
    out, problems, playlistId, playlistName: before[playlistId].n || `Preset ${playlistId}`,
    looks: looks.map(({ key, n, id, status, like }) => ({ key, n, id, status, like, inPlaylist: pl.ps.includes(id) })),
    added: toAdd.map((l) => ({ id: l.id, n: l.n })),
    noMap: noMap.map((id) => ({ id, n: before[id].n || `Preset ${id}` })),
    changes: entries.length + toAdd.length + noMap.length,
  };
}

async function deviceInputs(ctx) {
  const { wled } = ctx;
  const [text, effects, palettes, info] = await Promise.all([wled.readFile('presets.json'), wled.effects(), wled.paletteNames(), wled.info()]);
  const layouts = (store.readJson('layouts.json', null)?.layouts || []).map((l) => ({ id: l.id, slot: l.slot }));
  return { text: text ?? '{"0":{}}', effects, palettes, info, layouts };
}

/** What the WLED tab needs: the looks, the playlists on the controller, which looks are there already. */
export async function looksStatus(ctx) {
  const text = await ctx.wled.readFile('presets.json');
  const presets = parsePresets(text) || {};
  const names = new Set(usedIds(presets).map((id) => presets[id].n));
  const playlists = usedIds(presets).filter((id) => presets[id].playlist).map((id) => ({ id, n: presets[id].n || `Preset ${id}`, items: presets[id].playlist.ps?.length ?? 0 }));
  return { looks: LOOKS.map(({ key, n, like, layout }) => ({ key, n, like, layout, onController: names.has(n) })), playlists };
}

export async function planOnDevice(ctx, opts) {
  const plan = planLooks({ ...(await deviceInputs(ctx)), ...opts });
  const { out, ...summary } = plan;
  return summary;
}

/** Re-plans against the controller's current file, then writes it as one verified file. */
export async function applyOnDevice(ctx, opts, log = () => {}) {
  const inputs = await deviceInputs(ctx);
  const plan = planLooks({ ...inputs, ...opts });
  if (plan.problems.length) throw new Error(`Nothing written: ${plan.problems[0]}`);
  if (!plan.changes) return { ok: true, nothingToDo: true, ...plan, out: undefined };
  const { wled } = ctx;
  const backup = store.backup('presets.json', inputs.text, deviceOf(ctx));
  log(`Backed up presets.json to data/${backup}`);
  const snap = await snapshot(wled);
  try {
    await stopPlaylist(wled, snap.state);
    await sleep(250);
    await replacePresetsFile(ctx, plan.out, inputs.text, log);
  } finally {
    await restore(wled, snap);
  }
  const back = await wled.readFile('presets.json');
  const record = store.readJson('xmas-additions.json', null);
  const history = Array.isArray(record?.history) ? record.history : record ? [record] : [];
  history.push({ at: new Date().toISOString(), playlist: plan.playlistId, added: plan.added.map((a) => a.id), ledmap0: plan.noMap.map((p) => p.id), backup });
  store.writeJson('xmas-additions.json', { history });
  const { out, ...summary } = plan;
  return { ok: back === out, backup, ...summary };
}
