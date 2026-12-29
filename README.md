# TreeMapper for WLED

**Turn a string of Christmas lights into a 3D display.** Scan your tree with a phone, check where each LED landed, then send waves, spirals, paintings and animations through the branches.

[**Download for Windows x64**](https://github.com/jacobmgoodnight/TreeMapper-WLED/releases/latest/download/TreeMapper-Windows-x64.exe) · [**Try the live demo**](https://jacobmgoodnight.github.io/TreeMapper-WLED/) · [Quick start](QUICKSTART.md) · [Full guide](docs/GUIDE.md) · [iPhone scanner](ios/README.md) · [Troubleshooting](docs/GUIDE.md#troubleshooting)

## See it on a real tree

Watch red and green sweep across the branches, then follow the rainbow bands from the base to the tip. Select either preview to play the full video in 1080p.

<table>
  <tr>
    <td align="center" width="50%">
      <a href="https://jacobmgoodnight.github.io/TreeMapper-WLED/videos/red-green-sweep.mp4"><img src="docs/videos/red-green-sweep.webp" width="288" alt="Red and green lights sweep from one side of the tree to the other"></a>
      <br>
      <a href="https://jacobmgoodnight.github.io/TreeMapper-WLED/videos/red-green-sweep.mp4"><strong>▶ Red and green sweep</strong></a> · 4.8 s
    </td>
    <td align="center" width="50%">
      <a href="https://jacobmgoodnight.github.io/TreeMapper-WLED/videos/rainbow-waves.mp4"><img src="docs/videos/rainbow-waves.webp" width="288" alt="Bands of rainbow light move up the same tree"></a>
      <br>
      <a href="https://jacobmgoodnight.github.io/TreeMapper-WLED/videos/rainbow-waves.mp4"><strong>▶ Rainbow waves</strong></a> · 3.7 s
    </td>
  </tr>
</table>

## Choose how to start

| Goal | What you need | First step |
| --- | --- | --- |
| Install the full app on Windows | A 64-bit Windows PC | [Download the installer](https://github.com/jacobmgoodnight/TreeMapper-WLED/releases/latest/download/TreeMapper-Windows-x64.exe) and run it. Node.js is included. |
| Play with the effects | A browser | [Open Studio](https://jacobmgoodnight.github.io/TreeMapper-WLED/) and try any of 40 scenes. |
| Try the full scanning workflow | A computer with Node.js 22 or newer | Run the simulator below. It includes a virtual camera and controller. |
| Map real lights | Addressable LEDs on WLED, a phone with a steady support and a computer on the same trusted network | Follow the [quick start](QUICKSTART.md). |

[![TreeMapper Studio with a glowing tree, scene library and animation controls](docs/images/studio.png)](https://jacobmgoodnight.github.io/TreeMapper-WLED/)

### Install on Windows

Run the installer to open TreeMapper in your browser. Use the **TreeMapper** shortcut on the desktop or Start menu next time. Keep its console open while mapping or playing effects. Press **Ctrl+C** there to stop the server.

![TreeMapper desktop app showing a simulated tree beside the scene library, preview controls and navigation](docs/images/desktop.png)

The installer has no Windows publisher certificate, so SmartScreen may flag it. Download only from [GitHub Releases](https://github.com/jacobmgoodnight/TreeMapper-WLED/releases/latest), where you can compare the SHA-256 checksum. For video imports, install FFmpeg and ffprobe separately.

The Windows app checks GitHub at startup and daily. It verifies the release signature and checksum, then installs the update on your next launch. It leaves running shows alone. See **Connect** for the version and [Windows setup](windows/README.md) for moving existing scans or disabling updates.

### Run the simulator from source

Download the project using **Code → Download ZIP** and extract it, or clone the repository. In the project folder, run

```sh
npm ci
npm run dev
```

Open [localhost:8080](http://localhost:8080). The simulator stores its settings and scans in `sim-data/` so practice runs stay separate from your real tree.

### Connect your tree

If you used the installer, open **TreeMapper**. For a source checkout, install [Node.js](https://nodejs.org/) 22 or newer. On Windows, double-click **start-treemapper.bat**. On macOS or Linux, run `sh start-treemapper.sh`. If you already installed dependencies, use `npm start`.

1. **Connect.** Scan the QR code with a phone on the same Wi-Fi. Enter your WLED address and confirm the LED count.
2. **Scan.** Keep the phone still for each view. Move around the tree between views or turn the stand. Video uploads also need FFmpeg on the computer.
3. **Check.** Inspect the 3D map, identify missing or uncertain lights and rescan only the views that need work.
4. **Play.** Preview a scene, paint the tree or import a [Studio design](docs/GUIDE.md#bring-a-design-home). Start streaming when you are ready. **Normal** hands control back to WLED.

> **Local network only.** The controller app has no sign-in. Keep it on a trusted network and never forward its port to the internet. The public demo runs on a simulated tree. Read [Safe setup](SECURITY.md) before connecting hardware.

<table>
  <tr>
    <td align="center" valign="top" width="50%">
      <img src="docs/images/real-tree.jpg" alt="A real Christmas tree with addressable LEDs lit during a TreeMapper scan" height="520">
    </td>
    <td align="center" valign="top" width="50%">
      <img src="docs/images/play-screen.png" alt="TreeMapper Play screen with a 3D effect preview, scene picker, Magic wand, and Paint controls" height="520">
    </td>
  </tr>
  <tr>
    <td align="center"><em>A real tree photographed during mapping.</em></td>
    <td align="center"><em>The Play screen using the WLED simulator.</em></td>
  </tr>
</table>

## Scan and play

<table>
  <tr>
    <td align="center" width="50%"><img src="docs/images/scan-coverage.png" alt="Scan showing a rotatable tree with measured, estimated and conflicting positions" width="350"></td>
    <td align="center" width="50%"><img src="docs/images/scene-gallery.png" alt="The Christmas collection in the full-screen scene gallery" width="350"></td>
  </tr>
  <tr>
    <td align="center"><em>Coverage after four simulated views.</em></td>
    <td align="center"><em>Christmas scenes on the simulated tree.</em></td>
  </tr>
</table>

## From camera view to WLED layout

Finish a camera view, build a front 2D grid, and watch a preview on the tree before uploading it. The grid keeps the picture's proportions and the physical indices of the LEDs it could see.

![Front 2D layout with a camera-based LED grid, placement statistics, preview button, and JSON download](docs/images/front-layout.png)

*Front 2D layout built from a simulated camera view.*

<details>
  <summary>See map quality and the one-LED camera diagnostic</summary>
  <p>Review how many LEDs were seen from several views and use the diagnostic to check signal, background noise, and clipping. Both screenshots use the simulator.</p>
  <table>
    <tr>
      <td align="center" valign="top" width="50%"><img src="docs/images/map-screen.png" alt="Check screen showing mapped LEDs colored by quality and a button to find the best view to scan again" width="360"></td>
      <td align="center" valign="top" width="50%"><img src="docs/images/scan-diagnostic.png" alt="One-LED diagnostic showing the detected spot and exposure clipping measurements" width="360"></td>
    </tr>
  </table>
</details>

## What runs where?

- **Studio** works in a browser, supports offline use after the first load and shares designs by link. It uses a sample tree and bundled palettes.
- **The local app** processes phone recordings, keeps your maps and drives live 3D effects. Your computer must stay on for these effects.
- **WLED** can play compatible presets and mapped effects on its own. See [playback options](docs/GUIDE.md#which-mode-should-i-use) for the tradeoffs.

TreeMapper starts a fresh scan season on July 1. Rebuild the map after fluffing or moving the tree each year. Scenes and shows carry forward.

Continuous handheld mapping is still an [offline experiment](lab/walk/README.md). Use a steady support during each scan.

## Development

Run `npm test` for the simulator and algorithm checks. Install FFmpeg and ffprobe to include the video test. Run `npm run build:studio` for the standalone demo. See [Windows builds](windows/README.md#build-on-windows) for packaging and [Contributing](CONTRIBUTING.md) for the test and review workflow.

## Related projects

TreeMapper draws inspiration from [ChristmasMapper](https://github.com/eysteinroset/ChristmasMapper) and [WLED Android Mapper](https://github.com/eoncire/wled-android-mapper). It works with [WLED](https://github.com/wled/WLED) controllers.
