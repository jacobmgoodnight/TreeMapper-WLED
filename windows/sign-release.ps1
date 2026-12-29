# Run with PowerShell 7 on the maintainer's Windows account. The public key
# in the installer must match the protected key, or signing fails closed.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
$file = Join-Path $root 'dist/TreeMapper-Windows-x64.exe'
$keyPath = Join-Path $env:LOCALAPPDATA 'TreeMapperRelease/windows-signing.dpapi'
$hash = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
$message = [Text.Encoding]::UTF8.GetBytes("TreeMapper-Windows-x64.exe`n$version`n$hash`n")
$rsa = [System.Security.Cryptography.RSA]::Create()
try {
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($keyPath), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    $read = 0
    $rsa.ImportPkcs8PrivateKey($bytes, [ref]$read)
    $expected = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'release.pem')).Trim() -replace '\s',''
    if (($rsa.ExportSubjectPublicKeyInfoPem() -replace '\s','') -cne $expected) { throw 'Incorrect release key' }
    $signature = $rsa.SignData($message, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    [IO.File]::WriteAllBytes("$file.sig", $signature)
    Write-Output "Signed TreeMapper $version for automatic updates. SHA256 $hash"
} finally {
    if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    $rsa.Dispose()
}
