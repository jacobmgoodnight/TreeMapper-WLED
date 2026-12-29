# Run with PowerShell 7.4+ from a clean Windows checkout.
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    $tools = Join-Path (Get-Location) 'dist/win-tools'
    New-Item -ItemType Directory -Force -Path "$tools/nsis", "$tools/runtime" | Out-Null
    $archive = 'nsis-3.0.5.0.7z'
    if (!(Test-Path -LiteralPath "$tools/$archive")) {
        gh release download nsis-3.0.5.0 --repo electron-userland/electron-builder-binaries --pattern $archive --dir $tools
    }
    if ((Get-FileHash -LiteralPath "$tools/$archive").Hash -ne '44755FFCF6401EF358369FA80FB4351D7D0D649D8D3DEDA39A8D29035CBB9747') {
        throw 'Unexpected NSIS archive'
    }
    npm install --ignore-scripts --no-audit --no-fund --prefix $tools 7zip-bin@5.2.0
    $extract = "$tools/node_modules/7zip-bin/win/x64/7za.exe"
    if ((Get-FileHash -LiteralPath $extract).Hash -ne 'B0CFDEAF429F5CC53F85123DD8F5A5FEB92C19D31AA34DF257EDF9A26BE05F95') {
        throw 'Unexpected extractor'
    }
    & $extract x -aoa "-o$tools/nsis" "$tools/$archive"
    $runtime = "$tools/node-win-x64-24.24.0.tgz"
    if (!(Test-Path -LiteralPath $runtime)) {
        npm pack node-win-x64@24.24.0 --silent --ignore-scripts --pack-destination $tools
    }
    $digest = (Get-FileHash -LiteralPath $runtime -Algorithm SHA512).Hash
    if ([Convert]::ToBase64String([Convert]::FromHexString($digest)) -cne '3ZX45wc1m2tT3N/wBIqR2WlsmrdjJXJmjx99iR8PeYEdf0ZnYdSGPXITCanxm9fWG9fGSvi7YePeBhoiM4lqvw==') {
        throw 'Unexpected Node.js archive'
    }
    tar -xf $runtime -C "$tools/runtime"
    $license = gh api 'repos/nodejs/node/contents/LICENSE?ref=v24.24.0' --jq .content
    [IO.File]::WriteAllBytes("$tools/node-LICENSE.txt", [Convert]::FromBase64String(($license -join '')))
} finally {
    Pop-Location
}
