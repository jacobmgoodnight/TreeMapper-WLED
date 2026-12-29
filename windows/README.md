# TreeMapper on Windows

[Download the x64 installer](https://github.com/jacobmgoodnight/TreeMapper-WLED/releases/latest/download/TreeMapper-Windows-x64.exe) from [GitHub Releases](https://github.com/jacobmgoodnight/TreeMapper-WLED/releases/latest). It installs for your Windows account and includes Node.js. Install FFmpeg and ffprobe on your PATH if you want to import recorded scans.

Windows may show an unknown publisher warning because this installer has no Authenticode certificate. Check the source and compare the output of the following command in your download folder with the release's `.sha256` file. If they differ, discard the download.

```powershell
Get-FileHash .\TreeMapper-Windows-x64.exe -Algorithm SHA256
```

Open **TreeMapper** from the Start menu or desktop. The console shows the QR code for your phone. On this computer, use [localhost](https://localhost:8443). TreeMapper creates a local HTTPS certificate for camera access. See [certificate setup](../docs/GUIDE.md#trusting-the-certificate) and [safe network setup](../SECURITY.md). Keep the console open while using TreeMapper. To stop, press **Ctrl+C** in the console. Closing a browser tab leaves the server running.

## Bring an existing map

1. Stop the old server and close TreeMapper before copying anything.
2. Back up the original project's `data` folder. It includes private settings, maps and the local HTTPS key. Keep it off GitHub.
3. Copy that folder to `%LOCALAPPDATA%\TreeMapper\data`. If a folder is already there, back it up separately and move it aside first. Check that `config.json` sits directly inside `data`.
4. Start the installed app and check the controller, saved views and map before streaming. From now on, use the shortcut. Changes in the installed app stay in the new folder.

Uninstall through Windows Settings after stopping TreeMapper. Uninstalling leaves your data in place.

## Updates

The Windows app contacts GitHub at startup and once a day for the latest stable release. The request needs no map, controller address or recordings. A download must pass the size, SHA-256 and TreeMapper signature checks. The launcher verifies the staged file again before installing it on the next start. A running scan or show continues uninterrupted. If GitHub is unavailable, the installed app still starts.

Check **Connect → About TreeMapper** for the version and update status. To disable automatic checks and installation, create an empty file called `%LOCALAPPDATA%\TreeMapper\disable-updates.txt` and restart TreeMapper. Remove the file and restart to resume. Source checkouts update manually.

## Build on Windows

Use a clean Git checkout on x64 Windows with PowerShell 7.4+, Git, Node.js 22 or newer, npm and an authenticated GitHub CLI. Run from the repository root.

```powershell
npm ci
npm test
./windows/prepare-build.ps1
npm run build:windows
```

The preparation script downloads pinned tools into `dist/win-tools`. The build checks the compiler, runtime and license hashes, then packages the tracked app files and production dependencies. The installer and checksum appear in `dist`. Test the installer in a clean Windows account before distribution.

The maintainer runs `./windows/sign-release.ps1` using the matching Windows account and protected signing key. The detached signature covers the filename, version and SHA-256 checksum. Publish the installer, `.sha256` and `.sig` together on a stable GitHub release tagged `vX.Y.Z` matching package.json. Use a fresh version for every build you distribute. Never commit private signing material. Forks should configure their own repository and release key before distributing updates.
