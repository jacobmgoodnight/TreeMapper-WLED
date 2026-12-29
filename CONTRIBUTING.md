# Contributing to TreeMapper

Start with the simulator. It uses its own `sim-data/` folder by default. You can exercise the scan, map and scene editor without turning on any lights.

```sh
npm ci
npm run dev
```

Before opening a pull request, install FFmpeg and run the checks below. The video test needs both `ffmpeg` and `ffprobe`. Include a regression test when changing detection, geometry, seasonal scans, scene import or controller backup behavior.

```sh
npm test
npm run build:studio
```

For a UI change, check the result on a narrow phone screen and on a desktop. Describe how you tested it and distinguish simulator results from measurements with real hardware. For a bug report, include your OS, Node version, browser, LED count, WLED version and steps to reproduce. Read [SECURITY.md](SECURITY.md) before sharing logs or images.

Keep the offline walk-around experiment in `lab/walk/` separate from normal scanning. Publish only reviewed simulation assets to Studio. Publishing credentials are never required for a contribution.
