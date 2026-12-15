<#
.SYNOPSIS
Installs or removes wamt (Windows) for the current user. No administrator
rights are needed or used.

.DESCRIPTION
Install: downloads wamt-<version>-windows-x64.zip and the release
SHA256SUMS from the GitHub release, verifies the ZIP against the published
sum, and installs wamt.exe (and LICENSE) to %LOCALAPPDATA%\Programs\wamt.
That folder is added to the USER PATH only, never the machine PATH, unless
-NoPath is given. The copy of this script attached to a release already has
its version filled in; from the repository, pass -Version (or set
WAMT_VERSION). -Source can point at a folder holding the ZIP and
SHA256SUMS for an offline install; checksums are verified either way.

The installer verifies a checksum, not a signature. The binary is unsigned,
so Windows SmartScreen may ask before running a file downloaded in a
browser. This installer downloads with PowerShell, so installed files carry
no internet-zone mark, and it never removes one that is there.

Install record: %LOCALAPPDATA%\Programs\wamt\install-record.json lists the
installed files with their SHA-256 hashes and the PATH segment added, if
any. An existing wamt.exe with no record is never overwritten. Uninstall
(-Uninstall) removes only recorded files whose hash still matches, removes
the one PATH segment recorded, and removes the folder if it is then empty.

.PARAMETER Version
The release to install, such as 0.1.0. A copy of this script attached to a
release already has its version filled in. Otherwise pass -Version or set
the WAMT_VERSION environment variable.

.PARAMETER Source
Where the release files are. A folder that holds the ZIP and SHA256SUMS
installs offline. An https address replaces the GitHub release address.
Checksums are checked either way.

.PARAMETER InstallDir
The folder the programs go into. The default is
%LOCALAPPDATA%\Programs\wamt. It must be on a local drive.

.PARAMETER NoPath
Do not change the user PATH.

.PARAMETER Uninstall
Remove the installed files and the recorded PATH entry instead of
installing.
#>
[CmdletBinding()]
param(
    [string]$Version = '',
    [string]$Source = '',
    [string]$InstallDir = '',
    [switch]$NoPath,
    [switch]$Uninstall
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Replaced with the release version in the copy attached to a GitHub release.
$ScriptVersion = '__WAMT_VERSION__'

function Fail([string]$Message) { throw "wamt install: $Message" }

function LocalAppData {
    if ($env:LOCALAPPDATA) { return $env:LOCALAPPDATA }
    return (Join-Path $env:USERPROFILE 'AppData\Local')
}

if (-not $InstallDir) { $InstallDir = Join-Path (LocalAppData) 'Programs\wamt' }
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
if ($InstallDir -match '^[a-zA-Z]:\\?$' -or $InstallDir.StartsWith('\\')) {
    Fail "InstallDir must be a folder on a local drive, not '$InstallDir'."
}
$RecordPath = Join-Path $InstallDir 'install-record.json'

function Read-Record {
    if (-not (Test-Path -LiteralPath $RecordPath)) { return $null }
    return (Get-Content -LiteralPath $RecordPath -Raw | ConvertFrom-Json)
}

function Write-Record([hashtable]$Record) {
    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    $tmp = Join-Path $InstallDir ("install-record.tmp-" + [guid]::NewGuid().ToString('N') + '.json')
    ($Record | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath $tmp -Encoding UTF8
    Move-Item -Force -LiteralPath $tmp -Destination $RecordPath
}

# The user PATH is read and written through the registry, unexpanded.
# [Environment]::GetEnvironmentVariable expands %VAR% entries, so writing its
# result back would freeze them and drop the REG_EXPAND_SZ type.
function Get-UserPathRaw {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    if ($null -eq $key) { return '' }
    try {
        return [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    } finally { $key.Close() }
}

function Set-UserPathRaw([string]$Value) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    try {
        if ($Value) {
            $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
            if ($key.GetValueNames() -contains 'Path') { $kind = $key.GetValueKind('Path') }
            $key.SetValue('Path', $Value, $kind)
        } else {
            $key.DeleteValue('Path', $false)
        }
    } finally { $key.Close() }
    # Removing a variable that does not exist changes nothing, but it tells
    # running programs that the environment changed.
    [Environment]::SetEnvironmentVariable('WAMT_PATH_REFRESH', $null, 'User')
}

function Get-UserPathSegments {
    return @((Get-UserPathRaw) -split ';')
}

function Same-Segment([string]$A, [string]$B) {
    $a = [Environment]::ExpandEnvironmentVariables($A).Trim().Trim('"').TrimEnd('\')
    $b = [Environment]::ExpandEnvironmentVariables($B).Trim().Trim('"').TrimEnd('\')
    return $a.Equals($b, [System.StringComparison]::OrdinalIgnoreCase)
}

function Add-ToUserPath([string]$Dir) {
    $segments = Get-UserPathSegments
    foreach ($s in $segments) { if (Same-Segment $s $Dir) { return $false } }
    $raw = Get-UserPathRaw
    $new = if ([string]::IsNullOrEmpty($raw)) { $Dir } else { $raw.TrimEnd(';') + ';' + $Dir }
    if ($new.Length -gt 32767) { Fail 'The user PATH is too long to extend safely; add the folder by hand.' }
    Set-UserPathRaw $new
    return $true
}

function Remove-FromUserPath([string]$Dir) {
    $segments = @((Get-UserPathSegments))
    $hits = @($segments | Where-Object { Same-Segment $_ $Dir })
    if ($hits.Count -eq 0) { return 'absent' }
    if ($hits.Count -gt 1) { return 'multiple' }
    $kept = @($segments | Where-Object { -not (Same-Segment $_ $Dir) })
    Set-UserPathRaw ($kept -join ';')
    return 'removed'
}

function Uninstall {
    $record = Read-Record
    if ($null -eq $record) { Fail "No install record at $RecordPath; nothing to uninstall." }
    foreach ($file in @($record.files)) {
        $target = Join-Path $InstallDir $file.path
        if (-not (Test-Path -LiteralPath $target)) { Write-Host "already gone: $($file.path)"; continue }
        $now = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($now -eq ([string]$file.sha256).ToLowerInvariant()) {
            Remove-Item -Force -LiteralPath $target
            Write-Host "removed: $($file.path)"
        } else {
            Write-Host "kept (changed since install): $target"
        }
    }
    if ($record.pathSegmentAdded -and -not $NoPath) {
        $result = Remove-FromUserPath $InstallDir
        if ($result -eq 'removed') { Write-Host "removed from user PATH: $InstallDir" }
        elseif ($result -eq 'multiple') { Write-Host "left on user PATH (matches more than once, remove by hand): $InstallDir" }
        else { Write-Host "user PATH no longer contains: $InstallDir" }
    }
    if (Test-Path -LiteralPath $RecordPath) { Remove-Item -Force -LiteralPath $RecordPath }
    if ((Test-Path -LiteralPath $InstallDir) -and -not (Get-ChildItem -Force -LiteralPath $InstallDir)) {
        Remove-Item -Force -LiteralPath $InstallDir
    }
    Write-Host 'wamt uninstalled for this user.'
}

if ($Uninstall) { Uninstall; return }

if (-not $Version) {
    # Do not spell the placeholder out here: the release replaces every
    # occurrence of it, which would compare the version with itself.
    if ($ScriptVersion -match '^\d') { $Version = $ScriptVersion }
    elseif ($env:WAMT_VERSION) { $Version = $env:WAMT_VERSION }
    else { Fail 'No version given. Pass -Version, set WAMT_VERSION, or use the install.ps1 attached to a release.' }
}
$zipName = "wamt-$Version-windows-x64.zip"
if (-not $Source) { $Source = "https://github.com/bankerneel/wamt/releases/download/v$Version" }

$stage = Join-Path ([System.IO.Path]::GetTempPath()) ("wamt-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $stage | Out-Null
try {
    $zipPath = Join-Path $stage $zipName
    $sumsPath = Join-Path $stage 'SHA256SUMS'
    foreach ($name in @($zipName, 'SHA256SUMS')) {
        $dest = Join-Path $stage $name
        if ($Source -match '^https?://') {
            Invoke-WebRequest -Uri "$($Source.TrimEnd('/'))/$name" -OutFile $dest
        } else {
            $from = Join-Path $Source $name
            if (-not (Test-Path -LiteralPath $from)) { Fail "not found: $from" }
            Copy-Item -LiteralPath $from -Destination $dest
        }
    }

    $expected = $null
    foreach ($line in (Get-Content -LiteralPath $sumsPath)) {
        $parts = $line.Trim() -split '\s+', 2
        if ($parts.Count -eq 2 -and $parts[1].TrimStart('*') -eq $zipName) { $expected = $parts[0].ToLowerInvariant() }
    }
    if (-not $expected) { Fail "SHA256SUMS has no entry for $zipName." }
    $actual = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected) { Fail "checksum mismatch for $zipName (expected $expected, got $actual). Nothing installed." }

    $extract = Join-Path $stage 'zip'
    Expand-Archive -LiteralPath $zipPath -DestinationPath $extract
    $exe = Join-Path $extract 'wamt.exe'
    if (-not (Test-Path -LiteralPath $exe)) { Fail 'the ZIP does not contain wamt.exe.' }

    New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
    $record = Read-Record
    $destExe = Join-Path $InstallDir 'wamt.exe'
    if ((Test-Path -LiteralPath $destExe) -and $null -eq $record) {
        Fail "wamt.exe already exists in $InstallDir with no install record; refusing to overwrite it. Move it aside first."
    }
    if ($null -ne $record) {
        $known = @($record.files | Where-Object { $_.path -eq 'wamt.exe' })
        if ($known.Count -eq 1 -and (Test-Path -LiteralPath $destExe)) {
            $now = (Get-FileHash -LiteralPath $destExe -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($now -ne ([string]$known[0].sha256).ToLowerInvariant()) {
                Fail 'wamt.exe changed since it was installed; refusing to overwrite. Uninstall first, or move it aside.'
            }
        }
    }

    # Copy first, then move into place, so a failed copy never leaves a
    # half-written wamt.exe behind. If wamt is running, the move fails:
    # stop it, then run the installer again.
    $files = @()
    foreach ($name in @('wamt.exe', 'LICENSE')) {
        $from = Join-Path $extract $name
        if (-not (Test-Path -LiteralPath $from)) { continue }
        $tmp = Join-Path $InstallDir ("$name.tmp-" + [guid]::NewGuid().ToString('N'))
        Copy-Item -LiteralPath $from -Destination $tmp
        Move-Item -Force -LiteralPath $tmp -Destination (Join-Path $InstallDir $name)
        $files += @{ path = $name; sha256 = (Get-FileHash -LiteralPath (Join-Path $InstallDir $name) -Algorithm SHA256).Hash.ToLowerInvariant() }
    }

    $segmentAdded = $false
    if (-not $NoPath) { $segmentAdded = Add-ToUserPath $InstallDir }
    # Only a segment the installer added is ours to remove. One added by an
    # earlier run stays recorded, even when this run was given -NoPath.
    $pathWasAdded = $segmentAdded
    if ($null -ne $record -and $record.pathSegmentAdded) { $pathWasAdded = $true }

    Write-Record @{
        version         = $Version
        installDir      = $InstallDir
        files           = $files
        pathSegmentAdded = $pathWasAdded
    }
    if (-not $NoPath -and $segmentAdded) { $env:Path = $env:Path.TrimEnd(';') + ';' + $InstallDir }
    Write-Host "wamt $Version installed to $InstallDir"
    Write-Host 'Run it with: wamt   (then open http://127.0.0.1:7317)'
} finally {
    Remove-Item -Recurse -Force -LiteralPath $stage -ErrorAction SilentlyContinue
}
