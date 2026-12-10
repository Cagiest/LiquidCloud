<#
  Bridged Spices standalone installer.
  Installs only the local Bridged Spices service and its Spicetify companion.
  Spotify, Spicetify, LiquidCloud, and the lyrics overlay are not bundled.
#>
[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'Bridged Spices'),
    [string]$SpicetifyConfig = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$AssetBase = 'https://raw.githubusercontent.com/Cagiest/LiquidCloud/main/installer-assets'
$Exe = Join-Path $InstallRoot 'Bridged Spices.exe'
$Extension = Join-Path $InstallRoot 'spicetify-compat.js'
$Ttml = Join-Path $InstallRoot 'SpicyTTMLS'
$State = $InstallRoot
$CacheSuffix = 'Data\Local\Spotify\Browser\Service Worker\CacheStorage'

function Get-Asset([string]$Name, [string]$Destination) {
    if (Test-Path $Destination) { return }
    New-Item -ItemType Directory -Path (Split-Path $Destination) -Force | Out-Null
    $url = $AssetBase + '/' + ($Name -replace '\\','/' -replace ' ','%20')
    Write-Host "Downloading $Name" -ForegroundColor DarkGray
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $Destination
}
function Find-Directory([string[]]$Candidates, [string]$FileName) {
    foreach ($candidate in $Candidates) { if ($candidate -and (Test-Path (Join-Path $candidate $FileName))) { return $candidate } }
    return ''
}

New-Item -ItemType Directory -Path $InstallRoot,$Ttml -Force | Out-Null
Get-Asset 'Bridged Spices.exe' $Exe
Get-Asset 'spicetify-compat.js' $Extension

$configCandidates = @(
    $SpicetifyConfig,
    'C:\presl\Lyrics\Spotify Portable\Data\Spicetify',
    (Join-Path $env:APPDATA 'spicetify'),
    (Join-Path $env:LOCALAPPDATA 'spicetify'),
    (Join-Path $env:APPDATA 'Spotify\Spicetify'),
    'C:\presl\Lyrics\Spotify Portable\Data\Spicetify'
)
$config = Find-Directory $configCandidates 'config-xpui.ini'
if ($config) {
    $extDir = Join-Path $config 'Extensions'
    New-Item -ItemType Directory -Path $extDir -Force | Out-Null
    Copy-Item -LiteralPath $Extension -Destination (Join-Path $extDir 'spicetify-compat.js') -Force
    $iniPath = Join-Path $config 'config-xpui.ini'
    $ini = Get-Content $iniPath -Raw
    if ($ini -match '(?m)^\s*extensions\s*=') {
        $line = [regex]::Match($ini, '(?m)^\s*extensions\s*=.*$').Value
        if ($line -notmatch '(^|\|)spicetify-compat\.js($|\|)') {
            $line = $line.TrimEnd() + '|spicetify-compat.js'
            $ini = [regex]::Replace($ini, '(?m)^\s*extensions\s*=.*$', $line)
            [IO.File]::WriteAllText($iniPath, $ini, (New-Object Text.UTF8Encoding($false)))
        }
    } else {
        $ini += "`r`n[AdditionalOptions]`r`nextensions              = spicetify-compat.js`r`n"
        [IO.File]::WriteAllText($iniPath, $ini, (New-Object Text.UTF8Encoding($false)))
    }
    Write-Host "Installed companion extension in $extDir" -ForegroundColor Green
} else {
    Write-Host 'Spicetify config was not found; the companion was saved at:' -ForegroundColor Yellow
    Write-Host "  $Extension" -ForegroundColor Yellow
    Write-Host 'Pass -SpicetifyConfig <path-to-Spicetify-config> to install it automatically.' -ForegroundColor Yellow
}

$cacheCandidates = @(
    (Join-Path $env:LOCALAPPDATA ('Spotify\' + $CacheSuffix)),
    (Join-Path $env:LOCALAPPDATA ('Bridged Spices\Spotify\' + $CacheSuffix)),
    'C:\presl\Lyrics\Spotify Portable\Data\Local\Spotify\Browser\Service Worker\CacheStorage'
)
$cache = $cacheCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
$env:SPICY_TTML_ROOT = $Ttml
$env:SPICY_COMPAT_STATE = $State
if ($cache) { $env:SPICY_CACHE_ROOT = $cache }
[Environment]::SetEnvironmentVariable('SPICY_TTML_ROOT',$Ttml,'User')
[Environment]::SetEnvironmentVariable('SPICY_COMPAT_STATE',$State,'User')
if ($cache) { [Environment]::SetEnvironmentVariable('SPICY_CACHE_ROOT',$cache,'User'); Write-Host "Using lyric cache: $cache" -ForegroundColor Green }

$running = Get-Process -Name 'Bridged Spices' -ErrorAction SilentlyContinue
if (-not $running) { Start-Process -FilePath $Exe -WorkingDirectory $InstallRoot | Out-Null }
$tokenFile = Join-Path $State 'access-token.txt'
for ($i=0; $i -lt 40 -and -not (Test-Path $tokenFile); $i++) { Start-Sleep -Milliseconds 250 }
if (-not (Test-Path $tokenFile)) { throw 'Bridged Spices did not create its access token.' }
$token = (Get-Content $tokenFile -Raw | ConvertFrom-Json).value
Write-Host "`nBridged Spices is installed and running." -ForegroundColor Green
Write-Host "Executable: $Exe"
Write-Host "TTML output: $Ttml"
Write-Host "Access token: $token" -ForegroundColor Yellow
