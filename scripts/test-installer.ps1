<#
.SYNOPSIS
Tests scripts/install.ps1 against a fake local release in scratch folders.
Always passes -NoPath, so the real user PATH is never touched. Scratch
stays under one GUID folder in TEMP and is removed at the end.
#>
[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
$installer = Join-Path $repo 'scripts\install.ps1'
$scratch = Join-Path ([System.IO.Path]::GetTempPath()) ("wamt-installer-test-" + [guid]::NewGuid().ToString('N'))
$release = Join-Path $scratch 'release'
$installDir = Join-Path $scratch 'Programs\wamt'
New-Item -ItemType Directory -Force -Path $release | Out-Null

function Assert([bool]$Cond, [string]$What) {
    if (-not $Cond) { throw "FAIL: $What" }
    Write-Host "ok: $What"
}

try {
    # Fake release: dummy wamt.exe content (the installer only hashes and
    # moves it) plus LICENSE, zipped, with a correct SHA256SUMS.
    $stage = Join-Path $scratch 'stage'
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    [System.IO.File]::WriteAllBytes((Join-Path $stage 'wamt.exe'), [System.Text.Encoding]::ASCII.GetBytes('fake wamt binary for installer tests'))
    Set-Content -LiteralPath (Join-Path $stage 'LICENSE') -Value 'MIT' -Encoding UTF8
    $zipName = 'wamt-9.9.9-test-windows-x64.zip'
    Compress-Archive -Path (Join-Path $stage '*') -DestinationPath (Join-Path $release $zipName)
    $hash = (Get-FileHash -LiteralPath (Join-Path $release $zipName) -Algorithm SHA256).Hash.ToLowerInvariant()
    Set-Content -LiteralPath (Join-Path $release 'SHA256SUMS') -Value "$hash  $zipName" -Encoding UTF8

    & $installer -Version '9.9.9-test' -Source $release -InstallDir $installDir -NoPath
    Assert (Test-Path -LiteralPath (Join-Path $installDir 'wamt.exe')) 'wamt.exe installed'
    Assert (Test-Path -LiteralPath (Join-Path $installDir 'LICENSE')) 'LICENSE installed'
    Assert (Test-Path -LiteralPath (Join-Path $installDir 'install-record.json')) 'install record written'
    $got = (Get-FileHash -LiteralPath (Join-Path $installDir 'wamt.exe') -Algorithm SHA256).Hash.ToLowerInvariant()
    $record = Get-Content -LiteralPath (Join-Path $installDir 'install-record.json') -Raw | ConvertFrom-Json
    $recorded = @($record.files | Where-Object { $_.path -eq 'wamt.exe' })[0].sha256
    Assert ($got -eq $recorded) 'installed hash matches record'

    # Reinstall over our own recorded file is allowed (upgrade path).
    & $installer -Version '9.9.9-test' -Source $release -InstallDir $installDir -NoPath
    Assert (Test-Path -LiteralPath (Join-Path $installDir 'wamt.exe')) 'reinstall over recorded file works'

    # The release attaches a copy with the version filled in: release.yml
    # replaces every occurrence of the placeholder. That copy needs no -Version.
    $stamped = Join-Path $scratch 'install.ps1'
    (Get-Content -LiteralPath $installer -Raw).Replace('__WAMT_VERSION__', '9.9.9-test') |
        Set-Content -NoNewline -LiteralPath $stamped
    $installDir3 = Join-Path $scratch 'Programs3\wamt'
    $savedVersion = $env:WAMT_VERSION
    $env:WAMT_VERSION = ''
    try { & $stamped -Source $release -InstallDir $installDir3 -NoPath }
    finally { $env:WAMT_VERSION = $savedVersion }
    Assert (Test-Path -LiteralPath (Join-Path $installDir3 'wamt.exe')) 'released copy installs without -Version'

    # Tampered checksum: nothing is installed into a fresh folder.
    $installDir2 = Join-Path $scratch 'Programs2\wamt'
    Set-Content -LiteralPath (Join-Path $release 'SHA256SUMS') -Value ('0' * 64 + "  $zipName") -Encoding UTF8
    $failed = $false
    try { & $installer -Version '9.9.9-test' -Source $release -InstallDir $installDir2 -NoPath } catch { $failed = $true }
    Assert $failed 'bad checksum is rejected'
    Assert (-not (Test-Path -LiteralPath (Join-Path $installDir2 'wamt.exe'))) 'nothing installed on checksum failure'

    # Uninstall removes recorded files and the record.
    & $installer -Uninstall -InstallDir $installDir -NoPath
    Assert (-not (Test-Path -LiteralPath (Join-Path $installDir 'wamt.exe'))) 'uninstall removes wamt.exe'
    Assert (-not (Test-Path -LiteralPath (Join-Path $installDir 'install-record.json'))) 'uninstall removes record'

    Write-Host 'PASS: install.ps1'
} finally {
    Remove-Item -Recurse -Force -LiteralPath $scratch -ErrorAction SilentlyContinue
}
