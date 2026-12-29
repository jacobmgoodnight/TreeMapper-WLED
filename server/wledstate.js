// Take over the strip for a test/scan/stream and hand it back exactly as it was.
import { sleep } from './wled.js';

/** Remember what WLED is doing right now. */
export async function snapshot(wled) {
  const state = await wled.state();
  return { state, at: Date.now() };
}

/**
 * A running playlist keeps loading presets on its timer and would trample a test, a scan or a layer
 * setup. An empty playlist object unloads it without touching anything else; restore() loads it again.
 */
export async function stopPlaylist(wled, state) {
  if (!(state?.pl > 0)) return false;
  await wled.setState({ playlist: { ps: [] } });
  return true;
}

/** Segment list that leaves one plain full-length segment 0 and deletes every other segment. */
export function soloSegment(info, state, over = {}) {
  const m = info.leds?.matrix;
  const full = m ? { start: 0, stop: m.w, startY: 0, stopY: m.h } : { start: 0, stop: info.leds.count };
  const seg0 = {
    id: 0, ...full, grp: 1, spc: 0, of: 0, on: true, frz: false, bri: 255, fx: 0, sx: 128, ix: 128, pal: 0,
    col: [[0, 0, 0], [0, 0, 0], [0, 0, 0]], sel: true, rev: false, mi: false, m12: 0, ...over,
  };
  if (state.seg?.[0] && 'bm' in state.seg[0]) seg0.bm = over.bm ?? 0;
  const others = (state.seg || []).filter((s) => s.id !== 0).map((s) => ({ id: s.id, stop: 0 }));
  return [seg0, ...others];
}

/** Put WLED back. Presets/playlists are re-applied by id, anything else by replaying the saved state. */
export async function restore(wled, snap, { extraSegIds = [] } = {}) {
  if (!snap?.state) return { ok: false, reason: 'nothing saved' };
  const s = snap.state;
  try {
    await wled.setState({ live: false }).catch(() => {});
    if ((s.ledmap ?? 0) !== undefined) await wled.setState({ ledmap: s.ledmap ?? 0 });
    const now = await wled.state();
    const keep = new Set((s.seg || []).map((g) => g.id));
    const drop = [...new Set([...(now.seg || []).map((g) => g.id), ...extraSegIds])].filter((id) => !keep.has(id)).map((id) => ({ id, stop: 0 }));
    const segs = (s.seg || []).map((g) => { const c = { ...g }; delete c.len; return c; });
    await wled.setState({ on: s.on, bri: s.bri, transition: s.transition, mainseg: s.mainseg, lor: s.lor ?? 0, seg: [...segs, ...drop] });
    // A playlist preset usually carries "on":true. Re-apply the saved power state right after loading
    // it, without a fade, so a tree that was off stays off.
    if (s.pl > 0) { await wled.setState({ ps: s.pl }); await sleep(120); await wled.setState({ on: s.on, bri: s.bri, tt: 0 }); }
    else if (s.ps > 0) { await wled.setState({ ps: s.ps }); await sleep(120); await wled.setState({ on: s.on, bri: s.bri, tt: 0 }); }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}
