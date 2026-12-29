// 3D reconstruction of pixel positions from 2+ camera views of a tree turned about its vertical axis.
//
// Geometry (orthographic approximation):
//   tree frame: X right, Y up, Z toward the camera of view 0, origin on the trunk axis.
//   view k sees the tree turned by angle t_k:   u = a_k (X cos t_k + Z sin t_k) + u0_k
//                                               v = a_k  Y                      + b_k
//   depth toward the camera in view k:          d = -X sin t_k + Z cos t_k
//   t_k > 0 means the side facing the camera moved to the camera's RIGHT.
// Unknowns: X,Y,Z per pixel, plus per-view scale a_k and offsets u0_k, b_k (so the phone does not
// have to be perfectly re-aimed). Solved by alternating confidence-weighted least squares with
// robust re-weighting, then gaps are filled along the chain and outliers are flagged and fixed.
import { median, weightedMedian, clamp, DEG, mod } from './util.js';

export const STATUS = { TRI: 'tri', SINGLE: 'single', INTERP: 'interp', FIXED: 'fixed', MANUAL: 'manual' };

/** Angle of each view in degrees. turn: 'right' (front moves to camera's right) or 'left'. */
export function viewAngles(count, turn = 'right') {
  const s = turn === 'left' ? -1 : 1;
  return Array.from({ length: count }, (_, k) => (s * k * 360) / count);
}

function solveLinear(A, b) {
  // Gaussian elimination with partial pivoting; A is n x n (array of arrays), b length n.
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-12) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

function toCyl(x, y, z) {
  return { r: Math.hypot(x, z), a: Math.atan2(x, z), y };
}

/** Interpolate between two points along the tree surface (angle by the short way round). */
function interpCyl(p, q, t) {
  const A = toCyl(p[0], p[1], p[2]);
  const B = toCyl(q[0], q[1], q[2]);
  let da = B.a - A.a;
  while (da > Math.PI) da -= 2 * Math.PI;
  while (da < -Math.PI) da += 2 * Math.PI;
  const a = A.a + da * t;
  const r = A.r + (B.r - A.r) * t;
  return [r * Math.sin(a), A.y + (B.y - A.y) * t, r * Math.cos(a)];
}

const dist3 = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);

/**
 * Which detections agree on height. The views are first lined up with each other (vertical scale and
 * offset: the phone is never re-aimed exactly), then per pixel the largest group of views whose heights
 * lie within ±tol of their mean is kept (ties: more confidence). A pixel whose views all disagree keeps
 * none (it is filled in along the string).
 * Tolerance: tolFrac × the tree's height in the picture (at least minTol), plus persp × the distance from
 * the middle of the tree: perspective makes the near side of the tree look taller than the far side, so
 * views legitimately disagree more towards the top and bottom of the picture.
 * V[k][i], W[k][i]: heights (any linear unit) and weights (> 0 = detected), n pixels.
 * Returns { keep: [K][n] booleans, dropped: [{ i, view, dev }], perView: dropped per view, tol (at the middle) }.
 */
export function heightAgreement(V, W, n, { tolFrac = 0.06, minTol = 0, persp = 0.04, iterations = 4 } = {}) {
  const K = V.length;
  const A = new Float64Array(K).fill(1); const B = new Float64Array(K);
  const spans = []; const mids = [];
  for (let k = 0; k < K; k++) {
    const ys = [];
    for (let i = 0; i < n; i++) if (W[k][i] > 0) ys.push(V[k][i]);
    if (ys.length < 8) continue;
    ys.sort((p, q) => p - q);
    const lo = ys[Math.floor(0.05 * (ys.length - 1))]; const hi = ys[Math.floor(0.95 * (ys.length - 1))];
    spans.push(hi - lo);
    if (k === 0) mids.push((lo + hi) / 2);
  }
  const tol = Math.max(minTol, tolFrac * (spans.length ? median(spans) : 1));
  const mid = mids.length ? mids[0] : 0.5; // in view 0's units, which is the aligned frame (gauge)
  const tolAt = (y) => tol + persp * Math.abs(y - mid);
  const ref = new Float64Array(n); const hasRef = new Uint8Array(n);
  const keep = W.map((w) => Array.from(w, (x) => x > 0));
  const at = (k, i) => A[k] * V[k][i] + B[k];
  const fitViews = (use) => {
    for (let k = 0; k < K; k++) {
      let sw = 0; let sx = 0; let sy = 0; let sxx = 0; let sxy = 0;
      for (let i = 0; i < n; i++) {
        if (!hasRef[i] || !use(k, i)) continue;
        const x = V[k][i]; const y = ref[i];
        sw++; sx += x; sy += y; sxx += x * x; sxy += x * y;
      }
      const den = sw * sxx - sx * sx;
      if (sw < 8 || !(den > 0)) continue;
      const slope = (sw * sxy - sx * sy) / den;
      if (slope > 0.5 && slope < 2) { A[k] = slope; B[k] = (sy - slope * sx) / sw; }
    }
    const a0 = A[0]; const b0 = B[0]; // gauge: the first view keeps its own scale
    for (let k = 0; k < K; k++) { A[k] /= a0; B[k] = (B[k] - b0) / a0; }
  };
  // 1) line the views up against the per-pixel median (robust: most detections are right)
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      const ys = [];
      for (let k = 0; k < K; k++) if (W[k][i] > 0) ys.push(at(k, i));
      hasRef[i] = ys.length >= 2 ? 1 : 0;
      if (hasRef[i]) ref[i] = median(ys);
    }
    fitViews((k, i) => W[k][i] > 0 && (!pass || Math.abs(at(k, i) - ref[i]) < 4 * tolAt(ref[i])));
  }
  // 2) per pixel the largest agreeing group, then line the views up again on what was kept
  for (let it = 0; it < iterations; it++) {
    for (let i = 0; i < n; i++) {
      const obs = [];
      for (let k = 0; k < K; k++) if (W[k][i] > 0) obs.push({ k, y: at(k, i), c: W[k][i] });
      for (const o of obs) keep[o.k][i] = true;
      hasRef[i] = 0;
      if (obs.length < 2) continue;
      obs.sort((p, q) => p.y - q.y);
      let best = null;
      for (let s = 0; s < obs.length; s++) {
        let e = s; let sc = obs[s].c;
        while (e + 1 < obs.length && obs[e + 1].y - obs[s].y <= 2 * tolAt(obs[s].y)) { e++; sc += obs[e].c; }
        const score = (e - s + 1) * 10 + sc;
        if (!best || score > best.score) best = { s, e, score };
      }
      if (best.e === best.s) { for (const o of obs) keep[o.k][i] = false; continue; } // no two views agree
      let m = 0;
      for (let j = best.s; j <= best.e; j++) m += obs[j].y;
      m /= best.e - best.s + 1;
      ref[i] = m; hasRef[i] = 1;
      for (const o of obs) keep[o.k][i] = Math.abs(o.y - m) <= tolAt(m);
    }
    fitViews((k, i) => keep[k][i]);
  }
  const dropped = []; const perView = new Array(K).fill(0);
  for (let k = 0; k < K; k++) {
    for (let i = 0; i < n; i++) {
      if (!(W[k][i] > 0) || keep[k][i]) continue;
      dropped.push({ i, view: k, dev: hasRef[i] ? +(at(k, i) - ref[i]).toFixed(4) : null });
      perView[k]++;
    }
  }
  return { keep, dropped, perView, tol };
}

/**
 * views: [{ angleDeg, w, h, points: [{ i, x, y, conf }] }]   (x,y in image pixels, y down)
 * opts:  { n, heightM, minConf, handedness: 'auto'|'keep'|'flip', perViewScale, outlierK, iterations }
 */
export function reconstruct(views, opts = {}) {
  const usable = views.filter((v) => v && Array.isArray(v.points) && v.points.length);
  if (usable.length < 2) throw new Error('Reconstruction needs at least 2 scanned views.');
  const K = usable.length;
  const n = opts.n ?? Math.max(...usable.flatMap((v) => v.points.map((p) => p.i))) + 1;
  const minConf = opts.minConf ?? 0.25;
  const heightM = opts.heightM ?? 1.8;
  const outlierK = opts.outlierK ?? 3;
  const iterations = opts.iterations ?? 14;
  const perViewScale = opts.perViewScale !== false;

  const U = []; const V = []; const W = []; const C = []; const S = [];
  for (const view of usable) {
    const ih = view.h || 1;
    const iw = view.w || 1;
    const u = new Float64Array(n); const v = new Float64Array(n); const w = new Float64Array(n);
    for (const p of view.points) {
      if (p.i < 0 || p.i >= n || !(p.conf >= minConf)) continue;
      u[p.i] = (p.x - iw / 2) / ih;
      v[p.i] = (ih - p.y) / ih;
      w[p.i] = p.conf;
    }
    U.push(u); V.push(v); W.push(w);
    C.push(Math.cos(view.angleDeg * DEG)); S.push(Math.sin(view.angleDeg * DEG));
  }
  // Glows: a pixel hidden behind the tree often lights up a branch or a neighbouring bulb, which is
  // then detected at the wrong place. Height does not depend on the view angles, so these are found
  // before anything is solved (and cannot be confused by wrong angles): per pixel, only the largest
  // group of views that agree on its height is used.
  let heightCheck = null;
  const glowMask = new Uint8Array(n);
  if (K >= 3 && opts.heightCheck !== false) {
    // Loose on purpose (about 6% of the tree's height, more towards the top and bottom): real trees
    // disagree by 10-30 px between views anyway (branches shift as the tree is turned, perspective),
    // and dropping those costs more than it gains. Only gross glows go; the solve handles the rest.
    heightCheck = heightAgreement(V, W, n, { tolFrac: opts.heightTolFrac ?? 0.06, minTol: 4 / (usable[0].h || 400), persp: opts.heightPersp ?? 0.04 });
    for (const d of heightCheck.dropped) { W[d.view][d.i] = 0; glowMask[d.i] |= 1 << d.view; }
  }
  const W0 = W.map((w) => Float64Array.from(w)); // original weights, before views are dropped

  const a = new Float64Array(K).fill(1);
  const b = new Float64Array(K);
  const u0 = new Float64Array(K);
  const RW = W.map(() => new Float64Array(n).fill(1));
  // Where the trunk axis sits in each image: the lit pixels a camera sees are symmetric about it.
  const axisU = new Float64Array(K);
  for (let k = 0; k < K; k++) {
    const us = []; const ws = [];
    for (let i = 0; i < n; i++) if (W[k][i] > 0) { us.push(U[k][i]); ws.push(W[k][i]); }
    const sorted = [...us].sort((p, q) => p - q);
    const lo = sorted[Math.floor(sorted.length * 0.03)] ?? 0;
    const hi = sorted[Math.ceil(sorted.length * 0.97) - 1] ?? 0;
    axisU[k] = 0.5 * weightedMedian(us, ws) + 0.25 * (lo + hi);
    u0[k] = axisU[k];
  }

  const X = new Float64Array(n); const Y = new Float64Array(n); const Z = new Float64Array(n);
  const ok = new Uint8Array(n); // triangulated from 2+ views
  const nv = new Uint8Array(n);
  // sensitivities dX/du0_k, dZ/du0_k per pixel, used by the chain refinement
  const SX = Array.from({ length: K }, () => new Float64Array(n));
  const SZ = Array.from({ length: K }, () => new Float64Array(n));

  function solvePixels() {
    for (let i = 0; i < n; i++) {
      let sxx = 0; let sxz = 0; let szz = 0; let bx = 0; let bz = 0; let sw = 0; let sy = 0; let cnt = 0;
      for (let k = 0; k < K; k++) {
        const w = W[k][i] * RW[k][i];
        if (w <= 0) continue;
        const uu = (U[k][i] - u0[k]) / a[k];
        sxx += w * C[k] * C[k]; sxz += w * C[k] * S[k]; szz += w * S[k] * S[k];
        bx += w * C[k] * uu; bz += w * S[k] * uu;
        sy += (w * (V[k][i] - b[k])) / a[k]; sw += w; cnt++;
      }
      nv[i] = cnt;
      ok[i] = 0;
      if (!cnt) continue;
      Y[i] = sy / sw;
      const det = sxx * szz - sxz * sxz;
      if (cnt >= 2 && det > 0.02 * sw * sw) {
        X[i] = (szz * bx - sxz * bz) / det;
        Z[i] = (sxx * bz - sxz * bx) / det;
        ok[i] = 1;
        for (let k = 0; k < K; k++) {
          const w = W[k][i] * RW[k][i];
          if (w <= 0) { SX[k][i] = 0; SZ[k][i] = 0; continue; }
          SX[k][i] = (-(szz * C[k] - sxz * S[k]) * w) / det / a[k];
          SZ[k][i] = (-(sxx * S[k] - sxz * C[k]) * w) / det / a[k];
        }
      }
    }
  }

  // The two free translations of the solution are fixed by putting the origin where the per-view
  // axis estimates intersect (least squares for 3+ views), not at the centroid of whichever
  // pixels happened to be triangulated.
  function centerGauge() {
    let sxx = 0; let sxz = 0; let szz = 0; let bx = 0; let bz = 0;
    for (let k = 0; k < K; k++) {
      const r = (u0[k] - axisU[k]) / a[k];
      sxx += C[k] * C[k]; sxz += C[k] * S[k]; szz += S[k] * S[k]; bx += C[k] * r; bz += S[k] * r;
    }
    const det = sxx * szz - sxz * sxz;
    if (Math.abs(det) < 1e-9) return;
    const dx = (szz * bx - sxz * bz) / det;
    const dz = (sxx * bz - sxz * bx) / det;
    // u = a (X c + Z s) + u0: moving the origin by (-dx,-dz) shifts every pixel by (+dx,+dz)
    for (let i = 0; i < n; i++) if (ok[i]) { X[i] += dx; Z[i] += dz; }
    for (let k = 0; k < K; k++) u0[k] -= a[k] * (dx * C[k] + dz * S[k]);
  }

  function refineOffsetsFromResiduals() {
    for (let k = 0; k < K; k++) {
      let num = 0; let den = 0;
      for (let i = 0; i < n; i++) {
        const w = W[k][i] * RW[k][i];
        if (!ok[i] || w <= 0 || nv[i] < 3) continue;
        num += w * (U[k][i] - a[k] * (X[i] * C[k] + Z[i] * S[k]));
        den += w;
      }
      if (den > 0) u0[k] = u0[k] * 0.3 + (num / den) * 0.7;
    }
  }

  // Pixels that are neighbours on the string must be neighbours in space. When different pixel
  // groups were triangulated from different view pairs, this pins down the relative view offsets.
  function refineOffsetsFromChain() {
    const pairs = [];
    const d = [];
    for (let i = 0; i + 1 < n; i++) {
      if (!ok[i] || !ok[i + 1]) continue;
      pairs.push(i);
      d.push(Math.hypot(X[i] - X[i + 1], Z[i] - Z[i + 1]));
    }
    if (pairs.length < 12) return;
    const cap = 3 * median(d) + 1e-9;
    const A = Array.from({ length: K }, () => new Array(K).fill(0));
    const rhs = new Array(K).fill(0);
    for (let p = 0; p < pairs.length; p++) {
      if (d[p] > cap) continue;
      const i = pairs[p];
      const dx = X[i] - X[i + 1];
      const dz = Z[i] - Z[i + 1];
      for (let k = 0; k < K; k++) {
        const gxk = SX[k][i] - SX[k][i + 1];
        const gzk = SZ[k][i] - SZ[k][i + 1];
        rhs[k] -= gxk * dx + gzk * dz;
        for (let m = 0; m < K; m++) {
          A[k][m] += gxk * (SX[m][i] - SX[m][i + 1]) + gzk * (SZ[m][i] - SZ[m][i + 1]);
        }
      }
    }
    let tr = 0;
    for (let k = 0; k < K; k++) tr += A[k][k];
    if (tr <= 0) return;
    for (let k = 0; k < K; k++) A[k][k] += 0.05 * (tr / K) + 1e-12; // ridge: gauge directions stay put
    const delta = solveLinear(A, rhs);
    if (!delta) return;
    for (let k = 0; k < K; k++) u0[k] += clamp(delta[k], -0.05, 0.05);
  }

  function refineVertical() {
    for (let k = 0; k < K; k++) {
      let sw = 0; let sy = 0; let sv = 0; let syy = 0; let syv = 0;
      for (let i = 0; i < n; i++) {
        const w = W[k][i] * RW[k][i];
        if (!ok[i] || w <= 0) continue;
        sw += w; sy += w * Y[i]; sv += w * V[k][i]; syy += w * Y[i] * Y[i]; syv += w * Y[i] * V[k][i];
      }
      if (sw <= 0) continue;
      const den = sw * syy - sy * sy;
      if (perViewScale && den > 1e-9 * sw * sw) {
        const slope = (sw * syv - sy * sv) / den;
        if (slope > 0.5 && slope < 2) { a[k] = slope; b[k] = (sv - slope * sy) / sw; continue; }
      }
      b[k] = (sv - a[k] * sy) / sw;
    }
    let ma = 0; let mb = 0;
    for (let k = 0; k < K; k++) { ma += a[k]; mb += b[k]; }
    ma /= K; mb /= K;
    // fix the gauge: mean scale 1, mean vertical offset 0 (Y is re-solved on the next pass)
    for (let k = 0; k < K; k++) a[k] /= ma;
    for (let k = 0; k < K; k++) b[k] -= a[k] * mb;
  }

  let sigma = 0.004;
  function reweight() {
    const res = [];
    for (let k = 0; k < K; k++) {
      for (let i = 0; i < n; i++) {
        if (W[k][i] <= 0 || nv[i] < 2) continue;
        const rv = V[k][i] - (a[k] * Y[i] + b[k]);
        const ru = ok[i] ? U[k][i] - u0[k] - a[k] * (X[i] * C[k] + Z[i] * S[k]) : 0;
        res.push(Math.hypot(rv, ru));
      }
    }
    sigma = Math.max(0.0025, 1.4826 * median(res));
    for (let k = 0; k < K; k++) {
      for (let i = 0; i < n; i++) {
        if (W[k][i] <= 0) continue;
        if (nv[i] < 2) { RW[k][i] = 1; continue; }
        const rv = V[k][i] - (a[k] * Y[i] + b[k]);
        const ru = ok[i] ? U[k][i] - u0[k] - a[k] * (X[i] * C[k] + Z[i] * S[k]) : 0;
        const r = Math.hypot(rv, ru) / (3 * sigma);
        RW[k][i] = Math.max(0.02, 1 / (1 + r * r));
      }
    }
  }

  for (let it = 0; it < iterations; it++) {
    solvePixels();
    refineOffsetsFromResiduals();
    solvePixels();
    refineOffsetsFromChain();
    solvePixels();
    centerGauge();
    refineVertical();
    if (it >= 2) reweight();
  }
  solvePixels();

  // Views that disagree about a pixel (a reflection, a neighbour's glow): drop the least trusted
  // observation and solve again, until what is left agrees. A pixel can end up with one view only.
  const dropped = [];
  const tol = Math.max(5 * sigma, 0.012);
  for (const w of RW) w.fill(1);
  for (let pass = 0; pass < 3; pass++) {
    solvePixels();
    let any = false;
    for (let i = 0; i < n; i++) {
      if (nv[i] < 2) continue;
      let worst = -1; let worstScore = 0;
      for (let k = 0; k < K; k++) {
        if (W[k][i] <= 0) continue;
        const rv = V[k][i] - (a[k] * Y[i] + b[k]);
        const ru = ok[i] ? U[k][i] - u0[k] - a[k] * (X[i] * C[k] + Z[i] * S[k]) : 0;
        const r = Math.hypot(rv, ru);
        if (r > tol) {
          const score = r / Math.max(0.05, W[k][i]);
          if (score > worstScore) { worstScore = score; worst = k; }
        }
      }
      if (worst >= 0) { W[worst][i] = 0; dropped.push({ i, view: worst }); any = true; }
    }
    if (!any) break;
  }
  solvePixels();
  centerGauge();

  // How well do ALL original observations of triangulated pixels fit (each capped, so one reflection
  // cannot dominate)? Computed over the original weights so dropping observations cannot lower it;
  // used to solve the view angles (refineAngles).
  let fitCost = 0;
  {
    const cap = 0.02 * 0.02;
    let sw = 0;
    for (let k = 0; k < K; k++) {
      for (let i = 0; i < n; i++) {
        if (!(W0[k][i] > 0) || !ok[i]) continue;
        const ru = U[k][i] - u0[k] - a[k] * (X[i] * C[k] + Z[i] * S[k]);
        const rv = V[k][i] - (a[k] * Y[i] + b[k]);
        fitCost += W0[k][i] * Math.min(cap, ru * ru + rv * rv);
        sw += W0[k][i];
      }
    }
    // pixels that could not be triangulated count as badly fitting, so a wrong angle that
    // un-triangulates pixels is not rewarded
    let lost = 0;
    for (let i = 0; i < n; i++) {
      let seen = 0; for (let k = 0; k < K; k++) if (W0[k][i] > 0) seen++;
      if (seen >= 2 && !ok[i]) lost++;
    }
    fitCost = (fitCost + lost * cap) / Math.max(1e-9, sw + lost);
  }

  // Handedness: a pixel is seen best by the camera it faces, so confidence-weighted depth must be > 0.
  let hs = 0; let hd = 0;
  for (let k = 0; k < K; k++) {
    for (let i = 0; i < n; i++) {
      if (!ok[i] || W[k][i] <= 0) continue;
      const d = -X[i] * S[k] + Z[i] * C[k];
      hs += W[k][i] * d; hd += W[k][i] * Math.abs(d);
    }
  }
  const handScore = hd > 0 ? hs / hd : 0;
  let mirrored = false;
  const hand = opts.handedness || 'auto';
  if (hand === 'flip' || (hand === 'auto' && handScore < -0.08)) {
    mirrored = true;
    for (let i = 0; i < n; i++) Z[i] = -Z[i];
    for (let k = 0; k < K; k++) S[k] = -S[k];
  }

  // Trunk axis and surface radius as a function of height: fit a cone to the triangulated pixels.
  // The silhouette-based origin acts as a prior, so a tree seen from only two directions (an arc of
  // pixels) does not drag the axis around, while a tree seen all the way round is centred by the fit.
  let cone = { r0: 0.2, slope: 0 };
  {
    let cx = 0; let cz = 0; let r0 = 0.2; let r1 = 0; let cnt = 0; let sr = 0;
    for (let i = 0; i < n; i++) if (ok[i]) { cnt++; sr += Math.hypot(X[i], Z[i]); }
    if (cnt) r0 = sr / cnt;
    if (cnt >= 8) {
      const lambda = 0.05 * cnt;
      for (let it = 0; it < 10; it++) {
        const A = [[lambda, 0, 0, 0], [0, lambda, 0, 0], [0, 0, 1e-9, 0], [0, 0, 0, 1e-9]];
        const g = [-lambda * cx, -lambda * cz, 0, 0];
        for (let i = 0; i < n; i++) {
          if (!ok[i]) continue;
          const dx = X[i] - cx; const dz = Z[i] - cz;
          const rho = Math.hypot(dx, dz) || 1e-9;
          const res = rho - (r0 + r1 * Y[i]);
          const J = [-dx / rho, -dz / rho, -1, -Y[i]];
          for (let p = 0; p < 4; p++) { g[p] -= J[p] * res; for (let q = 0; q < 4; q++) A[p][q] += J[p] * J[q]; }
        }
        const step = solveLinear(A, g);
        if (!step) break;
        cx += step[0]; cz += step[1]; r0 += step[2]; r1 += step[3];
      }
      if (Number.isFinite(cx) && Number.isFinite(cz) && Math.hypot(cx, cz) < 0.2) {
        for (let i = 0; i < n; i++) if (ok[i]) { X[i] -= cx; Z[i] -= cz; }
        for (let k = 0; k < K; k++) u0[k] += a[k] * (cx * C[k] + cz * S[k]);
        cone = { r0, slope: r1 };
      }
    }
    if (!Number.isFinite(cone.r0) || !Number.isFinite(cone.slope)) cone = { r0: cnt ? sr / cnt : 0.2, slope: 0 };
  }
  const coneR = (y) => Math.max(0.005, cone.r0 + cone.slope * y);

  const status = new Array(n).fill(null);
  const P = new Array(n).fill(null);
  for (let i = 0; i < n; i++) if (ok[i]) { status[i] = STATUS.TRI; P[i] = [X[i], Y[i], Z[i]]; }

  // Pixels seen from one direction only (or from views too close to, or opposite, each other to
  // triangulate): image position is known, depth comes from the chain neighbours when they are close,
  // otherwise from the cone surface facing that camera. The most confident view is used.
  const nearestTri = (i, dir, maxGap) => {
    for (let g = 1; g <= maxGap; g++) {
      const j = i + dir * g;
      if (j < 0 || j >= n) return -1;
      if (status[j] === STATUS.TRI) return j;
    }
    return -1;
  };
  for (let i = 0; i < n; i++) {
    if (ok[i] || nv[i] < 1) continue;
    let k = 0;
    for (let q = 0; q < K; q++) if (W[q][i] > W[k][i]) k = q;
    const uu = (U[k][i] - u0[k]) / a[k];
    const yy = (V[k][i] - b[k]) / a[k];
    // Radius: the string runs along the surface, so neighbours on the chain have a similar radius;
    // blend that with the fitted cone. The pixel then sits where the camera ray meets that radius,
    // on the side facing the camera (unless the neighbours clearly say it glows through from behind).
    const p = nearestTri(i, -1, 4);
    const q = nearestTri(i, 1, 4);
    const rc = coneR(yy);
    const relR = (j) => Math.hypot(P[j][0], P[j][2]) / coneR(P[j][1]);
    let r = rc;
    let dn = null;
    if (p >= 0 && q >= 0) {
      const t = (i - p) / (q - p);
      r = rc * (0.5 + 0.5 * (relR(p) + (relR(q) - relR(p)) * t));
      const m = interpCyl(P[p], P[q], t);
      dn = -m[0] * S[k] + m[2] * C[k];
    } else if (p >= 0 || q >= 0) {
      r = rc * (0.6 + 0.4 * relR(p >= 0 ? p : q));
    }
    let d = Math.sqrt(Math.max(0, r * r - uu * uu));
    if (dn !== null && dn < -0.35 * r) d = -d;
    P[i] = [uu * C[k] - d * S[k], yy, uu * S[k] + d * C[k]];
    status[i] = STATUS.SINGLE;
  }

  const fillGaps = (isKnown) => {
    let prev = -1;
    for (let i = 0; i < n; i++) {
      if (isKnown(i)) { prev = i; continue; }
      let next = -1;
      for (let j = i + 1; j < n; j++) if (isKnown(j)) { next = j; break; }
      if (prev >= 0 && next >= 0) P[i] = interpCyl(P[prev], P[next], (i - prev) / (next - prev));
      else if (prev >= 0) P[i] = [...P[prev]];
      else if (next >= 0) P[i] = [...P[next]];
      else P[i] = [0, 0, 0];
    }
  };
  fillGaps((i) => status[i] !== null);
  for (let i = 0; i < n; i++) if (status[i] === null) status[i] = STATUS.INTERP;

  // Outliers: far from both chain neighbours (or from the local chain median) vs typical spacing.
  const measured = (i) => status[i] === STATUS.TRI || status[i] === STATUS.SINGLE;
  const spacing = [];
  for (let i = 0; i + 1 < n; i++) if (measured(i) && measured(i + 1)) spacing.push(dist3(P[i], P[i + 1]));
  const medSpacing = median(spacing) || 0.02;
  const flags = new Array(n).fill(null);
  const orig = new Array(n).fill(null);
  for (let pass = 0; pass < 2; pass++) {
    const good = (i) => measured(i) && !flags[i];
    const found = [];
    for (let i = 0; i < n; i++) {
      if (!good(i)) continue;
      let p = -1; let q = -1;
      for (let j = i - 1; j >= Math.max(0, i - 4); j--) if (good(j)) { p = j; break; }
      for (let j = i + 1; j <= Math.min(n - 1, i + 4); j++) if (good(j)) { q = j; break; }
      const dp = p >= 0 ? dist3(P[i], P[p]) / (i - p) : Infinity;
      const dq = q >= 0 ? dist3(P[i], P[q]) / (q - i) : Infinity;
      let farBoth = false;
      if (p >= 0 && q >= 0) farBoth = dp > outlierK * medSpacing && dq > outlierK * medSpacing;
      else if (p >= 0 || q >= 0) farBoth = Math.min(dp, dq) > outlierK * 1.5 * medSpacing;
      // local window median (robust to two neighbouring bad detections, e.g. the same reflection)
      const wx = []; const wy = []; const wz = [];
      for (let j = Math.max(0, i - 3); j <= Math.min(n - 1, i + 3); j++) {
        if (j === i || !good(j)) continue;
        wx.push(P[j][0]); wy.push(P[j][1]); wz.push(P[j][2]);
      }
      let farWindow = false;
      if (wx.length >= 4) {
        farWindow = dist3(P[i], [median(wx), median(wy), median(wz)]) > (outlierK + 2.5) * medSpacing;
      }
      if (farBoth || farWindow) found.push(i);
    }
    if (!found.length) break;
    for (const i of found) { flags[i] = 'outlier'; orig[i] = { p: [...P[i]], status: status[i] }; }
  }
  if (flags.some(Boolean)) {
    // re-interpolate everything that is not a trusted measurement (gap fills next to an outlier too)
    fillGaps((i) => measured(i) && !flags[i]);
    for (let i = 0; i < n; i++) if (flags[i]) status[i] = STATUS.FIXED;
  }

  // Normalise: trunk axis at x/z = 0, height 0..1, then scale by the height estimate.
  let cx = 0; let cz = 0; let cc = 0; let ymin = Infinity; let ymax = -Infinity;
  for (let i = 0; i < n; i++) {
    if (status[i] !== STATUS.TRI && status[i] !== STATUS.SINGLE) continue;
    cx += P[i][0]; cz += P[i][2]; cc++;
    if (P[i][1] < ymin) ymin = P[i][1];
    if (P[i][1] > ymax) ymax = P[i][1];
  }
  if (!cc) throw new Error('No pixel was detected in two views - nothing to reconstruct.');
  cx = 0; cz = 0; // the origin already is the trunk axis (see centerGauge)
  const span = Math.max(1e-6, ymax - ymin);
  const scale = heightM / span;
  const norm = (p) => [(p[0] - cx) * scale, clamp((p[1] - ymin) / span, 0, 1) * heightM, (p[2] - cz) * scale];

  const pixels = [];
  const counts = { tri: 0, single: 0, interp: 0, fixed: 0, manual: 0 };
  for (let i = 0; i < n; i++) {
    const [x, y, z] = norm(P[i]);
    let conf = 0; let seen = 0;
    for (let k = 0; k < K; k++) if (W[k][i] > 0) { conf = Math.max(conf, W[k][i]); seen |= 1 << k; }
    const px = { i, x, y, z, status: status[i], conf: +conf.toFixed(3), views: seen };
    if (glowMask[i]) px.glowViews = glowMask[i]; // views whose detection was ignored (height disagreed)
    if (flags[i]) {
      const o = norm(orig[i].p);
      px.flag = 'outlier';
      px.orig = { x: +o[0].toFixed(4), y: +o[1].toFixed(4), z: +o[2].toFixed(4), status: orig[i].status };
    }
    counts[status[i]]++;
    pixels.push(px);
  }
  derive(pixels, heightM);

  // reprojection error in image pixels of the first view's height
  let rs = 0; let rc = 0;
  for (let k = 0; k < K; k++) {
    for (let i = 0; i < n; i++) {
      if (!ok[i] || W[k][i] <= 0) continue;
      const ru = U[k][i] - u0[k] - a[k] * (X[i] * C[k] + Z[i] * S[k]);
      const rv = V[k][i] - (a[k] * Y[i] + b[k]);
      rs += ru * ru + rv * rv; rc++;
    }
  }
  const imgH = usable[0].h || 1;
  return {
    pixels,
    meta: {
      n,
      heightM,
      views: usable.map((v, k) => ({
        angleDeg: v.angleDeg,
        scale: +a[k].toFixed(4),
        used: Array.from(W[k]).filter((w) => w > 0).length,
      })),
      counts,
      mirrored,
      handednessScore: +handScore.toFixed(3),
      handednessCertain: Math.abs(handScore) >= 0.08,
      rmsPx: +(Math.sqrt(rs / Math.max(1, rc)) * imgH).toFixed(2),
      fitCost,
      medianSpacingM: +(medSpacing * scale).toFixed(4),
      droppedObservations: dropped.length,
      heightCheck: heightCheck ? { tolPx: +(heightCheck.tol * imgH).toFixed(1), dropped: heightCheck.dropped.length, perView: heightCheck.perView } : null,
      radiusBaseM: +(coneR(ymin) * scale).toFixed(3),
      radiusTopM: +(coneR(ymax) * scale).toFixed(3),
      createdAt: new Date().toISOString(),
    },
  };
}

/**
 * Solve how far the tree was really turned for each view (view 1 stays at its angle). Two clues:
 *  - LEDs seen from 3+ views only agree at the right angles (fitCost);
 *  - LEDs seen from exactly 2 views fit any angle, but a wrong angle shears the shape, so string
 *    neighbours triangulated from different view pairs end up further apart (mean chain spacing).
 * Two views give neither clue, so they are returned unchanged. Returns { angles, solved, given, cost }.
 */
function shapeCost(r) {
  const px = r.pixels;
  let sum = 0; let cnt = 0;
  for (let i = 0; i + 1 < px.length; i++) {
    if (px[i].status !== 'tri' || px[i + 1].status !== 'tri') continue;
    sum += Math.hypot(px[i].x - px[i + 1].x, px[i].y - px[i + 1].y, px[i].z - px[i + 1].z);
    cnt++;
  }
  const chain = cnt ? sum / cnt / (r.meta.heightM || 1) : 1;
  return chain + 5 * Math.sqrt(r.meta.fitCost);
}

export function refineAngles(views, opts = {}) {
  const usable = views.filter((v) => v && Array.isArray(v.points) && v.points.length);
  const given = usable.map((v) => v.angleDeg);
  if (usable.length < 3) return { angles: given, given, solved: false, reason: 'needs 3 or more views' };
  const range = opts.range ?? 25;
  const fast = { ...opts, handedness: 'keep', iterations: opts.searchIterations ?? 6 };
  let evaluations = 0;
  const search = (vs) => {
    const cache = new Map();
    const cost = (angs) => {
      const key = angs.map((a) => a.toFixed(2)).join(',');
      if (!cache.has(key)) {
        let c;
        try { c = shapeCost(reconstruct(vs.map((v, k) => ({ ...v, angleDeg: angs[k] })), fast)); } catch { c = Infinity; }
        cache.set(key, c);
      }
      return cache.get(key);
    };
    let cur = given.slice();
    let best = cost(cur);
    const initialCost = best;
    for (const step of [8, 4, 2, 1, 0.5]) {
      let improved = true;
      for (let round = 0; improved && round < 6; round++) {
        improved = false;
        for (let k = 1; k < cur.length; k++) {
          for (const d of [step, -step]) {
            const trial = cur.slice();
            trial[k] += d;
            if (Math.abs(trial[k] - given[k]) > range) continue;
            const c = cost(trial);
            if (c < best - 1e-12) { best = c; cur = trial; improved = true; }
          }
        }
      }
    }
    evaluations += cache.size;
    return { cur, best, initialCost };
  };
  const { cur, best, initialCost } = search(usable);
  // the shape clue is weak and slightly biased: only take angles that clearly improve the fit
  const gain = 1 - best / initialCost;
  const minGain = opts.minGain ?? 0.004;
  if (!(gain >= minGain)) return { angles: given, given, solved: false, reason: `no clear improvement (${(gain * 100).toFixed(2)}%)`, cost: initialCost, gain, evaluations };
  // On real trees (glows, branches that shift when the tree is turned) the cost can be nearly flat and
  // the search lands anywhere. A real angle signal is carried by every part of the string, so solve two
  // halves separately (alternating blocks of 16 pixels, so string neighbours stay together and both
  // halves cover the whole tree): if they disagree, the "solution" is noise and the given angles stay.
  let halves = null;
  if (opts.splitCheck !== false) {
    const block = opts.splitBlock ?? 16;
    const half = (parity) => usable.map((v) => ({ ...v, points: v.points.map((p) => (Math.floor(p.i / block) % 2 === parity ? p : { ...p, conf: 0 })) }));
    const a = search(half(0)).cur; const b = search(half(1)).cur;
    halves = [a, b];
    // ±7° is the search's own noise on clean simulated trees; real scans (glows, shifting branches)
    // came out 20-24° apart. Without this check the search made 5 of 8 realistic simulated maps worse.
    const tolDeg = opts.splitTolDeg ?? 12;
    const spread = Math.max(...cur.map((c, k) => Math.max(Math.abs(a[k] - b[k]), Math.abs(a[k] - c), Math.abs(b[k] - c))));
    if (spread > tolDeg) {
      return { angles: given, given, solved: false, reason: `the data does not pin the angles down (two halves of the string disagree by ${spread.toFixed(0)}°)`, cost: initialCost, gain, halves, evaluations };
    }
  }
  return { angles: cur.map((a) => +a.toFixed(1)), given, solved: true, cost: best, initialCost, gain, halves, evaluations };
}

/** Fill in height (0..1), angle (0..360, 0 = toward the view-0 camera), radius for each pixel. */
export function derive(pixels, heightM) {
  for (const p of pixels) {
    p.x = +p.x.toFixed(4); p.y = +p.y.toFixed(4); p.z = +p.z.toFixed(4);
    p.height = +clamp(p.y / heightM, 0, 1).toFixed(4);
    p.angle = +mod(Math.atan2(p.x, p.z) / DEG, 360).toFixed(2);
    p.radius = +Math.hypot(p.x, p.z).toFixed(4);
  }
  return pixels;
}

/**
 * Apply the user's review decisions on top of a reconstruction.
 * decisions: { [i]: 'accept' | 'keep' }  (keep = use the originally measured position)
 * overrides: { [i]: { x, y, z } }         (dragged in the 3D view)
 */
export function applyEdits(result, { decisions = {}, overrides = {}, mirror = false } = {}) {
  const heightM = result.meta.heightM;
  const pixels = result.pixels.map((p) => ({ ...p }));
  for (const p of pixels) {
    const d = decisions[p.i];
    if (p.flag === 'outlier' && d === 'keep' && p.orig) {
      p.x = p.orig.x; p.y = p.orig.y; p.z = p.orig.z; p.status = p.orig.status; p.flag = 'kept';
    } else if (p.flag === 'outlier' && d === 'accept') {
      p.flag = 'accepted';
    }
    const o = overrides[p.i];
    if (o) { p.x = o.x; p.y = clamp(o.y, 0, heightM); p.z = o.z; p.status = STATUS.MANUAL; }
    // Mirror = swap front and back (z). Left/right as seen from the view-1 camera is measured directly
    // in its picture, so it is never in doubt; which side faced the camera is. (Flipping x instead gives
    // the true tree turned half a turn: sweeps look right, but "front" ends up at the back.)
    if (mirror) { p.z = -p.z; if (p.orig) p.orig = { ...p.orig, z: -p.orig.z }; }
  }
  derive(pixels, heightM);
  const counts = { tri: 0, single: 0, interp: 0, fixed: 0, manual: 0 };
  for (const p of pixels) counts[p.status] = (counts[p.status] || 0) + 1;
  return { pixels, meta: { ...result.meta, counts, userMirrored: !!mirror } };
}

export function pixelsToCsv(pixels) {
  const head = 'index,x_m,y_m,z_m,height,angle_deg,radius_m,status,confidence,flag';
  const rows = pixels.map((p) => [p.i, p.x, p.y, p.z, p.height, p.angle, p.radius, p.status, p.conf ?? '', p.flag ?? ''].join(','));
  return [head, ...rows].join('\n') + '\n';
}

/** A plausible stand-in map (string wound evenly up a cone) so effects can be tried before scanning. */
export function assumedSpiral(n, heightM = 1.8, turns = 0) {
  const T = turns || Math.max(3, Math.round(Math.sqrt(n) / 2));
  const pixels = [];
  for (let i = 0; i < n; i++) {
    // constant spacing along a cone spiral: radius shrinks with height, so angle advances faster near the top
    const s = n > 1 ? i / (n - 1) : 0;
    const h = 1 - Math.sqrt(1 - s * 0.97);
    const r = 0.32 * heightM * (1 - h) + 0.02 * heightM;
    const ang = h * T * 2 * Math.PI;
    pixels.push({ i, x: r * Math.sin(ang), y: h * heightM, z: r * Math.cos(ang), status: STATUS.INTERP, conf: 0, views: 0 });
  }
  derive(pixels, heightM);
  return {
    pixels,
    meta: { n, heightM, assumed: true, counts: { tri: 0, single: 0, interp: n, fixed: 0, manual: 0 }, createdAt: new Date().toISOString() },
  };
}
