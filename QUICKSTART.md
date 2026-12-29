# TreeMapper quick start

TreeMapper finds where every LED on your Christmas tree is, using your phone's camera, then plays 3D
effects on it: rings rising up the tree, fireworks, spirals, a colour wheel spinning round it. It works
with a tree whose lights run on **WLED** (an ESP32 or ESP8266 controller). Back up your WLED settings and presets before writing controller files. Use TreeMapper only on a trusted local network.

## What you need

- A computer that stays on while you use the 3D effects (Windows, Mac or Linux) on the same Wi-Fi as
  the tree. The Windows installer includes Node.js. Source installs need [Node.js 22 or newer](https://nodejs.org/).
- A phone, and something to hold it still: a tripod, or a phone clamp on a chair back.
- A dark room for the scan (about 10 minutes for 4 sides).

## Start it

- **Windows x64** — [Download TreeMapper](https://github.com/jacobmgoodnight/TreeMapper-WLED/releases/latest/download/TreeMapper-Windows-x64.exe) and run the installer. Reopen it from the Start menu. See [Windows setup](windows/README.md) for SmartScreen, updates and migrating an existing map.
- **Windows from source** — Double-click `start-treemapper.bat`.
- **Mac / Linux** — Open a terminal in the project folder and run `sh start-treemapper.sh`.

Keep the console open. It shows an address like
`https://192.168.1.20:8443` and a QR code. Scan the QR code with your phone.

The phone warns that the connection is not private. That is expected: the app made its own certificate
so the camera is allowed to work. Tap *Show details / Advanced* and continue. (iPhone: if the camera still
will not start, see [Trusting the certificate](docs/GUIDE.md#trusting-the-certificate).)

## The four steps

The app shows a "Step n of 4" banner at the top and opens on the right tab.

1. **Connect:** type your WLED's address (or tap *Find on network*) and tap *Test connection*.
2. **Scan:** phone on the tripod, 2–4 m from the tree, whole tree in the picture, lights off. Tap *Check
   framing*, then *Scan*. The app lights one LED at a time. After each side, turn the tree a quarter turn
   (or move the tripod a quarter of the way round) and scan the next view. Four views in all.
3. **Check:** tap *Facing test*. Half the tree lights up. Walk a quarter of the way round: the lit half
   should face where the phone stood for the first view. If it faces away, tap *Mirror map*.
4. **Play:** pick a scene and tap *Stream to tree*. Make a playlist of your favourites and press *Run
   playlist*. `/remote.html` gives big buttons for the evening.

**Normal** (top right) gives the tree straight back to WLED at any time. If the computer or Wi-Fi goes
away, WLED returns to its own effects by itself within a few seconds.

## Scan again each Christmas season

Set up and fluff the tree before scanning. The LEDs can move even when you reuse the same strings.
TreeMapper starts a new set of scan views on July 1 and prompts you to build a fresh map. Your scenes
and shows stay saved. After building and checking the new map, upload the refreshed layouts or resend
your favourites if you use them directly on WLED.

## With the computer off

The 3D effects need the computer. WLED can still do a lot on its own with the maps the scan made. On the
**WLED** tab:

1. Put the maps on WLED (one button; old files are backed up first).
2. Build a show from WLED's own effects running up the tree, round it or along a spiral, or
3. add ready-made WLED versions of the favourite 3D scenes to a playlist you already have in WLED.

## More options

Every screen starts with the essentials. *Show all options* (at the bottom of each page) brings back
the expert settings: scan tuning, the capability test, the layer editor, 2D matrices, and more. They are
described in the [full guide](docs/GUIDE.md).

## If something is off

| You see | Try |
|---|---|
| The phone camera does not start | open the page over **https** (the QR code does), allow the camera |
| LEDs found in the wrong places | a steadier phone, a darker room, then scan that side again |
| Effects on the tree stutter | move the Wi-Fi router or tree controller closer; the app switches to WLED's lighter stream by itself if WLED falls behind |
| Colours look scrambled in WLED's own effects | a map is still active: tap **Normal** |
