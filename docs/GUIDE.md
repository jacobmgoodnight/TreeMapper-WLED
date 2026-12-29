# TreeMapper guide

[Project overview](../README.md) · [Quick start](../QUICKSTART.md) · [Scanning](#scanning) · [Layouts](#layouts) · [Troubleshooting](#troubleshooting)

## Run it

Needs Node.js 22 or newer. New here? Read [QUICKSTART.md](../QUICKSTART.md) first.

On Windows, double-click **start-treemapper.bat** (it installs what it needs on the first run). On a Mac or Linux, run `sh start-treemapper.sh`. Or by hand:

```bash
npm ci
```

```bash
npm start
```

The terminal prints `https://<lan-ip>:8443` and a QR code. Scan it with the phone (same Wi-Fi).

## TreeMapper Studio

[Open the online demo](https://jacobmgoodnight.github.io/treemapper-studio/) to browse 40 scenes on a simulated 480-LED tree. Drag to rotate, adjust speed, size and sparkle, then use **Share** to copy a design link. Anyone with the link can see the design. Studio remembers the last design in this browser. The hosted app can be installed from a supported browser and used offline after it finishes caching on the first visit.

### Bring a design home

1. Start TreeMapper on the computer connected to your home network. This server also works as the local connector. Keep it running while you use the real tree.
2. Join the same Wi-Fi on your phone. In Studio, choose **Open on my tree**. Enter the HTTPS address printed for your phone by TreeMapper. Use the computer's address, not the WLED address. Only check **Remember** on a device you trust.
3. Choose **Review in TreeMapper**. Your browser opens the local app, where you can rename the scene and **Save a copy** or **Cancel**. If your browser asks about the local certificate, check that the address matches the computer and follow the setup instructions below.
4. Open **Play** to preview the saved scene on your map. A running show continues until you deliberately switch it. Saved scenes and playlists are preserved.

For a completely local session, open **Play → Open Studio demo** or visit `/studio/` on your TreeMapper computer. You can also paste a shared link in **All 40 scenes → Load code**. The preview uses the same effect engine with a sample tree and bundled palettes. Appearance will vary with LED placement and controller palettes.

GitHub Pages serves the simulator. The public link contains the built-in scene ID and three numeric settings. Your connector address stays in your browser and the handoff uses a URL fragment. Scanning, video decoding, saved maps and live WLED control stay on your home network. Keep port 8443 private. Studio does not provide remote control over the internet.

### Publishing Studio updates

Run `npm test` and `npm run build:studio`. The standalone website is in `dist/studio/`. Only the files listed in [the build script](../scripts/build-studio.js) and the generated offline worker belong in the web bundle. Never publish the parent `dist/` folder or your local data.

Maintainers with write access to the [public demo repository](https://github.com/jacobmgoodnight/treemapper-studio) can run `npm run publish:studio` after reviewing the build. This command uses Git and the authenticated GitHub CLI to publish a separate commit of static files. GitHub Pages deploys from the public repository's main branch. Close old Studio tabs and reopen after the next release to activate a downloaded update.

## Try the simulator

After installing dependencies, start the simulator on your computer.

```bash
npm run dev
```

Open <http://localhost:8080>. TreeMapper provides a simulated WLED controller and camera, so you can try scanning, inspect the map, and preview effects. Use `npm run sim` to serve the simulator over HTTPS for access from a phone on the same Wi-Fi.

## Commands

| Command | What it does |
|---|---|
| `npm test` | the test suite: reconstruction math, layouts, compositor, DDP packets, detection, and the full pipeline against the simulator |
| `npm run dev` | simulator + plain HTTP on `http://localhost:8080` (desktop development; camera only works on localhost) |
| `npm run phase0 -- --host <address>` | capability test from the terminal (`--passive` for read-only, `--sim` for the simulator) |
| `npm run presets` | check `presets.json` on the controller against the backups; `-- --restore` puts the backup back, verified |
| `node server/index.js --port 9443` | another port |

Why a server at all: the phone camera needs a secure (https) page, and an https page is not allowed to
call `http://wled…`. So this small Node server serves the page over https with a self-signed
certificate and proxies every WLED call. It also sends the realtime stream (browsers cannot send UDP).

## Trusting the certificate

The certificate is created on first start in `data/cert` (valid 800 days, re-created if the computer's
IP address changes). The phone shows a warning once.

**iPhone / iPad (Safari)**
1. Open the https address. Tap *Show Details* → *visit this website* → *Visit Website*.
2. If the camera still refuses, install the certificate: open `https://<lan-ip>:8443/treemapper-cert.crt`,
   allow the profile download, then *Settings → General → VPN & Device Management → TreeMapper (local) →
   Install*, then *Settings → General → About → Certificate Trust Settings →* switch on *TreeMapper (local)*.
3. Allow camera access when asked (or *Settings → Safari → Camera → Allow*).

**Android (Chrome)**
1. Open the https address. Tap *Advanced* → *Proceed to … (unsafe)*.
2. Allow camera access. If it was blocked earlier: lock icon in the address bar → *Permissions → Camera*.

It is your own computer on your own network; the warning only says the certificate was not issued by a
public authority. There is no login, so do not expose the port to the internet.

## The flow

The app opens in a **simple view** that shows only the essentials, plus a "Step n of 4" guide for a first
run. *Show all options* (bottom of every page) brings back every setting described below; *Simpler view*
hides them again.

1. **Connect**: WLED address (or *Find on network*) and the tree height. Before a scan, the
   LED count is taken from WLED. All options: number of views, turn direction, **capability test**,
   presets safety net, simulator.
2. **Scan**: one pass per view, one LED at a time (see "Scanning"). Phone on a tripod. All options: fast
   coded scan, video, scan tuning.
3. **Check**: the tree in 3D, the **Facing test**, the vertical sweep and *Mirror map*. All options:
   outliers, dragging pixels, lighting one pixel, angle / spiral / string sweeps, downloads.
4. **Play** (TreeMapper does the work): scenes, the scene playlist, *Edit this scene* (layers,
   masks), the front of the tree, brightness and a sleep timer. `/remote.html` is the big-button control
   page for the evening.
5. **WLED** (WLED does the work, the computer can be off): put the maps on WLED,
   then build preset shows that use them. All options: map settings, 2D matrix, segment layers.

Everything is stored in `./data` (scans, `pixels.json`, `pixels.csv`, layouts, scenes, backups), so
the reconstruction can be re-run without rescanning.

## Scanning

**During capture.** Turn on *Speak positioning tips* for optional audio guidance on supported browsers. After two usable angles, rotate the coverage preview with the slider. Green bulbs have measured depth, amber bulbs need more information and red bulbs have conflicting heights that prevent reliable placement. The preview uses the current views and updates during capture. The final reconstruction can adjust angles and reject outliers.

**After capture.** In *Check*, choose *Find the best view to scan again*. If a bulb appeared at conflicting heights, it can be retried even if every camera pass detected it. Return to the suggested camera position and use *Retry*. TreeMapper checks the reference LEDs before and after capture. It tests the new readings against the other views and keeps the old readings where the retry failed. If a retry loses existing triangulated positions, it is rejected.

**Before replacing a map.** The browser compares the saved and proposed results, including estimated depth, rejected heights and fit error. Cancel keeps the active map. For a targeted retry, Cancel also keeps the original camera measurements. A full re-scan of a view replaces its raw measurements separately. Check the front of the tree with the Facing test after saving.

### One LED at a time (default, recommended)

This is the method [WLED-Mapper](https://github.com/eoncire/WLED-Mapper) uses from a phone browser,
re-implemented here (that repository has no licence file, so no code was copied):

- One **dark picture** of the tree, taken again every 30 LEDs in case the room light changes. It is only
  taken once two pictures a moment apart agree (no LED still glowing, exposure no longer drifting).
- Then **each LED on its own**. The brightest new spot compared with the dark picture is that LED:
  brightness is half luma and half the strongest colour channel, a small overall exposure shift is
  removed, the spot must stand out from the background noise, and its position is the centre of the
  bright core (the window re-centres and grows for a big blooming LED).
- With only one LED lit the room stays dark, so an iPhone's **automatic exposure has nothing to react
  to**. That is why this works in a web page even though the page cannot lock the exposure.

One thing is added to WLED-Mapper's fixed 200 ms wait: an iPhone hands the page its pictures late, so
a fixed wait that is too short puts every LED at its neighbour's position. Here each LED is taken once
the picture shows a new spot **in two frames in a row** that is **not where the LED before it was**,
and the camera's delay is learned from the LEDs already found. No camera check runs before the scan.
On a simulated iPhone-like camera (300 ms late, exposure jumps, repeated frames), a view found 192 LEDs
against 190 with a perfect camera, with every LED in the same spot (median difference 0.02 px). About
0.3–0.6 s per LED, so 2–4 min per view for 373 LEDs.

- **Check framing / Check position** light 40–72 test LEDs spread along the string (20–35 s). This
  replaces the old camera check: it shows how many were seen and the camera's delay, checks framing,
  and for later views compares distance and aim with view 1.
- **Test one LED:** select an LED by its physical index and compare its lit picture with the dark baseline.
  The overlay shows the strongest change, while the readings show signal, background noise, and clipping.
- **Detection area:** drag a box around the tree on the camera picture, and anything outside it
  (a window, a TV, a reflective floor) is ignored. *Clear area* removes it.
- **Detection threshold** (Scan settings, default 30 on a 0–255 scale): lower it if dim LEDs are missed,
  raise it if reflections are taken for LEDs.
- If no test LED is seen, or a view finds very few, the dark picture is saved in `data/debug` for diagnosis.
- **Show on tree** (after a view, also from WLED-Mapper): the tree itself lights the LEDs found in that view
  green and the rest red. From the camera's spot the red ones should be on the far side or behind
  branches; *◀ Missed / Missed ▶* lights them one at a time. *Lights off* hands the tree back to WLED.
- The camera picture draws a faint line along the string from each found LED to the next, so a
  misplaced LED stands out as a long jump.

### Record a video

A web page cannot lock an iPhone camera's exposure, and the pictures it gets can arrive late, repeated
or smeared by the phone's low-light processing; on a real iPhone the coded live scan saw the tree switch
halves as "no change". The video scan avoids timing altogether: the page records the tree while it
plays a light sequence and the computer decodes the recording:

1. **Start the light sequence** (Scan tab). The tree loops: a marker (all off / all on in a fixed rhythm),
   then every code pattern of the coded scan (both complementary halves of each bit, so the total light
   stays constant), each held 0.5 s. One cycle is about 14 s for 373 LEDs. Leave it running for all views.
2. **Record with the Camera app**: phone on the tripod, Video mode, 1x lens, whole tree in view. Tap and
   hold on the tree for **AE/AF LOCK** and drag the exposure down a little. Record about 30 s
   (two cycles) without touching the phone.
3. **Upload** the video for that view (photo library, or "Take Video" straight from the page). The
   computer decodes it with **ffmpeg** (`winget install Gyan.FFmpeg`): it finds the marker, averages the
   settled frames of every pattern over all cycles, and decodes each bit from its two halves. The result
   shows the tree with the found LEDs ringed; the view is saved and the next view is selected.

TreeMapper checks that LED positions stay aligned throughout the recording. If the phone moves too
much, the image is unclear or too few LEDs can be identified reliably, the saved view stays unchanged.
When replacing a view in the browser, compare the preview and reliable LED counts before choosing
**Replace view**. **Cancel** keeps the original. The iPhone app's automatic save also keeps the
original if the new recording finds over 15% fewer reliable LEDs.

Nothing in the recording is time-critical, so camera delay does not matter. The last few videos are kept
in `data/videos/` for diagnosis.

### Fast coded mode (live in this page)

**Fast coded.** Like Twinkly's phone mapping, every LED blinks its own on/off code at the same
time. For 373 LEDs that is 23 camera frames per view (one dark frame, then each of 11 code bits shown
twice: once with the LEDs whose bit is 1, once with the others). Comparing the two frames of each pair
decides the bit, so a dim LED reads as well as a bright one. Two check bits and an "isolation" test
reject LEDs that overlap a neighbour or a reflection. Then only the misses whose string neighbours
*were* found are lit one at a time (they are on the front, just hidden behind another LED); long runs
of misses are on the far side and are left to the other views. Six decoded LEDs are spot-checked one at
a time; if two disagree the view falls back to thorough mode by itself.

Many LEDs switch at once, so the camera's automatic exposure reacts. This mode needs the camera check
(the tree switching halves), which iPhone browsers often fail. Use *One LED at a time* there.

Measured on the simulator (373 LEDs, a camera 3 tree-heights away, LEDs hidden in branches,
reflections):

| | Lighting time | Map error (median) | 90% of LEDs within |
|---|---|---|---|
| One at a time (old fixed-wait version), 3 views | ≈ 6.5 min | 9.6 cm | 13.1 cm |
| Fast, 3 views | ≈ 2 min | 8.4 cm (fewer LEDs seen twice) | 14.4 cm |
| Fast, 4 views | ≈ 2.7 min | 4.3 cm | 7.2 cm |

(Measured before the one-at-a-time scan was rebuilt; its accuracy per LED is the same, and with 4 views
it sees each LED from more sides.)

### LEDs on the back of the tree

A back LED that glows through the branches still shows up at the right spot in the picture: the
camera sees its position across, not its depth. Depth comes from combining views, so it is still useful,
just dimmer and blurrier. How each mode treats it:

- Every observation carries a confidence (brightness, sharpness, how clearly it beats anything else
  in the picture). Dim glow-through spots count for less in the 3D solve.
- In the fast scan a back LED behind a front LED is outshone by it: the code reads the front LED and
  the back one is left to a view where it faces the camera. With 4 views at 90° almost every LED faces
  two of them.
- When views disagree about an LED (a reflection, or a neighbour's glow taken for it), the least
  trusted view is dropped for that LED and it is solved again.
- Which side faced which camera also tells the app which way the tree was turned, so a mirrored map
  is corrected automatically.

### Tripod required

Scanning only starts after you confirm the phone is on a tripod or resting on something solid.
Moving a hand-held phone by even a few pixels between frames puts every LED in the wrong place.

- On phones with motion sensors the scan waits until the phone has been still for 2 seconds. It
  **pauses by itself if the phone moves** (on an iPhone, allow "Motion & Orientation" when asked).
- Four clearly detected LEDs are kept as references. After a bump, and at the end of every view, they
  are lit again and compared with where they were. If the picture shifted more than about 2 pixels the
  view is marked and you are asked to re-scan it.
- A fast scan's coded frames that were interrupted by movement are simply taken again (about 6 s).

A phone clamp on a chair back, a stack of books or a music stand works too. Tapping the screen nudges
it: that is fine, the scan waits until it is still.

### Getting the angles right

The camera cannot measure how far the tree was turned precisely: with LEDs seen from two sides only,
any angle fits the data unless the tree is assumed to be a neat cone, and real trees are not. So the
angle is measured with the phone's **gyroscope** (the *turn meter*, typically within 1–3°), or set by
marks. Choose on the Scan tab under *Between views*:

- **I turn the tree** (tripod stays put):
  - **Turn meter, one phone.** After a view, take the phone off the tripod, lay it flat on the tree
    stand (or tape it to the pot), tap *Measure the turn (phone rides on the tree)*, turn the tree until
    the number is green, tap *Done* and put the phone back on the tripod. Small differences in where it
    sits afterwards are corrected automatically. The phone must turn **with** the tree: left on the
    tripod it sees no turn at all, so a reading more than 35° from the planned angle is refused on *Done*
    and ignored by the map (the planned angle is used, and the Check tab says so).
  - **Turn meter, second phone** (easiest): open [/turn.html](../public/turn.html) on another phone, lay it
    on the tree stand with the tree at its view 1 position and tap *Start*. Turn until it shows green; the
    scanning phone picks up the reading by itself.
  - **Angle ring** ([/angle-ring.html](../public/angle-ring.html)), or tape marks on the pot at equal
    spacing: turn until the next number meets the arrow. No reading is stored then; the planned angle
    is used and fine-tuned from the data.
- **I move the camera around it** (tree stays put): the meter runs on the scanning phone itself,
  starting when view 1 is scanned. Carry the tripod round until it shows the target, same distance and
  height, aimed at the trunk. Aiming slightly off the trunk is corrected from where the LEDs appear.

While the phone lies still the meter ignores slow sensor drift. The reading is stored with each view
(the view chips show "meter 89°") and the map uses it. When every view has a reading the map trusts
them as they are; otherwise the planned angles are fine-tuned from the data (string neighbours must
stay close together). That fine-tuning is weak: in simulator tests it left 5–15° errors in place, and
on a real tree it wandered up to 25° in random directions. So it is only used when two halves of the
string (alternating blocks of 16 LEDs) agree on the result within 12°; otherwise the planned angles
stay. A meter reading or the ring matters.

**Glows.** A LED on the far side often still "shows up": its light hits a branch or a neighbouring bulb,
which is then detected in the wrong place. Height does not change when the tree turns, so before
solving, each LED keeps only the largest group of views that agree on its height (about 6% of the
tree's height in the picture, a bit more towards the top and bottom for perspective). The Check tab says
how many detections were ignored. It is loose on purpose: on a real tree, views disagree by 10–30 px
anyway (branches shift when the tree is turned by hand), and a strict check cost more than it gained.

**Which way round.** Front and back can only be told apart by which camera sees each LED best. On a
tree where every LED is visible from everywhere, the Check tab says so: run the *Facing test*. It lights
only the half of the tree that faced the phone in view 1. Walk a quarter of the way round and look from
the side; if the lit half faces away from the view-1 spot, tap *Mirror map* and upload the layouts
again. Mirroring swaps front and back; left and right as seen from view 1 are measured in its picture
and stay put. (The Angle sweep is a poor check for this on a see-through tree: you see the band on the
far side too, moving the opposite way.)

**Check position** (before each view: about 30 s of single test LEDs, or 6 s in the coded mode; nothing
saved) still checks what the LEDs *can* tell:
- **not turned yet** (the LEDs are exactly where they were) or turned the **wrong way**;
- **distance:** about 5% closer or farther than view 1, read from how big the tree looks;
- **aim:** whether the trunk moved left/right or up/down in the picture;
- with a turn meter reading, how far it is from the target.

**Check framing** (view 1) tells you if LEDs are cut off at the edge or the tree is too small in the
picture.

### Camera delay

Phone cameras deliver frames 100–300 ms after the light changes. One LED at a time learns the delay from
the LEDs it finds and never takes a picture that still shows the previous LED (see above). The coded
mode measures it before the first pass (half the LEDs on and off, three times). The Scan settings card
shows the value.

### Other tips

- **Dark room.** Curtains closed, other lights and screens off.
- 2 to 4 m away, at about half the tree's height, whole tree in frame with a little margin.
- **Short exposure.** LEDs should be small sharp dots, not blobs. Tap *Lock exposure / focus* after the
  guide pixels are on. Chrome on Android can usually lock exposure, focus and white balance; Safari on
  iPhone often cannot, and the app says so. In that case a dark room matters more.
- **Reflections.** Baubles, tinsel, windows, a TV or a glossy floor mirror the LEDs. They are usually
  dimmer and rejected; cover mirrors and screens behind the tree if many pixels are flagged.
- You can pause, resume, re-scan one view, or re-scan only the LEDs that were not found. Progress is
  saved during the scan and when it is interrupted.
- If the Facing test on the Check tab lights the half facing away from the view-1 spot, tap **Mirror map**.

## Layouts

On the Check tab, **Find the best view to scan again** suggests a saved view with weak LEDs near known
ones. A targeted retry keeps its original measurements and saves new detections only if the camera
matches the original view at both ends.

For a front-facing display, finish one camera view and choose **Build front 2D from this view**.
The grid keeps the camera image's proportions and uses the physical indices of the LEDs it can see.
Preview the grid and upload it from the WLED tab. Build a 3D map to get the full set of layouts.

| | Layout | What 1D / 2D effects do | Needs |
|---|---|---|---|
| L0 | Native | exactly what WLED does today, **no ledmap** | nothing |
| L1 | Height | run bottom to top | `ledmap1.json` |
| L2 | Angle | run around the circumference | `ledmap2.json` |
| L3 | Spiral | climb an even spiral, however the string was wound | `ledmap3.json` |
| L4 | Front 2D | picture plane facing the viewer, gaps as `-1`, back hidden or mirrored | `ledmap4.json` + 2D matrix |
| L5 | Cylinder 2D | angle × height unwrap, seam at the back | `ledmap5.json` + 2D matrix |
| L6 | Mix (bonus) | first half of the map = every other pixel in string order, second half = the rest by height: two segments give two orderings at once | `ledmap6.json` |

The first slot is configurable; `ledmap.json` (WLED's default map) is never used. Files are exactly
`{"n":"…","map":[…]}` with `-1` for gaps.

**Preview 2D on tree.** Open either 2D layout under **Show all options** and preview it before uploading.
Watch for a green band moving across the tree and an amber band moving down. The preview restores the
previous WLED state when it ends.

**The 2D matrix setting.** WLED only runs 2D effects when the controller is configured as a 2D
matrix, and that setting changes what WLED's default segment is. Because of your rule "never break the
default behaviour", TreeMapper does not switch it on by itself: the WLED tab explains the
consequences, shows exactly what to enter by hand, and offers a confirmed button that sets it after
backing up `cfg.json`. It posts WLED's own *Config > 2D* settings form, as WLED-Mapper does (with the
older `cfg.json` route as a fallback), reboots and reads the result back. **Back to 1D strip** undoes
it the same way. You do not need it for the Play tab.

**Grid size.** Placement sends a pixel whose cell is taken to the nearest free cell, searching outwards
(WLED-Mapper's method); only a full grid drops pixels. *Fit grid size to the tree* sets both 2D layouts
to about 3 cells per LED facing the viewer, in the tree's proportions. That means fewer collisions than a
tight grid, and less work for WLED than the default 32 × 64, and one matrix setting serves both layouts.
The tree's width is taken from the 98th percentile of the distance from the trunk, so one stray pixel
cannot squeeze the picture into the middle columns.

## Which mode should I use?

These measurements came from a single 373-LED controller running WLED 0.15.1. Check your controller with the capability test before choosing a mode.

- **Ledmap switching works**: about 39 ms per switch, confirmed by reading the state back; 17 slots
  accepted. New maps only show in WLED's own dropdown after a reboot.
- **Overlapping segments do not blend on 0.15.1**: the upper segment simply covers the lower one and
  segment opacity only dims it. **Alternating-pixel (interleaved) segments work.**
- **Realtime works**: DDP and UDP both accepted, 60 fps confirmed, WLED returns to what it was doing
  2.5 s after a stream stops, and an explicit stop takes about 35 ms.

| You want | Use | Why |
|---|---|---|
| WLED's own effects exactly as today | **Normal** button, or your own presets | no ledmap, nothing changed |
| WLED's own effects, but running up the tree / around it / up a spiral | **WLED tab**, preset show, with L1 to L3 | plain ledmaps; no settings change; works without this app running |
| A timed show: native wrap, then another ordering, then another | **WLED tab**, preset show | every preset names its ledmap and the show can end on "TM Back to native"; choose fade around switches if you see a flicker |
| Two WLED effects at once inside WLED | **WLED tab**, segment layers (all options) | on WLED 0.15.1 that means side-by-side ranges, alternating pixels, or the Mix layout (L6); true overlay blending is not available in this firmware (WLED 16 adds per-segment blend modes, and the editor offers them automatically if you update and re-test) |
| A wrap-around effect **and** a viewer-facing effect at the same moment, or any real blending | **Play tab** | only the realtime engine knows each pixel's full position and blends layers (normal, add, screen, multiply, max) with masks, so one layer can run in string order on the back while another draws text or fire on the front |
| Viewer-facing text, pictures, fire, plasma without changing any WLED setting | **Play tab** | rendered here, streamed in native order |
| WLED's own 2D effects on the tree | mode A or B with L4 / L5 | needs the 2D matrix opt-in described above |

Mode C needs this server running and Wi-Fi to the controller; modes A and B live inside WLED and keep
going when the computer is off.

**Effects that use the 3D map** (Play tab), with a Christmas set (Aurora curtains, Gold ribbon, Lava lamp, Vortex, Heartbeat, Fireplace, Christmas pictures, Countdown to Christmas, Snow drift, Icicles, Frost creep, Snow globe, Baubles, Advent candles (one more lit each Sunday of Advent), Tinsel garlands, Trimmed tree, Yule log, Stained glass, Mirror ball) and Christmas palettes (Xmas Classic, Red & Green, Candy Cane, Gold, Icy, Aurora): Fireworks, Expanding Spheres, Sweeping Planes, Rotating
Cones, Orbiting Comets, Double Helix, Rainbow Tumble, Snowfall, Ripples from the Star, Lighthouse,
Barber Pole, and Plasma / Fire / Matrix with the canvas set to *cylinder* (wrapped round the tree) or
*front* (a picture facing the viewer).

### Playing with the tree (Play tab)

- **Scene gallery.** Choose *Browse all scenes* for animated previews on your own tree. Search by name or effect, browse Christmas, Elegant, Relaxing, Party and Kids, or choose *My creations*. Selecting a scene changes the physical lights if streaming is already running.
- **Playlists.** Tap a star to add a scene to the active playlist. Drag entries or use the arrows to change the order. Enter a name and tap *Save playlist* to keep the order, timing, crossfade and shuffle settings on the computer. *Load* replaces the active favourites. Changes to a scene apply wherever it appears.
- **Adjust** (under the picker): Colours, Speed and Size for the whole scene, without opening the layer editor. Size makes the shapes bigger or smaller and fewer or more.
- **✨ Magic wand**: drag a finger on the picture of your tree, or tap *Aim with the phone*, point at the middle of the real tree and tap *Calibrate*. The spot follows where the phone points and leaves a trail. Shake the phone (or tap *Burst*) for sparks. The phone needs motion access; on iPhone the app asks. *❄ Snow globe* puts a snow globe behind the wand: each shake (or Burst) throws the snow up, and it settles in a pile again.
- **🎨 Paint the tree**: paint on the picture of your tree in red, green, gold, white, blue or purple, with an eraser. Choose a Solid, Pulse, Glitter, or Rainbow brush for each stroke. *Turn* paints the other sides. *Save as a scene* keeps the painting and its brush animations, which can be starred, recorded and sent to WLED like any scene. New paintings store the brush strokes relative to the tree’s height, width and chosen front. After each annual scan, set *Front of the tree* and check the design. Different bulb spacing may change fine details. Older paintings still use their original LED indices. Re-record WLED loops after remapping.
- **🖼 Your picture**: choose a photo (JPEG, PNG, HEIC, WebP) or an animated GIF on the phone. It is shrunk to at most 48 × 48 and 48 frames (`shared/picture.js`; our own GIF reader, checked pixel for pixel against Chrome's) and shown on the tree straight away. *Fill the tree* stretches it to the tree's width at every height, *Keep its shape* keeps its proportions, *Wrap all round* goes once round the tree. Also Size, Height, Brightness, Speed, *Leave out the background* (for stickers on white) and *Bulbs at the back too* (the back bulbs show what is behind them from the front, which doubles the detail). *Save as a scene* to star it or send it to WLED; a GIF up to 15 s records as a perfect loop of whole plays, one up to 30 s is recorded whole at a lower frame rate. With about 190 bulbs facing you, bold shapes and simple animations work best; photos come out as patches of colour.
- **Send my favourites to WLED** (Scene playlist card): records every favourite that changed since its last recording, puts it on WLED and adds it to the playlist you pick. Favourites that are already there and unchanged are skipped.

### Recordings: any effect on WLED, with the computer off (WLED 16)

WLED cannot run this app's effects, but WLED 16 can play an animated GIF with its "Image" effect, also on
a plain 1D strip. **Record for WLED** on the Play tab renders the scene you picked as a seamless loop
(5–30 s, 20 frames a second), with one image pixel per LED. You can preview it on the 3D tree exactly as
WLED will play it. **Put on WLED** then uploads the file, read back byte for byte, and saves a preset
"TM ▶ <scene>" that plays it, optionally added to one of your playlists. presets.json is backed up first
and nothing else changes.

- How WLED uses the file (from `wled00/image_loader.cpp`): the segment's **name** is the file name. Images
  can be up to 320 × 320. On a strip the image pixels are laid along the LEDs in reading order, so 373 LEDs
  use a 20 × 19 image. Speed 128 plays as recorded.
- **Perfect loops.** Scenes made of motions that repeat (barber pole, spiral chase, rising rings, gold
  ribbon, heartbeat, Advent candles) are recorded at the shortest length where they come back exactly to
  their start, from 4 s up to the longest loop you set. The speed may be nudged by up to 8% so the cycles fit
  whole frames. There is no seam, and the file is often a third of the size. Scenes with random parts
  (sparkles, snow, fireworks) can't repeat exactly. Their first 1.5 s are blended into the end instead,
  at the length (in the last fifth of the range) where the seam differs least. The recording's list shows
  "perfect loop" where it applies.
- Size: a 15 s blended loop is about 50–120 KB; perfect loops are often 15–35 KB. Check the free space shown on
  the card.
- Loops repeat: random effects (fireworks, snow) replay the same seconds. Front-facing effects are recorded
  for the current *Front of the tree*.
- Re-record after a new scan: a recording only fits the LED count it was made for.
- **Remove from WLED** (next to each recording) deletes its "TM ▶" preset, takes it out of every playlist it is in (keeping the other items in order), and deletes the file to free space. The recording stays on this computer. presets.json is backed up first.

#### Updating to WLED 16

Recording playback requires compatible WLED firmware with image support. Before changing firmware, back up your configuration and presets in WLED. Choose the [WLED release](https://github.com/wled/WLED/releases) for your exact board. After updating, check your settings, then rerun the capability test in **Connect**.

**Front of the tree** (Play tab; the same setting as on the WLED tab and the remote): where people
look at the tree from. 0° is where the phone stood for view 1, so a tripod off to one side, or a tree
that now faces a window, is fixed here rather than by scanning again. *Show the front on the tree*
lights the front half and turns with the slider, so it can be set while watching the tree. Changing it
rebuilds the layouts on this computer; upload them again (WLED tab) so WLED's Front 2D map follows.

### Safe hand-back

- Stop (or closing the server with Ctrl+C) sends WLED out of realtime mode at once and restores the
  ledmap that was active, or loads the preset you chose under *When streaming stops*.
- If the app or the Wi-Fi dies, WLED notices the missing stream and returns to normal by itself after
  its realtime timeout (2.5 s by default).
- Every frame passes a brightness cap and a current limiter before it is sent; WLED's own brightness
  and power limiter still apply on top.
- Realtime frames go through WLED's active ledmap, so the engine switches to ledmap 0 while it streams.

## Phase 0: the capability test

*Setup → Run capability test* (about a minute, the tree flashes test patterns). It

1. reads version, LED count, 2D support and realtime settings;
2. uploads two temporary ledmaps to free slots, switches between them, measures the switch time, then
   deletes them; optionally probes how many slots work. It does **not** write `presets.json` (see
   "Presets safety net" below for why);
3. overlaps a blue segment on a red one and reads the result back through WLED's live view: does the
   top cover, does opacity blend, which blend modes work, do interleaved segments work;
4. if a 2D matrix is configured, runs a 1D effect on a single row, a single column and the whole matrix;
5. streams DDP and UDP realtime at 15/30/45/60 fps, reads the frame rate WLED reports, stops, and
   measures how long WLED takes to return to its previous state; tries both instant-exit methods;
6. restores the state the tree was in.

Then four **visual checks** flash a simple known pattern and ask what you see (does the map really
re-order pixels, is there a flicker on a switch, what colour is the overlap, did the stream hand back).
The report is rewritten to the selected data folder under `docs/wled-capabilities.md`, and the app enables or disables features from
those results. Results from the simulator are never applied to a real controller.

## Presets safety net

An early capability test damaged a preset file on WLED 0.15.1. TreeMapper now uses these safeguards.

- the capability test never writes presets;
- shows are saved by replacing `presets.json` as one file: existing bytes are kept exactly, new presets
  are appended, the result is read back and compared byte for byte, and the old file is put back if
  the controller does not hold exactly what was sent;
- the Connect tab checks the file on every visit and offers a verified restore from `data/backups`.

Run the first command to check existing backups. The second command immediately restores the oldest valid backup for this controller. To choose a specific backup, use **Connect** instead.

```bash
npm run presets
```

```bash
npm run presets -- --restore
```

Or in WLED itself: *Config → Security & Updates → Backup & Restore → Restore presets*, choosing the
backup file. Until the file is restored, avoid saving or deleting presets in WLED's own UI.

## Files

```
server/        index.js (https + QR), app.js (API + proxy), wled.js, capabilities.js (Phase 0),
               scan.js, engine.js (realtime), ddp.js, presets.js (mode A + presets safety net),
               layering.js (mode B), cli-phase0.js, cli-presets.js,
               discovery.js (mDNS), simulator/ (WLED + tree + camera model)
shared/        recon.js, layouts.js, effects.js, compositor.js, palette.js, detect.js, power.js
               (used by the server, the browser preview and the tests alike)
public/        the phone UI and remote.html
test/          node --test
docs/          user guide and screenshots
sim-data/      simulator state, kept separately by default
data/          created at runtime: config, scans, pixels.json/.csv, layouts.json, ledmaps/, scenes.json, backups/
```

## Troubleshooting

| Symptom | What to do |
|---|---|
| "WLED unreachable" | check the address with *Find on network*; phone, computer and controller must be on the same network |
| Camera button says permission denied | allow the camera for this site (see "Trusting the certificate"), reload |
| "The camera needs a secure page" | you opened `http://`; use the `https://` address |
| Very few pixels found | room too bright, tree not fully in frame, exposure too long, or wrong pixel count |
| A pixel is never detected | normal for pixels on the far side; it is filled in from its string neighbours. Use *Re-scan missing* or add a view |
| Map looks mirrored | *Map → Mirror map* |
| Stream starts but the tree does not change | WLED *Config → Sync Interfaces → Realtime*: enable *Receive UDP realtime*; check nothing else is streaming to it |
| Colours look scrambled after a preset show | a ledmap is still active: tap **Normal** |
| Uploaded maps missing from WLED's own ledmap dropdown | reboot the controller once; switching by number works right away |

## Limits worth knowing

- Keep the camera steady during each video or live view. Move the tripod between views or turn the tree.
  The [walk-around experiment](../lab/walk/README.md) has passed simulated video tests. It remains outside
  the app pending validation with real phones and trees.

- Reconstruction assumes a distant camera (orthographic approximation). At 2 to 4 m this costs a few
  centimetres; pixels seen from one direction only are placed on a fitted cone and are the least exact.
- The 3D preview of the WLED tab's show builder uses stand-in animations to show the *ordering*; it does not run
  WLED's effects. *Peek WLED* shows WLED's real output on the mapped tree once something is running.
- The simulator copies the API of a real WLED 16.0.1 (effect, palette and key lists were read from one),
  but how it blends and how long things take is a model.
