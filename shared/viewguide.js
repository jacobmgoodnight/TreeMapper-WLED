// Where is the camera now, compared with view 1? From a quick scan of the current view, estimate how far
// the tree has been turned, how much closer/farther the camera is, and how the aim has shifted.
// Uses the same conventions as recon.js: positive angle = the side that faced the camera has moved to
// the camera's right.
import { weightedMedian, median, percentile, DEG } from './util.js';

/** Find a saved camera position likely to recover weak LEDs without replacing its good data. */
export function recommendScanView(pixels, scans, minConf) {
  const seen = scans.map((scan) => new Set(
    (scan?.points ?? []).filter((p) => !p.skipped && p.conf >= minConf).map((p) => p.i),
  ));
  // Reconstruction masks are indexed by contributing views, even when a view slot is empty.
  const bits = [];
  let k = 0;
  for (const s of scans) bits.push(s?.points?.length ? 1 << k++ : 0);
  let best = null;
  for (const [view, scan] of scans.entries()) {
    if (!scan?.finishedAt || seen[view].size < 12) continue;
    const angle = scan.angleDeg ?? 0;
    const targets = [];
    let score = 0;
    for (const pixel of pixels) {
      const i = pixel.i;
      const conflict = !!(pixel.glowViews & bits[view]);
      if (!['single', 'interp', 'fixed'].includes(pixel.status) || (seen[view].has(i) && !conflict)) continue;
      const nearby = [-2, -1, 1, 2].filter((d) => seen[view].has(i + d)).length;
      if (!nearby) continue;
      if (pixel.status === 'single' && !scans.some((other, k) => seen[k].has(i) && (pixel.views == null || (pixel.views & bits[k])) &&
        Math.abs(Math.sin(((other?.angleDeg ?? 0) - angle) * DEG)) > 0.35)) continue;
      const region = pixel.height > 2 / 3 ? 'top' : pixel.height < 1 / 3 ? 'bottom' : 'middle';
      targets.push({ i, region, conflict });
      score += nearby;
    }
    if (!targets.length || (best && score <= best.score)) continue;
    const region = ['top', 'middle', 'bottom'].find((part) => targets.filter((p) => p.region === part).length > targets.length * 0.6);
    best = { view, angle, indices: targets.map((p) => p.i), region: region || null, score };
    const conflicts = targets.filter((p) => p.conflict).map((p) => p.i);
    if (conflicts.length) best.conflicts = conflicts;
  }
  if (!best) return null;
  delete best.score;
  return best;
}

const norm = (scan, p) => ({ u: (p.x - scan.w / 2) / scan.h, v: (scan.h - p.y) / scan.h });

/**
 * Rough 3D positions from view 1 alone. The tree's outline at each height gives its radius there, and
 * an LED seen clearly from the front sits on the front of that surface.
 */
export function singleViewModel(scan, { minConf = 0.55 } = {}) {
  const pts = scan.points.filter((p) => p.conf >= minConf);
  if (pts.length < 12) return null;
  const nu = pts.map((p) => norm(scan, p));
  const uc = weightedMedian(nu.map((q) => q.u), pts.map((p) => p.conf));
  const vs = nu.map((q) => q.v);
  const vmin = Math.min(...vs); const vmax = Math.max(...vs);
  const bins = 10; const rows = [];
  for (let k = 0; k < bins; k++) {
    const lo = vmin + ((vmax - vmin) * k) / bins; const hi = lo + (vmax - vmin) / bins;
    const inBin = nu.filter((q) => q.v >= lo && q.v <= hi).map((q) => Math.abs(q.u - uc));
    if (inBin.length >= 4) rows.push({ v: (lo + hi) / 2, r: percentile(inBin, 0.9) });
  }
  let r0 = median(nu.map((q) => Math.abs(q.u - uc))) * 1.5; let r1 = 0;
  if (rows.length >= 3) {
    const n = rows.length; const sv = rows.reduce((a, b) => a + b.v, 0); const sr = rows.reduce((a, b) => a + b.r, 0);
    const svv = rows.reduce((a, b) => a + b.v * b.v, 0); const svr = rows.reduce((a, b) => a + b.v * b.r, 0);
    const den = n * svv - sv * sv;
    if (den > 1e-12) { r1 = (n * svr - sv * sr) / den; r0 = (sr - r1 * sv) / n; }
  }
  const model = new Map();
  pts.forEach((p, k) => {
    const X = nu[k].u - uc;
    const R = Math.max(r0 + r1 * nu[k].v, 1e-3); // outline radius at this height (true radius is solved later)
    model.set(p.i, { X, Y: nu[k].v, R });
  });
  return { model, uc, r0, r1, n: Math.max(...scan.points.map((p) => p.i)) + 1, scan: { w: scan.w, h: scan.h } };
}

/**
 * Angle around the trunk (degrees, 0 = facing the view-1 camera) for every LED: measured for the ones
 * view 1 saw, and for the rest (behind the tree in view 1) estimated along the string between the
 * nearest seen neighbours, going round the back in the direction the string winds.
 */
function chainAngles(base, kappa) {
  const n = base.n;
  const phi = new Float64Array(n).fill(NaN);
  for (const [i, m] of base.model) {
    const s = Math.max(-1, Math.min(1, m.X / (kappa * m.R)));
    phi[i] = Math.asin(s) / DEG;
  }
  const seen = [];
  for (let i = 0; i < n; i++) if (!Number.isNaN(phi[i])) seen.push(i);
  if (seen.length < 6) return phi;
  // winding direction: how the angle changes between close neighbours that were both seen
  const slopes = [];
  for (let k = 0; k + 1 < seen.length; k++) {
    const g = seen[k + 1] - seen[k];
    if (g <= 2) slopes.push((phi[seen[k + 1]] - phi[seen[k]]) / g);
  }
  const dir = median(slopes) >= 0 ? 1 : -1;
  const out = Float64Array.from(phi);
  for (let k = 0; k + 1 < seen.length; k++) {
    const i0 = seen[k]; const i1 = seen[k + 1];
    const g = i1 - i0;
    if (g < 2) continue;
    let d = (phi[i1] - phi[i0]) * dir;
    // a run of hidden LEDs went round the back: add a turn in the winding direction
    if (g > 3 || d < -20) d = ((d % 360) + 360) % 360;
    for (let j = 1; j < g; j++) out[i0 + j] = phi[i0] + (dir * d * j) / g;
  }
  return out;
}

/** Height (view-1 units) and outline radius for an LED from where it appears in the current view. */
function radiusAt(base, Y) { return Math.max(1e-3, base.r0 + base.r1 * Y);
}

/**
 * Compare the current view with view 1. Returns { angleDeg, scale, aimDxPx, aimDyPx, matched, rmsPx }
 * or null when too few LEDs were seen in both.
 */
export function estimateView(base, scan, { minConf = 0.45 } = {}) {
  if (!base) return null;
  const obs = [];
  for (const p of scan.points) {
    if (p.conf < minConf) continue;
    const m = base.model.get(p.i);
    if (!m) continue;
    obs.push({ ...m, ...norm(scan, p) });
  }
  if (obs.length < 10) return { matched: obs.length };
  // vertical: v = a*Y + d gives the distance ratio (a) and vertical shift (d); turning does not change it
  const n = obs.length;
  const sY = obs.reduce((s, o) => s + o.Y, 0); const sV = obs.reduce((s, o) => s + o.v, 0);
  const sYY = obs.reduce((s, o) => s + o.Y * o.Y, 0); const sYV = obs.reduce((s, o) => s + o.Y * o.v, 0);
  const den = n * sYY - sY * sY;
  const a = den > 1e-12 ? (n * sYV - sY * sV) / den : 1;
  const d = (sV - a * sY) / n;
  // Each LED sits at radius kappa*R (R = outline radius at its height) and angle phi around the trunk.
  // In the current view it should appear at kappa*R*sin(phi + t). phi comes from view 1, measured or
  // estimated along the string (chainAngles), so every LED seen now counts, not only the few seen in
  // both views. The outline overestimates the radius of LEDs inside the branches, so kappa is solved
  // together with the turn t; without it turns come out too small.
  const all = [];
  for (const p of scan.points) {
    if (p.conf < minConf || p.i >= base.n) continue;
    const q = norm(scan, p);
    all.push({ i: p.i, u: q.u, Y: (q.v - d) / a });
  }
  const phiCache = new Map();
  const cost = (t, kappa) => {
    const key = kappa.toFixed(4);
    if (!phiCache.has(key)) phiCache.set(key, chainAngles(base, kappa));
    const phi = phiCache.get(key);
    const res = []; let behind = 0; let used = 0;
    for (const o of all) {
      const ph = phi[o.i];
      if (Number.isNaN(ph)) continue;
      const r = kappa * radiusAt(base, o.Y);
      const ang = (ph + t) * DEG;
      res.push(o.u - a * r * Math.sin(ang));
      used++;
      if (Math.cos(ang) < -0.2) behind++; // an LED seen clearly now should face the camera now
    }
    if (used < 10) return { e: Infinity, off: 0 };
    const off = median(res);
    return { e: median(res.map((x) => Math.abs(x - off))) * (1 + behind / used), off, used };
  };
  let best = { t: 0, kappa: 1, e: Infinity, off: 0 };
  for (let kappa = 0.6; kappa <= 1.15; kappa += 0.05) {
    for (let t = -180; t < 180; t += 3) { const c = cost(t, kappa); if (c.e < best.e) best = { t, kappa, ...c }; }
  }
  for (let kappa = best.kappa - 0.05; kappa <= best.kappa + 0.05; kappa += 0.0125) {
    for (let t = best.t - 3; t <= best.t + 3; t += 0.25) { const c = cost(t, kappa); if (c.e < best.e) best = { t, kappa, ...c }; }
  }
  let angle = best.t;
  if (angle <= -180) angle += 360;
  return {
    angleDeg: +angle.toFixed(1),
    scale: +a.toFixed(3), // > 1: the tree looks bigger than in view 1 (camera closer)
    aimDxPx: Math.round((best.off - base.uc) * scan.h), // + : the trunk is further right in the picture than in view 1
    aimDyPx: Math.round(-d * scan.h), // + : the tree sits lower in the picture than in view 1
    matched: n,
    rmsPx: +(best.e * 1.4826 * scan.h).toFixed(1),
  };
}

/** Plain-language advice. target: the angle this view should be at. turn: 'right' | 'left'. */
/**
 * Did anything change since `prev` was scanned? True when most LEDs seen in both are within a few pixels
 * of where they were (the tree was not turned and the camera did not move). Reliable, unlike the angle.
 */
export function sameAsView(prev, points, minConf = 0.35) {
  if (!prev?.points?.length || !points?.length) return false;
  const old = new Map(prev.points.filter((p) => p.conf >= minConf && !p.skipped).map((p) => [p.i, p]));
  const d = [];
  for (const p of points) { const q = old.get(p.i); if (q && p.conf >= minConf) d.push(Math.hypot(p.x - q.x, p.y - q.y)); }
  if (d.length < 12) return false;
  d.sort((a, b) => a - b);
  const tol = Math.max(3, 0.01 * (prev.h || 480));
  return d[Math.floor(d.length / 2)] < tol && d.filter((x) => x < tol * 2).length >= d.length * 0.7;
}

export function adviseView(est, targetDeg, { turn = 'right', meterDeg = null } = {}) {
  if (!est || est.angleDeg === undefined) return { ok: false, lines: [`Only ${est?.matched ?? 0} LEDs could be matched with view 1 — check that the whole tree is in the picture.`] };
  const lines = [];
  const wrapd = (d) => { while (d > 180) d -= 360; while (d <= -180) d += 360; return d; };
  let angleOk;
  let wrongWay = false;
  let diff;
  if (meterDeg !== null && meterDeg !== undefined && Number.isFinite(meterDeg)) {
    // the turn meter (phone gyro) is accurate to a degree or two: use it for the angle
    diff = wrapd(targetDeg - meterDeg);
    angleOk = Math.abs(diff) <= 3;
    const more = turn === 'left' ? diff < 0 : diff > 0;
    lines.push(angleOk
      ? `Turn meter: ${Math.abs(Math.round(meterDeg))}° (target ${Math.abs(Math.round(targetDeg))}°). Good.`
      : `Turn meter: ${Math.abs(Math.round(meterDeg))}°, target ${Math.abs(Math.round(targetDeg))}°: turn about ${Math.round(Math.abs(diff))}° ${more ? 'further' : 'back'}.`);
  } else {
    // From the LEDs alone (two views) the angle can only be guessed from the tree's shape: on real trees
    // that is too rough to judge a turn by. Only flag gross mistakes: not turned, or turned the wrong way.
    diff = wrapd(targetDeg - est.angleDeg);
    const turned = Math.abs(est.angleDeg);
    wrongWay = Math.sign(est.angleDeg) !== Math.sign(targetDeg) && turned > 35 && Math.abs(targetDeg) < 150 && (est.matched ?? 0) >= 25;
    const notTurned = (est.still === true);
    angleOk = !wrongWay && !notTurned;
    if (notTurned) lines.push('The LEDs are exactly where they were in the previous view: the tree has not been turned yet.');
    else if (wrongWay) lines.push(`The tree seems to have been turned the other way (the side that faced the camera went to its ${est.angleDeg > 0 ? 'right' : 'left'}). Check the direction, then check again.`);
    else lines.push('The tree has been turned. The LEDs can\'t measure exactly how far, so use the turn meter or the marks on the angle ring for the angle.');
  }
  const distOk = est.scale > 0.94 && est.scale < 1.06;
  if (!distOk) lines.push(est.scale > 1 ? `The camera is about ${Math.round((est.scale - 1) * 100)}% closer than for view 1 — move it back a little.` : `The camera is about ${Math.round((1 - est.scale) * 100)}% farther than for view 1 — move it a little closer.`);
  const aimOk = Math.abs(est.aimDxPx) < 25 && Math.abs(est.aimDyPx) < 25;
  if (!aimOk) {
    if (Math.abs(est.aimDxPx) >= 25) lines.push(`The trunk is ${Math.abs(est.aimDxPx)} px ${est.aimDxPx > 0 ? 'right' : 'left'} of where it was — pan the camera slightly ${est.aimDxPx > 0 ? 'right' : 'left'}.`);
    if (Math.abs(est.aimDyPx) >= 25) lines.push(`The tree sits ${Math.abs(est.aimDyPx)} px ${est.aimDyPx > 0 ? 'lower' : 'higher'} in the picture — tilt the camera slightly ${est.aimDyPx > 0 ? 'down' : 'up'}.`);
  }
  lines.push(distOk && aimOk ? 'Distance and aim match view 1.' : 'Small differences in distance and aim are corrected automatically.');
  return { ok: angleOk, angleOk, wrongWay, distOk, aimOk, diffDeg: Math.round(diff), lines };
}
