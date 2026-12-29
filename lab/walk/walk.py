"""Offline moving-camera experiment. No controller, network or TreeMapper data-directory access."""
import argparse
import json
import math
from pathlib import Path

import cv2 as cv
import numpy as np
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

SYMBOLS = 12
SLOT = 0.1  # seconds, a white sync symbol followed by twelve B/G/R symbols
PERIOD = SLOT * (SYMBOLS + 1)


def labels(n):
    """Deterministic optical labels, at least four colour disagreements between any two."""
    if not 40 <= n <= 600:
        raise ValueError("Experiment supports 40–600 LEDs")
    rng = np.random.default_rng(131)
    book = np.empty((n, SYMBOLS), np.int8)
    used = 0
    for _ in range(50000):
        a = rng.integers(0, 3, SYMBOLS, dtype=np.int8)
        if len(set(a)) == 3 and np.all((book[:used] != a).sum(axis=1) >= 4):
            book[used] = a
            used += 1
            if used == n:
                return book
    raise ValueError("Could not separate the requested LED labels")


def spots(frame):
    # A moving track needs an isolated, unsaturated core. Discard merged blobs.
    b, g, r = cv.split(frame)
    image = cv.max(cv.max(b, g), r)
    _, mask = cv.threshold(image, 72, 255, cv.THRESH_BINARY)
    _, _, stats, centers = cv.connectedComponentsWithStats(mask, connectivity=8)
    good = (stats[:, 4] >= 4) & (stats[:, 4] <= 170) & (stats[:, 2:4].max(axis=1) <= 16)
    good[0] = False
    xy = centers[good]
    x, y = np.rint(xy).astype(int).T
    colours = frame[y, x].astype(float)
    rank = np.sort(colours, axis=1)
    white = rank[:, 0] > rank[:, 2] * 0.67
    code = np.where(rank[:, 1] < rank[:, 2] * 0.62, colours.argmax(axis=1), -1)
    return xy, code, len(xy) >= 12 and white.mean() > 0.60


def identify(samples, center, width, book):
    """Track in both time directions from the same physical frame. Never bridge a lost track."""
    mid = int(np.argmin(abs(samples[:, 0].astype(float) - center)))
    start = samples[mid, 1]
    ids = np.arange(len(start))
    symbols = np.full((len(start), SYMBOLS), -1, dtype=int)
    for direction in (1, -1):
        idx = ids
        pos = start
        velocity = np.zeros_like(pos)
        for k in range(mid, len(samples) if direction > 0 else -1, direction):
            time, xy, code = samples[k]
            if len(xy) < 2 or not len(idx):
                break
            if k != mid:
                d, j = cKDTree(xy).query(pos + velocity, k=2)
                hit = j[:, 0]
                unique = np.bincount(hit, minlength=len(xy))[hit] == 1
                good = (d[:, 0] < max(3, width * 0.010)) & (d[:, 1] > d[:, 0] * 1.6 + 0.6) & unique
                idx = idx[good]
                nxt = xy[hit[good]]
                velocity = 0.45 * velocity[good] + 0.55 * (nxt - pos[good])
                pos, code = nxt, code[hit[good]]
            slot = (time - center) / SLOT + (SYMBOLS - 1) / 2
            key = round(slot)
            if 0 <= key < SYMBOLS and abs(slot - key) < 0.235:
                valid = code >= 0
                symbols[idx[valid], key] = code[valid]
    out = {}
    duplicate = set()
    for p, word in zip(start, symbols):
        seen = word >= 0
        missing = SYMBOLS - seen.sum()
        if missing > 2:
            continue
        costs = (book[:, seen] != word[seen]).sum(axis=1)
        led = int(costs.argmin())
        if 2 * costs[led] + missing >= 4:
            continue
        if led in out:
            duplicate.add(led)
        out[led] = p
    return {i: p for i, p in out.items() if i not in duplicate}


def read_video(video, n):
    if not Path(video).is_file():
        raise ValueError("Select a local video file")
    cap = cv.VideoCapture(str(video))
    try:
        fps = cap.get(cv.CAP_PROP_FPS)
        w, h = (int(cap.get(key)) for key in (cv.CAP_PROP_FRAME_WIDTH, cv.CAP_PROP_FRAME_HEIGHT))
        if not cap.isOpened() or not 24 <= fps <= 65 or min(w, h) < 240:
            raise ValueError("Need a readable, constant 24–65 fps recording")
        book = labels(n)
        frames, markers, views = [], [], []
        first = None
        for k in range(int(fps * 180) + 1):
            ok, frame = cap.read()
            if not ok:
                break
            if k >= int(fps * 180):
                raise ValueError("Use a recording shorter than three minutes")
            xy, colour, marker = spots(frame)
            t = k / fps
            if marker:
                markers.append(t)
                continue
            if markers:
                last = float(np.mean(markers))
                if first is not None and abs(last - first - PERIOD) <= 0.045 and len(frames) >= 0.8 * fps:
                    mid = (last + first) / 2
                    data = np.empty((len(frames), 3), dtype=object)
                    data[:] = frames
                    hits = identify(data, mid, w, book)
                    if len(hits) >= 15:
                        views.append((mid, hits))
                first = last
                frames, markers = [], []
            if first is not None and t - first < PERIOD + SLOT:
                frames.append((t, xy, colour))
        if len(views) < 10:
            raise ValueError("Too few synchronized views with readable moving LED tracks")
        return views, w, h
    finally:
        cap.release()


def project(camera, xyz):
    points = xyz @ camera[:, :3].T + camera[:, 3]
    return points[:, :2] / points[:, 2:3], points[:, 2]


def triangulate(poses, observations, focal, min_views=2):
    """Intersect rays, reject poor angles and drop inconsistent observations."""
    centres = {k: -c[:, :3].T @ c[:, 3] for k, c in poses.items()}
    xyz = {}
    for i, track in observations.items():
        keys = [k for k in track if k in poses]
        if len(keys) < min_views:
            continue
        C = np.stack([centres[k] for k in keys])
        dirs = np.stack([poses[k][:, :3].T @ np.r_[track[k], 1.] for k in keys])
        dirs /= np.linalg.norm(dirs, axis=1)[:, None]
        M = np.eye(3) - dirs[:, :, None] * dirs[:, None, :]
        keep = np.arange(len(keys))
        while len(keep) >= min_views:
            # Almost parallel or opposed rays cannot constrain depth.
            if np.min(abs(dirs[keep] @ dirs[keep].T)) > math.cos(math.radians(16)):
                break
            p = np.linalg.solve(M[keep].sum(axis=0), np.einsum('kij,kj->i', M[keep], C[keep]))
            v = p - C[keep]
            depth = np.einsum('ij,ij->i', v, dirs[keep])
            err = focal * np.linalg.norm(np.cross(dirs[keep], v), axis=1) / np.maximum(depth, 1e-8)
            if err.max() < 2.5 and np.all(depth > 0):
                if len(keep) >= 0.8 * len(keys):
                    xyz[i] = p
                break
            keep = np.delete(keep, np.argmax(err))
    return xyz


def seed_pair(views, focal):
    # Estimate a baseline using independent image correspondences, without prescribed turn angles.
    best = None
    for a in range(min(5, len(views) - 4)):
        for b in range(a + 2, min(a + 8, len(views))):
            ids = sorted(views[a].keys() & views[b].keys())
            if len(ids) < 25:
                continue
            u, v = [np.stack([views[k][i] for i in ids]) for k in (a, b)]
            if np.median(np.linalg.norm(u - v, axis=1)) * focal < 5:
                continue
            E, mask = cv.findEssentialMat(u, v, np.eye(3), method=cv.RANSAC, prob=0.999, threshold=1.3 / focal)
            if E is None or E.shape != (3, 3):
                continue
            good, R, t, mask = cv.recoverPose(E, u, v, np.eye(3), mask=mask)
            angle = np.degrees(Rotation.from_matrix(R).magnitude())
            if 25 <= angle <= 80 and good >= max(22, len(ids) * 0.8):
                score = good * math.sin(math.radians(angle))
                if best is None or score > best[0]:
                    best = score, {a: np.eye(3, 4), b: np.column_stack((R, t))}
    if best is None:
        raise ValueError("No reliable sideways camera baseline. Walk around the tree instead of pivoting.")
    return best[1]


def estimate_pose(frame, xyz, focal):
    common = sorted(frame.keys() & xyz.keys())
    if len(common) < 15:
        return None
    a, b = np.stack([xyz[i] for i in common]), np.stack([frame[i] for i in common])
    ok, r, t, good = cv.solvePnPRansac(a, b, np.eye(3), None, iterationsCount=150,
                                        reprojectionError=2.8 / focal, confidence=0.999)
    if not ok or len(good) < max(14, 0.7 * len(common)):
        return None
    ix = good.ravel()
    r, t = cv.solvePnPRefineLM(a[ix], b[ix], np.eye(3), None, r, t)
    cam = np.column_stack((cv.Rodrigues(r)[0], t))
    if np.any(project(cam, a[ix])[1] <= 0):
        return None
    return cam


def solve(raw, w, h, focal, n):
    if not np.isfinite(focal) or not 0.5 * max(w, h) <= focal <= 3 * max(w, h):
        raise ValueError("Provide the calibrated focal length in pixels for this video resolution")
    cv.setRNGSeed(18)
    views = [{i: (p - [w / 2, h / 2]) / focal for i, p in hits.items()} for _, hits in raw]
    tracks = {}
    for k, frame in enumerate(views):
        for i, p in frame.items():
            tracks.setdefault(i, {})[k] = p
    poses = seed_pair(views, focal)
    for _ in range(12):
        xyz = triangulate(poses, tracks, focal)
        added = {k: cam for k, frame in enumerate(views) if k not in poses
                 and (cam := estimate_pose(frame, xyz, focal)) is not None}
        if not added:
            break
        poses.update(added)
    if len(poses) < max(10, 0.85 * len(views)):
        raise ValueError(f"Camera tracking incomplete ({len(poses)}/{len(views)} views)")
    for _ in range(3):
        xyz = triangulate(poses, tracks, focal, 3)
        poses = {k: cam for k in poses if (cam := estimate_pose(views[k], xyz, focal)) is not None}
    if len(poses) < max(10, 0.85 * len(views)):
        raise ValueError("Too few cameras survived refinement")
    # Reserve a view per LED for verification. A position must predict an observation not
    # used to triangulate it. Camera poses are shared, so this is not ground-truth accuracy.
    verify, fit = {}, {}
    for i, track in tracks.items():
        ks = sorted(track.keys() & poses.keys())
        if len(ks) < 4:
            continue
        key = ks[len(ks) // 2]
        verify[i] = key
        fit[i] = {k: track[k] for k in ks if k != key}
    points = triangulate(poses, fit, focal, 3)
    valid, errors = {}, []
    for i, p in points.items():
        k = verify[i]
        uv, depth = project(poses[k], p[None, :])
        err = float(focal * np.linalg.norm(uv[0] - tracks[i][k]))
        if depth[0] > 0 and err <= 2.5:
            valid[i] = p
            errors.append(err)
    if len(valid) < 20:
        raise ValueError("Too few independent LED checks passed")
    cloud = np.stack(list(valid.values()))
    center = np.median(cloud, axis=0)
    cameras = np.stack([-c[:, :3].T @ c[:, 3] for _, c in sorted(poses.items())])
    # Estimate up from camera axes. The first accepted viewpoint sets the front.
    up = -np.mean([cam[1, :3] for cam in poses.values()], axis=0)
    up /= np.linalg.norm(up)
    front = cameras[0] - center
    front -= up * (up @ front)
    front /= np.linalg.norm(front)
    axes = np.stack([np.cross(up, front), up, front])
    local = (cameras - center) @ axes.T
    angles = np.arctan2(local[:, 0], local[:, 2])
    gaps = np.diff(np.r_[np.sort(angles), np.min(angles) + math.tau])
    span = float(360 - np.degrees(gaps.max()))
    length = np.ptp(cloud @ up)
    if not np.isfinite(length) or length < 1e-5:
        raise ValueError("Degenerate tree geometry")
    local_cloud = (cloud - center) @ axes.T / length
    local_cloud[:, 1] -= local_cloud[:, 1].min()
    if not np.all(np.isfinite(local_cloud)):
        raise ValueError("Invalid coordinates")
    p90 = float(np.percentile(errors, 90))
    reasons = []
    if span < 260:
        reasons.append("insufficient angular coverage")
    if len(valid) < n * 0.90:
        reasons.append("less than 90% verified depth")
    if p90 > 1.8 or len(valid) < 0.95 * len(points):
        reasons.append("inconsistent held-out observations")
    if np.max(np.linalg.norm(local_cloud[:, [0, 2]], axis=1)) > 0.8:
        reasons.append("implausible tree proportions")
    report = dict(views=len(views), poses=len(poses), verified=len(valid), total=n,
                  spanDegrees=round(span, 1), p90Pixels=round(p90, 2), rejected=reasons)
    return report, dict(zip(valid.keys(), local_cloud))


def assess(raw, w, h, focal, n):
    report, points = solve(raw, w, h, focal, n)
    if not report["rejected"]:
        # Calibration is an input, never guessed from a phone model. Look for contradictory
        # evidence by fitting two alternate lenses. Never substitute a better-looking guess.
        for ratio in (0.9, 1.1):
            try:
                other, _ = solve(raw, w, h, focal * ratio, n)
            except (ValueError, cv.error, np.linalg.LinAlgError):
                continue
            if (not other["rejected"] and other["verified"] >= report["verified"]
                    and other["p90Pixels"] < 0.78 * report["p90Pixels"] - 0.04):
                report["rejected"].append("check focal length: a different calibration fits substantially better")
                break
    return report, points


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path)
    parser.add_argument("--leds", required=True, type=int)
    parser.add_argument("--focal-px", required=True, type=float)
    args = parser.parse_args()
    try:
        raw, w, h = read_video(args.video, args.leds)
        report, _ = assess(raw, w, h, args.focal_px, args.leds)
        print(json.dumps(report, indent=2))
        if report["rejected"]:
            raise SystemExit(2)
    except (ValueError, cv.error, np.linalg.LinAlgError) as e:
        parser.exit(2, f"Rejected: {e}\n")


if __name__ == "__main__":
    main()
