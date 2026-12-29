// Turn meter: how far something turned about the vertical axis, from the phone's orientation sensor.
//
// Two ways to use it:
//  - 'tree':   the phone (or a second phone) lies on the tree stand / pot and turns with the tree;
//  - 'camera': the phone stays on its tripod and the tripod is carried around the tree.
// Both are converted to the map's view-angle convention: positive = the side that faced the camera
// moved to the camera's RIGHT (viewAngles(..., 'right') counts up).
//
// deviceorientation gives alpha/beta/gamma (W3C: R = Rz(alpha) Rx(beta) Ry(gamma), device -> earth,
// earth x = east, y = north, z = up). Euler angles lock up when the phone stands upright, so the yaw is
// taken from where the phone's axes point instead: its x axis (along the screen's short edge in
// portrait) and its camera axis (-z), whichever is more horizontal, blended so nothing jumps.

const D = Math.PI / 180;

export function wrap180(a) {
  let d = a % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

/** Yaw (degrees, counter-clockwise seen from above) of the phone, or null when it cannot be told. */
export function yawFromEuler(alpha, beta, gamma) {
  if (alpha == null || beta == null || gamma == null) return null;
  const a = alpha * D; const b = beta * D; const g = gamma * D;
  const ca = Math.cos(a); const sa = Math.sin(a); const cb = Math.cos(b); const sb = Math.sin(b); const cg = Math.cos(g); const sg = Math.sin(g);
  // device x axis in earth coordinates
  const xx = ca * cg - sa * sb * sg;
  const xy = sa * cg + ca * sb * sg;
  // camera axis (device -z) in earth coordinates
  const zx = -ca * sg - sa * sb * cg;
  const zy = -sa * sg + ca * sb * cg;
  const wx = Math.hypot(xx, xy); const wz = Math.hypot(zx, zy);
  if (wx + wz < 0.3) return null;
  // camera axis is 90 degrees counter-clockwise of the x axis when both are horizontal
  const yx = Math.atan2(xy, xx);
  const yz = Math.atan2(zy, zx) - Math.PI / 2;
  const s = wx * wx * Math.sin(yx) + wz * wz * Math.sin(yz);
  const c = wx * wx * Math.cos(yx) + wz * wz * Math.cos(yz);
  return Math.atan2(s, c) / D;
}

/**
 * Accumulates yaw changes. While the phone is still (rotation rate below `stillRate` deg/s) changes are
 * treated as sensor drift and ignored, so a phone that lies still for minutes does not wander.
 */
export class YawTracker {
  constructor({ stillRate = 0.8 } = {}) { this.stillRate = stillRate; this.last = null; this.total = 0; this.samples = 0; }
  zero() { this.total = 0; }
  /** yaw in degrees (CCW from above); rate = |rotation rate| in deg/s, or null when unknown. */
  update(yaw, rate = null) {
    if (yaw == null) return this.total;
    if (this.last !== null) {
      const d = wrap180(yaw - this.last);
      const moving = rate == null ? Math.abs(d) > 0.05 : rate > this.stillRate;
      if (moving) this.total += d;
    }
    this.last = yaw;
    this.samples++;
    return this.total;
  }
  get value() { return this.total; }
}

/** Convert an accumulated yaw (CCW from above) to a view angle in the map's convention. */
export function yawToViewAngle(yawTotal, mode) {
  // Turning the tree so its front goes to the camera's right is counter-clockwise from above, so a phone
  // lying on the tree reads the view angle directly. Carrying the camera the equivalent way around is
  // clockwise from above: opposite sign.
  return mode === 'camera' ? -yawTotal : yawTotal;
}

/**
 * When the camera is carried around, its heading change equals the angle around the tree only if it
 * points at the trunk both times. Correct for the trunk being off-centre in the picture:
 * dxPx = trunk x minus picture centre (processed frame), longSidePx = longer frame side,
 * hfovLongDeg = field of view across the long side (phone main cameras: about 63 to 70 degrees).
 */
export function aimCorrectionDeg(dxPx, longSidePx, hfovLongDeg = 66) {
  const f = longSidePx / 2 / Math.tan((hfovLongDeg / 2) * D);
  // trunk to the right of centre = the camera points left of the trunk = it is further clockwise around
  return Math.atan2(dxPx, f) / D;
}

/**
 * The angle to start the map from for each view: the turn meter's reading when the view has one (scan.turn,
 * recorded when the view was scanned), otherwise the planned angle. Readings from carrying the camera
 * around are corrected for the trunk not being centred. The LED-based estimate from "Check position" is
 * NOT used: it is too rough on real trees to override anything.
 * A reading more than `maxOffDeg` from the planned angle is ignored (source 'ignored'): a tree turned
 * by hand to marks lands within ~15 degrees, so such a reading means the phone did not turn with the
 * tree (left on the tripod) or the sensor lost track, and trusting it wrecks the map.
 * Returns { start, source: ['reference'|'meter'|'planned'|'ignored'], range, ignored } where range is how
 * far the data-driven angle refinement may still move each angle and ignored lists the readings dropped.
 */
export const METER_MAX_OFF_DEG = 35;
export function chooseStartAngles(scans, minConf = 0.35, { maxOffDeg = METER_MAX_OFF_DEG } = {}) {
  const ref = scans[0];
  const refDx = ref ? (trunkX(ref.points || [], minConf) ?? ref.w / 2) - ref.w / 2 : 0;
  const source = [];
  const ignored = [];
  const start = scans.map((s, k) => {
    const t = s.turn;
    if (k === 0 || !t || !Number.isFinite(t.deg)) { source.push(k === 0 ? 'reference' : 'planned'); return s.angleDeg; }
    let deg = t.deg;
    if (t.mode === 'camera') {
      const dx = (trunkX(s.points || [], minConf) ?? s.w / 2) - s.w / 2;
      const long = Math.max(s.w || 0, s.h || 0) || 640;
      deg += aimCorrectionDeg(dx, long) - aimCorrectionDeg(refDx, Math.max(ref.w || 0, ref.h || 0) || 640);
    }
    const off = wrap180(deg - s.angleDeg);
    if (Math.abs(off) > maxOffDeg) {
      source.push('ignored');
      ignored.push({ view: k, readingDeg: +(s.angleDeg + off).toFixed(1), plannedDeg: s.angleDeg });
      return s.angleDeg;
    }
    source.push('meter');
    return +(s.angleDeg + off).toFixed(1);
  });
  const metered = source.filter((x) => x === 'meter').length;
  // the data-driven refinement is weaker than the gyro (it can pull a good reading 5-10 degrees off),
  // so it only runs when some view has no meter reading
  return { start, source, ignored, range: metered === scans.length - 1 && metered > 0 ? 0 : 25 };
}

/** Is a turn reading plausible for a view planned at `plannedDeg`? (same rule as chooseStartAngles) */
export const meterPlausible = (deg, plannedDeg, maxOffDeg = METER_MAX_OFF_DEG) => Number.isFinite(deg) && Math.abs(wrap180(deg - plannedDeg)) <= maxOffDeg;

/** Trunk position across the picture from the LEDs found: middle of the 5th..95th percentile spread. */
export function trunkX(points, minConf = 0.35) {
  const xs = points.filter((p) => p.conf >= minConf && !p.skipped).map((p) => p.x).sort((a, b) => a - b);
  if (xs.length < 8) return null;
  const q = (f) => xs[Math.min(xs.length - 1, Math.max(0, Math.round(f * (xs.length - 1))))];
  return (q(0.05) + q(0.95)) / 2;
}
