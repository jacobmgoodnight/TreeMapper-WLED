# Walk-around mapping experiment

**Offline research only.** TreeMapper still needs a steady phone for each normal scan. This experiment uses a different light sequence. An ordinary tree video or a stationary TreeMapper recording will not work.

The question is whether a moving phone can identify individual LEDs and recover their depth reliably. The decoder prints a diagnostic report. It never uploads a recording, writes a map, fills in missing lights, or connects to a controller. The optional light sequencer is a separate program.

## Try it without a tree

Use PowerShell from the repository root with Python 3.13 and the normal TreeMapper dependencies installed. The Python packages are only needed for this experiment.

```powershell
python -m venv lab/walk/.venv
$env:WALK_PYTHON = (Resolve-Path lab/walk/.venv/Scripts/python.exe).Path
& $env:WALK_PYTHON -m pip install -r lab/walk/requirements.txt

# Generate and decode an MP4. Choose a new filename for each run.
& $env:WALK_PYTHON lab/walk/benchmark.py --keep "$env:TEMP/walk-example.mp4"
& $env:WALK_PYTHON lab/walk/walk.py "$env:TEMP/walk-example.mp4" --leds 373 --focal-px 1100

# Exercise the light sequence separately in the WLED simulator.
node lab/walk/collect.js
```

The 1100 px focal length belongs to the **synthetic camera** at 480 × 720. A physical camera needs its own measured calibration at the exact recording resolution and crop. A phone's lens label alone is insufficient.

## What the decoder checks

Each LED sends a 12-symbol colour code after a white synchronisation pulse. Symbols last 100 ms and the sequence repeats every 1.3 seconds. The decoder follows isolated lights across frames and drops ambiguous tracks and duplicate identities. It estimates the camera positions from shared IDs and triangulates LED locations from separated viewpoints.

For each LED, one observation is held out of the final triangulation. The estimated position must predict that observation within 2.5 pixels. The camera poses are shared across observations, so this check cannot establish real-world accuracy on its own.

A passing report requires, among other checks,

- at least 10 camera poses covering at least 85% of decoded views and 260° around the tree
- verified depth for at least 90% of the configured LEDs
- a 90th percentile prediction error of at most 1.8 pixels on the verified lights
- plausible tree proportions and no strong evidence that a different focal length fits better

An empty `rejected` list means the checks passed. Exit code 2 signals rejection or invalid input. A failed calibration check means the lens needs investigation. Passing it cannot prove the supplied calibration is right.

## Video benchmark

The renderer adds camera motion, partial occlusion, reflections, noise and low-light smear. The decoder sees only the encoded video, LED count and camera calibration. The benchmark aligns the result with the known tree by rotation, translation and uniform scale, keeping the LED IDs fixed. Errors below are for verified LEDs on a simulated 180 cm tree. They are **not estimates of phone accuracy**.

| Run options | Verified LEDs | Camera span | 90th percentile error | Worst error |
| --- | ---: | ---: | ---: | ---: |
| `--seed 7` | 360 / 373 | 346.6° | 0.42 cm | 0.67 cm |
| `--seed 31 --cycles 40 --shake 0.53 --smear 0.3` | 354 / 373 | 349.5° | 0.47 cm | 1.19 cm |
| `--seed 92 --cycles 36 --shake 0.3 --smear 0.2` | 346 / 373 | 348.2° | 0.12 cm | 0.31 cm |

The benchmark also fails if the 90th percentile exceeds 3 cm or any verified light misses by more than 10 cm. Repeat these negative controls with the example file from above. Each should exit with code 2.

```powershell
# Partial arc
& $env:WALK_PYTHON lab/walk/benchmark.py --seed 42 --cycles 20 --arc 110
# Severe shake and smear
& $env:WALK_PYTHON lab/walk/benchmark.py --seed 55 --cycles 20 --shake 3.5 --smear 0.55
# Deliberately incorrect lens calibration for the seed 7 example
& $env:WALK_PYTHON lab/walk/walk.py "$env:TEMP/walk-example.mp4" --leds 373 --focal-px 990
```

## Before enabling this in TreeMapper

Real phone footage remains unverified. Test repeated clockwise and counterclockwise passes across several trees and phones. Compare individual IDs against independently measured lights and a fresh stationary scan. Check hidden lights, shiny ornaments, auto-exposure, rolling shutter, dropped frames and changes in stabilisation crop. Record both false acceptances and rejected good takes. Keep the experiment isolated until repeatability, identity accuracy and rejection of unreliable recordings are demonstrated on hardware.

For a controlled hardware test, use an unmapped 1D DDP string with 40–600 LEDs. Keep the entire tree in view, lock focus and exposure, use a fixed lens and crop, and record a slow full circuit at a constant 30 fps. The decoder assumes centred, rectilinear frames, a short side of at least 240 pixels, 24–65 fps and a clip shorter than three minutes. Variable frame rates and changing crops can invalidate the geometry.

**Flashing lights and walking hazard.** The separate developer command `node lab/walk/collect.js --real` actively changes the configured lights for up to 65 seconds after interactive address confirmation. Keep anyone sensitive to flashing lights away, clear the walking path, stop other streams and have someone monitor the controller. Ctrl+C requests a stop. The sequencer attempts to restore the previous state on exit. Verify restoration manually after any interruption. Only simulator operation has been tested.

For background, see [x-3d-led](https://github.com/reneclaus/x-3d-led) and [OpenCV camera calibration and 3D reconstruction](https://docs.opencv.org/4.x/d9/d0c/group__calib3d.html).
