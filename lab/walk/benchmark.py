"""Replayable, synthetic *video* tests. The decoder receives pixels, count and focal length only."""
import argparse
import json
import tempfile
from pathlib import Path

import cv2 as cv
import numpy as np
from scipy.spatial.transform import Rotation

from walk import labels, read_video, assess, PERIOD, SYMBOLS

W, H, F, FPS = 480, 720, 1100., 30


def render(file, seed, n, cycles, arc, shake, smear):
    rng = np.random.default_rng(seed)
    y = 1 - np.sqrt(np.linspace(1, 0.005, n))
    radius = (0.305 - 0.26 * y) * rng.uniform(0.82, 1.15, n)
    a = 74 * y + rng.normal(0, 0.09, n)
    tree = np.stack([radius * np.sin(a), y - 0.5 + rng.normal(0, 0.012, n), radius * np.cos(a)], axis=1)
    words = labels(n)
    colours = np.vstack([np.eye(3) * 195 + 18, [164, 164, 164]])
    movie = cv.VideoWriter(str(file), cv.VideoWriter_fourcc(*'mp4v'), FPS, (W, H))
    if not movie.isOpened():
        raise ValueError("MP4 encoder unavailable")
    prev = np.zeros((H, W, 3), np.uint8)
    frames = int((cycles + 1) * PERIOD * FPS)
    try:
        for k in range(frames):
            time = (k + 0.5) / FPS
            frac = time / (cycles * PERIOD)
            theta = np.radians(arc) * (frac + 0.012 * np.sin(13 * frac))
            c, s = np.cos(theta), np.sin(theta)
            d = 2.22 + 0.075 * np.sin(time * 0.7)
            C = np.array([s * d, 0.055 * np.cos(time * 0.93), c * d])
            tilt = [0.022 * np.cos(time * 0.93), 0.008 * np.cos(time * 1.4), 0.036 * np.sin(time * 1.1)]
            R = Rotation.from_rotvec(tilt).as_matrix() @ np.array([[c, 0, -s], [0, -1, 0], [-s, 0, -c]])
            xyz = (tree - C) @ R.T
            xy = (xyz[:, :2] / xyz[:, 2:]) * F + [W / 2, H / 2] + rng.normal(0, shake, 2)
            visible = (tree[:, 0] * s + tree[:, 2] * c) / radius
            # Soft back-side occlusion, per-cycle obstructions, a few spurious reflections.
            vis = np.clip(0.55 + 1.8 * visible, 0.055, 1)
            if k % 39 == 0:
                blocked = rng.random(n) < 0.035
            vis[blocked] = 0.06
            slot = (k // 3) % (SYMBOLS + 1)
            colour = colours[words[:, slot - 1]] if slot else colours[3]
            rgb = np.clip(colour * vis[:, None] * (0.94 + 0.12 * np.sin(time)), 0, 255).astype(np.uint8)
            image = np.zeros_like(prev)
            for i in np.flatnonzero(vis > 0.1):
                x, y0 = np.rint(xy[i] * 16).astype(int)
                bgr = tuple(map(int, rgb[i]))
                cv.circle(image, (x, y0), 32, bgr, -1, cv.LINE_AA, 4)
                if i % 37 == 5:
                    cv.circle(image, (x + 241, y0 + 320), 26, tuple(int(q * 0.52) for q in bgr), -1, cv.LINE_AA, 4)
            image = cv.GaussianBlur(image, (5, 5), 0.9)
            prev = cv.addWeighted(image, 1 - smear, prev, smear, 0)
            noise = np.empty_like(image)
            cv.randn(noise, (9, 9, 9), (3, 3, 3))
            movie.write(cv.add(prev, noise))
    finally:
        movie.release()
    return tree


def error_cm(tree, points):
    # The reconstruction has no absolute world origin or metric scale. Align by a proper
    # similarity transform, never a reflection. Keep LED indices fixed throughout.
    truth = tree[list(points)]
    a = np.stack(list(points.values()))
    a -= a.mean(axis=0)
    b = truth - truth.mean(axis=0)
    rot, _ = Rotation.align_vectors(b, a)
    fit = rot.apply(a)
    fit *= np.sum(fit * b) / np.sum(fit ** 2)
    return np.linalg.norm(fit - b, axis=1) * 180


def run(file, seed, n, cycles, arc, shake, smear):
    cv.setRNGSeed(seed)
    tree = render(file, seed, n, cycles, arc, shake, smear)
    views, w, h = read_video(file, n)
    print('Decoded views:', len(views), 'median IDs:', np.median([len(v) for _, v in views]), flush=True)
    report, points = assess(views, w, h, F, n)
    err = error_cm(tree, points)
    report.update(medianCm=round(float(np.median(err)), 2), p90Cm=round(float(np.percentile(err, 90)), 2),
                  worstCm=round(float(err.max()), 2))
    print(json.dumps(report), flush=True)
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seed', type=int, default=7)
    parser.add_argument('--leds', type=int, default=373)
    parser.add_argument('--cycles', type=int, default=32)
    parser.add_argument('--arc', type=float, default=360)
    parser.add_argument('--shake', type=float, default=0.24)
    parser.add_argument('--smear', type=float, default=0.15)
    parser.add_argument('--keep', type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        file = args.keep or Path(tmp) / 'moving.mp4'
        if file.exists():
            parser.error('Output file already exists')
        try:
            result = run(file, args.seed, args.leds, args.cycles, args.arc, args.shake, args.smear)
        except (ValueError, cv.error, np.linalg.LinAlgError) as e:
            parser.exit(2, f'Rejected: {e}\n')
        if result['rejected'] or result['p90Cm'] > 3 or result['worstCm'] > 10:
            raise SystemExit(2)
