<#
  Spotify Portable - setup / update / re-apply

  Builds a self-contained Spotify + Spicetify + Spicy Lyrics in this folder:
    App\Spotify      official Spotify desktop client (downloaded from Spotify)
    App\Spicetify    Spicetify CLI (downloaded from GitHub)
    Data\            your login, settings, cache and Spicetify config

  Usage (normally via the .cmd files next to this script):
    Setup.ps1            install anything missing, then (re)apply Spicetify
    Setup.ps1 -Update    download the newest Spotify and Spicetify, then re-apply
#>
param(
    [switch]$Update
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # makes Invoke-WebRequest far faster on PowerShell 5.1
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Root       = $PSScriptRoot
$App        = Join-Path $Root 'App'
$SpotifyDir = Join-Path $App 'Spotify'
$SpotifyExe = Join-Path $SpotifyDir 'Spotify.exe'
$SpiceDir   = Join-Path $App 'Spicetify'
$SpiceExe   = Join-Path $SpiceDir 'spicetify.exe'
$Data       = Join-Path $Root 'Data'
$SpiceCfg   = Join-Path $Data 'Spicetify'
$SpiceState = Join-Path $SpiceCfg 'State'
$SpiceIni   = Join-Path $SpiceCfg 'config-xpui.ini'
$Launcher   = Join-Path $Root 'Spotify Portable.exe'
$Temp       = Join-Path $Root '_tmp'

$PortablePrefs = Join-Path $Data 'Roaming\Spotify\prefs'
$SystemPrefs   = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Spotify\prefs'
$ModeFile      = Join-Path $Data 'mode.txt'

$SpicyLyricsUrl    = 'https://raw.githubusercontent.com/Spikerko/spicy-lyrics/main/builds/spicy-lyrics.mjs'
$SpicyLyricsLoader = 'import(`https://cdn.jsdelivr.net/gh/Spikerko/spicy-lyrics@main/builds/main/entrypoint.mjs?t=${Date.now()}`);'

function Step($msg) { Write-Host ''; Write-Host "==> $msg" -ForegroundColor Cyan }
function Info($msg) { Write-Host "    $msg" }
function Warn($msg) { Write-Host "    ! $msg" -ForegroundColor Yellow }
function Die($msg)  { Write-Host ''; Write-Host "ERROR: $msg" -ForegroundColor Red; exit 1 }

function Write-Utf8NoBom([string]$Path, [string[]]$Lines) {
    $enc = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($Path, (($Lines -join "`n") + "`n"), $enc)
}

# ---------------------------------------------------------------- processes

function Get-PortableSpotify {
    Get-Process -Name 'Spotify' -ErrorAction SilentlyContinue | Where-Object {
        try { $_.Path -and $_.Path.StartsWith($SpotifyDir, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
    }
}

function Stop-PortableSpotify {
    $procs = @(Get-PortableSpotify)
    if ($procs.Count -eq 0) { return }
    Info 'Closing the portable Spotify...'
    foreach ($p in $procs) { try { [void]$p.CloseMainWindow() } catch {} }
    for ($i = 0; $i -lt 30 -and @(Get-PortableSpotify).Count -gt 0; $i++) { Start-Sleep -Milliseconds 500 }
    Get-PortableSpotify | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
}

# ---------------------------------------------------------------- ini helpers

function Read-Ini([string]$Path) {
    $ini = [ordered]@{}
    $section = ''
    $ini[$section] = [ordered]@{}
    if (Test-Path $Path) {
        foreach ($line in [IO.File]::ReadAllLines($Path)) {
            $t = $line.Trim()
            if ($t -eq '' -or $t.StartsWith(';') -or $t.StartsWith('#')) { continue }
            if ($t -match '^\[(.+)\]$') {
                $section = $Matches[1]
                if (-not $ini.Contains($section)) { $ini[$section] = [ordered]@{} }
                continue
            }
            $eq = $t.IndexOf('=')
            if ($eq -gt 0) { $ini[$section][$t.Substring(0, $eq).Trim()] = $t.Substring($eq + 1).Trim() }
        }
    }
    return $ini
}

function Write-Ini([string]$Path, $Ini) {
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($name in $Ini.Keys) {
        $keys = $Ini[$name]
        if ($name -eq '' -and $keys.Count -eq 0) { continue }
        if ($name -ne '') { if ($out.Count) { $out.Add('') }; $out.Add("[$name]") }
        foreach ($k in $keys.Keys) { $out.Add(('{0,-22} = {1}' -f $k, $keys[$k])) }
    }
    Write-Utf8NoBom $Path $out.ToArray()
}

function Set-Ini($Ini, [string]$Section, [string]$Key, [string]$Value) {
    if (-not $Ini.Contains($Section)) { $Ini[$Section] = [ordered]@{} }
    $Ini[$Section][$Key] = $Value
}

# Spotify's own prefs file: key=value lines, strings quoted
function Set-Prefs([string]$Path, [hashtable]$Values) {
    $lines = New-Object System.Collections.Generic.List[string]
    if (Test-Path $Path) { foreach ($l in [IO.File]::ReadAllLines($Path)) { $lines.Add($l) } }
    foreach ($k in $Values.Keys) {
        $idx = -1
        for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i].StartsWith("$k=")) { $idx = $i; break } }
        $line = "$k=$($Values[$k])"
        if ($idx -ge 0) { $lines[$idx] = $line } else { $lines.Add($line) }
    }
    Write-Utf8NoBom $Path $lines.ToArray()
}

function Get-PrefsVersion([string]$Path) {
    if (-not (Test-Path $Path)) { return $null }
    $m = Select-String -Path $Path -Pattern '^app\.last-launched-version="?([^"]+)"?' | Select-Object -First 1
    if ($m) { return $m.Matches[0].Groups[1].Value }
    return $null
}

# ---------------------------------------------------------------- download helpers

function Get-File([string]$Url, [string]$OutFile) {
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing -Headers @{ 'User-Agent' = 'SpotifyPortable-Setup' }
}

function Install-Spotify {
    Step 'Downloading the official Spotify desktop client'
    $installer = Join-Path $Temp 'SpotifyFullSetup.exe'
    $urls = @(
        'https://download.scdn.co/SpotifyFullSetupX64.exe',
        'https://download.scdn.co/SpotifyFullSetup.exe'
    )
    $ok = $false
    foreach ($u in $urls) {
        try { Info $u; Get-File $u $installer; $ok = $true; break } catch { Warn "Couldn't download ($($_.Exception.Message))" }
    }
    if (-not $ok) { Die 'Could not download Spotify. Check your internet connection and try again.' }

    $sig = Get-AuthenticodeSignature -FilePath $installer
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Spotify') {
        Die "The downloaded installer isn't validly signed by Spotify (status: $($sig.Status)). Stopping for safety."
    }
    Info "Signed by: $($sig.SignerCertificate.GetNameInfo('SimpleName', $false))"

    Step 'Unpacking Spotify into App\Spotify (no system install)'
    $extract = Join-Path $Temp 'spotify-extract'
    if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
    New-Item -ItemType Directory -Path $extract -Force | Out-Null
    $p = Start-Process -FilePath $installer -ArgumentList @('/extract', "`"$extract`"") -Wait -PassThru
    $found = Get-ChildItem -Path $extract -Filter 'Spotify.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $found) { Die "Spotify's installer didn't unpack (exit code $($p.ExitCode))." }

    Stop-PortableSpotify
    if (Test-Path $SpotifyDir) { Remove-Item $SpotifyDir -Recurse -Force }
    New-Item -ItemType Directory -Path $App -Force | Out-Null
    Move-Item -Path $found.Directory.FullName -Destination $SpotifyDir
    Info "Spotify $((Get-Item $SpotifyExe).VersionInfo.FileVersion)"

    # Lightweight: keep only the English + your Windows UI language Chromium locale packs
    $loc = Join-Path $SpotifyDir 'locales'
    if (Test-Path (Join-Path $loc 'en-US.pak')) {
        $keep = @('en-US.pak', "$((Get-UICulture).Name).pak", "$((Get-UICulture).TwoLetterISOLanguageName).pak")
        $removed = 0
        Get-ChildItem $loc -Filter '*.pak' | Where-Object { $keep -notcontains $_.Name } | ForEach-Object { Remove-Item $_.FullName -Force; $removed++ }
        if ($removed) { Info "Trimmed $removed unused language packs" }
    }
}

function Install-Spicetify {
    Step 'Downloading the Spicetify CLI'
    $arch = 'x64'
    if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { $arch = 'arm64' }
    $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/spicetify/cli/releases/latest' -Headers @{ 'User-Agent' = 'SpotifyPortable-Setup' }
    $ver = $rel.tag_name -replace '^v', ''
    $zip = Join-Path $Temp 'spicetify.zip'
    Get-File "https://github.com/spicetify/cli/releases/download/v$ver/spicetify-$ver-windows-$arch.zip" $zip
    if (Test-Path $SpiceDir) { Remove-Item $SpiceDir -Recurse -Force }
    Expand-Archive -Path $zip -DestinationPath $SpiceDir -Force
    if (-not (Test-Path $SpiceExe)) { Die 'Spicetify archive did not contain spicetify.exe.' }
    Info "Spicetify $ver"
}

function Install-SpicyLyrics {
    Step 'Installing Spicy Lyrics'
    $ext = Join-Path $SpiceCfg 'Extensions'
    New-Item -ItemType Directory -Path $ext -Force | Out-Null
    $target = Join-Path $ext 'spicy-lyrics.mjs'
    try {
        Get-File $SpicyLyricsUrl $target
        Info 'Got the current loader from the Spicy Lyrics repo'
    } catch {
        Write-Utf8NoBom $target @($SpicyLyricsLoader)
        Info 'Wrote the Spicy Lyrics loader'
    }
    Info 'The loader pulls the newest Spicy Lyrics each time Spotify starts, so it stays up to date.'
}

function Install-SpicyFeed {
    # Copies the bundled companion extension (next to this script) into the
    # Extensions folder, if present. It reads Spicy Lyrics' rendered lyrics and
    # exposes them as a feed; see spicy-feed.js for how to consume it.
    $src = Join-Path $Root 'spicy-feed.js'
    if (-not (Test-Path $src)) { return $false }
    Step 'Installing the Spicy Feed companion'
    $ext = Join-Path $SpiceCfg 'Extensions'
    New-Item -ItemType Directory -Path $ext -Force | Out-Null
    Copy-Item $src (Join-Path $ext 'spicy-feed.js') -Force
    Info 'spicy-feed.js in place (window.SpicyFeed / "SPICYFEED" console lines / "spicyfeed" event)'
    return $true
}

function Invoke-Spicetify([string[]]$CliArgs) {
    $env:SPICETIFY_CONFIG = $SpiceCfg
    $env:SPICETIFY_STATE  = $SpiceState
    & $SpiceExe @CliArgs | Out-Host
    return $LASTEXITCODE
}

# ================================================================== main

Write-Host 'Spotify Portable setup' -ForegroundColor Green
Write-Host "Folder: $Root"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdmin) { Die 'Please run Setup.cmd normally, not "as administrator". Spicetify refuses to run elevated.' }
if (-not (Test-Path $Launcher)) { Die "Spotify Portable.exe is missing from $Root." }

New-Item -ItemType Directory -Path $Temp, $Data, $SpiceCfg, $SpiceState -Force | Out-Null

$freshSpotify = $false
if ($Update -or -not (Test-Path $SpotifyExe)) { Install-Spotify; $freshSpotify = $true }
if ($Update -or -not (Test-Path $SpiceExe))   { Install-Spicetify }
Install-SpicyLyrics
$hasFeed = Install-SpicyFeed

Stop-PortableSpotify

# ---- figure out where this Spotify keeps its prefs (needed by Spicetify)
$prefs = $null
$exeVer = (Get-Item $SpotifyExe).VersionInfo.FileVersion
$exeVerShort = ''
if ($exeVer) { $exeVerShort = (($exeVer -split '\.') | Select-Object -First 3) -join '.' }

function Test-PrefsMatches([string]$Path) {
    $v = Get-PrefsVersion $Path
    return ($v -and $v.StartsWith($exeVerShort))
}

if (-not $freshSpotify -and (Test-Path $ModeFile)) {
    $saved = (Get-Content $ModeFile -TotalCount 2)[1]
    if ($saved -and (Test-PrefsMatches $saved)) { $prefs = $saved }
}

if (-not $prefs) {
    Step 'Starting Spotify once so it creates its settings file'
    Info 'A Spotify window will open and close by itself. You can log in now or later.'
    $start = Get-Date
    Start-Process -FilePath $Launcher
    for ($i = 0; $i -lt 90 -and -not $prefs; $i++) {
        Start-Sleep -Seconds 1
        foreach ($c in @($PortablePrefs, $SystemPrefs)) {
            if ((Test-Path $c) -and (Get-Item $c).LastWriteTime -ge $start.AddSeconds(-2) -and (Test-PrefsMatches $c)) { $prefs = $c; break }
        }
    }
    Start-Sleep -Seconds 5
    Stop-PortableSpotify
    if (-not $prefs) {
        foreach ($c in @($PortablePrefs, $SystemPrefs)) { if (Test-PrefsMatches $c) { $prefs = $c; break } }
    }
    if (-not $prefs) { Die "Spotify didn't create its settings file. Open 'Spotify Portable.exe', wait about 30 seconds, close it, then run Setup.cmd again." }
}

if ($prefs -eq $PortablePrefs) {
    $mode = 'portable'
    Info 'Login, settings and cache are stored inside this folder (Data\).'
} else {
    $mode = 'shared'
    Warn 'This Spotify build ignores the portable data folder, so it uses the normal'
    Warn "AppData settings ($prefs). The program itself still lives only in this folder."
}
Write-Utf8NoBom $ModeFile @($mode, $prefs)

# ---- lightweight Spotify settings (only when the settings belong to this copy)
if ($mode -eq 'portable') {
    Step 'Applying lightweight Spotify settings'
    Set-Prefs $prefs @{
        'storage.size'             = '1024'     # cap the song cache at 1 GB
        'app.autostart-mode'       = '"off"'    # don't start with Windows
        'app.autostart-configured' = 'true'
    }
    Info 'Cache capped at 1 GB, start-with-Windows off'
}

# Remove any start-with-Windows entry that points at this portable copy
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$run = Get-ItemProperty -Path $runKey -Name 'Spotify' -ErrorAction SilentlyContinue
if ($run -and $run.Spotify -and $run.Spotify.IndexOf($Root, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
    Remove-ItemProperty -Path $runKey -Name 'Spotify' -ErrorAction SilentlyContinue
    Info 'Removed the start-with-Windows entry this copy added'
}

# ---- Spicetify config: lean, only what Spicy Lyrics needs
Step 'Configuring Spicetify (lean mode)'
$ini = Read-Ini $SpiceIni
Set-Ini $ini 'Setting' 'spotify_path'           $SpotifyDir
Set-Ini $ini 'Setting' 'prefs_path'             $prefs
Set-Ini $ini 'Setting' 'check_spicetify_update' '0'
Set-Ini $ini 'Setting' 'always_enable_devtools' '0'
if (-not $ini['Setting'].Contains('current_theme') -or -not $ini['Setting']['current_theme']) {
    Set-Ini $ini 'Setting' 'current_theme'    ''
    Set-Ini $ini 'Setting' 'inject_css'       '0'
    Set-Ini $ini 'Setting' 'replace_colors'   '0'
    Set-Ini $ini 'Setting' 'inject_theme_js'  '0'
    Set-Ini $ini 'Setting' 'overwrite_assets' '0'
}
Set-Ini $ini 'Preprocesses' 'disable_sentry'     '1'   # no crash telemetry
Set-Ini $ini 'Preprocesses' 'disable_ui_logging' '1'   # no UI event logging
Set-Ini $ini 'Preprocesses' 'remove_rtl_rule'    '1'   # smaller CSS
Set-Ini $ini 'Preprocesses' 'expose_apis'        '1'   # required by Spicy Lyrics
if (-not $ini.Contains('AdditionalOptions') -or -not $ini['AdditionalOptions'].Contains('experimental_features')) {
    Set-Ini $ini 'AdditionalOptions' 'experimental_features' '0'
    Set-Ini $ini 'AdditionalOptions' 'home_config'           '0'
    Set-Ini $ini 'AdditionalOptions' 'sidebar_config'        '0'
    Set-Ini $ini 'AdditionalOptions' 'custom_apps'           ''
}
$exts = @()
if ($ini.Contains('AdditionalOptions') -and $ini['AdditionalOptions'].Contains('extensions')) {
    $exts = @($ini['AdditionalOptions']['extensions'] -split '\|' | Where-Object { $_ })
}
if ($exts -notcontains 'spicy-lyrics.mjs') { $exts += 'spicy-lyrics.mjs' }
if ($hasFeed -and $exts -notcontains 'spicy-feed.js') { $exts += 'spicy-feed.js' }
Set-Ini $ini 'AdditionalOptions' 'extensions' ($exts -join '|')

if ($freshSpotify) {
    # New Spotify files: forget any old backup so Spicetify backs up these ones
    foreach ($d in @('Backup', 'Extracted')) { $p = Join-Path $SpiceState $d; if (Test-Path $p) { Remove-Item $p -Recurse -Force } }
    if ($ini.Contains('Backup')) { $ini['Backup'] = [ordered]@{} }
}
Write-Ini $SpiceIni $ini
Info "Config: $SpiceIni"

# ---- patch Spotify
Step 'Blocking Spotify self-updates (they would install outside this folder)'
[void](Invoke-Spicetify @('spotify-updates', 'block'))

Step 'Applying Spicetify + Spicy Lyrics'
if ($freshSpotify) {
    $code = Invoke-Spicetify @('backup', 'apply', '-n')
} else {
    $code = Invoke-Spicetify @('apply', '-n')
    if ($code -ne 0) {
        Warn 'Plain apply failed, refreshing the backup and trying again...'
        $code = Invoke-Spicetify @('restore', 'backup', 'apply', '-n')
    }
}
if ($code -ne 0) { Die "Spicetify reported an error (exit code $code). Scroll up for details." }

Remove-Item $Temp -Recurse -Force -ErrorAction SilentlyContinue

Write-Host ''
Write-Host 'Done! Start Spotify with "Spotify Portable.exe".' -ForegroundColor Green
Write-Host 'Open the lyrics view (microphone button) while a song plays to see Spicy Lyrics.'
