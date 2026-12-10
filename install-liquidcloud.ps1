<# LiquidCloud + Bridged Spices first-run installer (Windows PowerShell 5.1+). #>
[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'LiquidCloud'),
    [string]$BridgedSpicesSource = '',
    [switch]$SkipAdblockify
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$SourceRoot = if ($PSScriptRoot) { $PSScriptRoot } else { '' }
$Portable = Join-Path $InstallRoot 'Spotify Portable'
$Overlay = Join-Path $InstallRoot "Pretzel's Lyrics Overlay.exe"
$Bridged = Join-Path $InstallRoot 'Bridged Spices.exe'
$AssetRoot = Join-Path $InstallRoot 'installer-assets'
$AssetBase = 'https://raw.githubusercontent.com/Cagiest/LiquidCloud/main/installer-assets'
$Ttml = Join-Path $InstallRoot 'SpicyTTMLS'
$State = Join-Path $env:LOCALAPPDATA 'Bridged Spices'
$Cache = Join-Path $Portable 'Data\Local\Spotify\Browser\Service Worker\CacheStorage'
$Marker = Join-Path $Portable '.portable-initialized'
function Step([string]$Text) { Write-Host "`n==> $Text" -ForegroundColor Cyan }
function Fail([string]$Text) { throw $Text }
function Get-Asset([string]$Relative) {
    $dest = Join-Path $AssetRoot $Relative
    if (Test-Path $dest) { return $dest }
    $local = if ($SourceRoot) { Join-Path $SourceRoot ('installer-assets\' + $Relative) } else { '' }
    New-Item -ItemType Directory -Path (Split-Path $dest) -Force | Out-Null
    if ($local -and (Test-Path $local)) { Copy-Item -LiteralPath $local -Destination $dest -Force; return $dest }
    $url = $AssetBase + '/' + ($Relative -replace '\\','/' -replace ' ','%20')
    Write-Host "    Downloading $Relative" -ForegroundColor DarkGray
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $dest
    return $dest
}
$Template = Join-Path $AssetRoot 'Spotify Portable'
$OverlaySource = Get-Asset "Pretzel's Lyrics Overlay.exe"
$BridgedSpicesSource = if ($BridgedSpicesSource) { $BridgedSpicesSource } else { Get-Asset 'Bridged Spices.exe' }
if (-not (Test-Path (Join-Path $Template 'Setup.ps1'))) { Fail 'Spotify Portable\Setup.ps1 could not be downloaded.' }

Step 'Creating the LiquidCloud installation'
New-Item -ItemType Directory -Path $InstallRoot,$Portable,$Ttml,$State -Force | Out-Null
foreach ($name in @('Setup.ps1','Setup.cmd','Update.cmd','Spicetify.cmd','launcher.ini','Spotify Portable.exe','spicy-feed.js','spicy-cache-export.js','spicy-ttml-cli.js','README.txt')) {
    $src = Join-Path $Template $name
    if (-not (Test-Path $src)) { $src = Get-Asset ('Spotify Portable\' + $name) }
    Copy-Item -LiteralPath $src -Destination (Join-Path $Portable $name) -Force
}
if (Test-Path $OverlaySource) { Copy-Item -LiteralPath $OverlaySource -Destination $Overlay -Force }
Copy-Item -LiteralPath $BridgedSpicesSource -Destination $Bridged -Force

Step 'Downloading Spotify, Spicetify, and Spicy Lyrics'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Portable 'Setup.ps1')
if ($LASTEXITCODE -ne 0) { Fail "Spotify Portable setup failed with exit code $LASTEXITCODE." }
$extDir = Join-Path $Portable 'Data\Spicetify\Extensions'
$ini = Join-Path $Portable 'Data\Spicetify\config-xpui.ini'
New-Item -ItemType Directory -Path $extDir -Force | Out-Null
$bridgeExtension = Get-Asset 'spicetify-compat.js'
Copy-Item -LiteralPath $bridgeExtension -Destination (Join-Path $extDir 'spicetify-compat.js') -Force
if (-not $SkipAdblockify) { Invoke-WebRequest -UseBasicParsing -Uri 'https://raw.githubusercontent.com/rxri/spicetify-extensions/main/adblock/adblock.js' -OutFile (Join-Path $extDir 'adblock.js') }
if (Test-Path $ini) {
    $names = @('spicy-lyrics.mjs','spicy-feed.js','spicy-cache-export.js','spicetify-compat.js'); if (-not $SkipAdblockify) { $names += 'adblock.js' }
    $text = Get-Content -LiteralPath $ini -Raw; $line = 'extensions              = ' + ($names -join '|')
    if ($text -match '(?m)^\s*extensions\s*=.*$') { $text = [regex]::Replace($text,'(?m)^\s*extensions\s*=.*$',$line) } else { $text += "`r`n[AdditionalOptions]`r`n$line`r`n" }
    [IO.File]::WriteAllText($ini,$text,(New-Object Text.UTF8Encoding($false)))
}
$spice = Join-Path $Portable 'App\Spicetify\spicetify.exe'
if (Test-Path $spice) { $env:SPICETIFY_CONFIG=Join-Path $Portable 'Data\Spicetify'; $env:SPICETIFY_STATE=Join-Path $Portable 'Data\Spicetify\State'; & $spice apply -n | Out-Host }

Step 'Starting Bridged Spices and configuring its cache'
$env:SPICY_CACHE_ROOT=$Cache; $env:SPICY_TTML_ROOT=$Ttml; $env:SPICY_COMPAT_STATE=$State
[Environment]::SetEnvironmentVariable('SPICY_CACHE_ROOT',$Cache,'User'); [Environment]::SetEnvironmentVariable('SPICY_TTML_ROOT',$Ttml,'User'); [Environment]::SetEnvironmentVariable('SPICY_COMPAT_STATE',$State,'User')
Start-Process -FilePath $Bridged -WorkingDirectory $InstallRoot | Out-Null
$tokenFile = Join-Path $State 'access-token.txt'
for ($i=0; $i -lt 30 -and -not (Test-Path $tokenFile); $i++) { Start-Sleep -Milliseconds 250 }
if (-not (Test-Path $tokenFile)) { Fail 'Bridged Spices did not create its access token.' }
$token = (Get-Content $tokenFile -Raw | ConvertFrom-Json).value
if ([string]::IsNullOrWhiteSpace($token)) { Fail 'Bridged Spices returned an empty access token.' }

Step 'Configuring the overlay'
$settingsDir = Join-Path $env:APPDATA "Pretzel's Lyrics Overlay"; $settingsFile = Join-Path $settingsDir 'settings.json'; New-Item -ItemType Directory -Path $settingsDir -Force | Out-Null
$settings = if (Test-Path $settingsFile) { Get-Content $settingsFile -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
if (-not ($settings.PSObject.Properties.Name -contains 'bridgedKey')) { $settings | Add-Member NoteProperty bridgedKey $token } else { $settings.bridgedKey=$token }
if ($settings.PSObject.Properties.Name -contains 'portableSpotifyPath') { $settings.PSObject.Properties.Remove('portableSpotifyPath') }; if ($settings.PSObject.Properties.Name -contains 'ttmlFolder') { $settings.PSObject.Properties.Remove('ttmlFolder') }
$settings | ConvertTo-Json -Depth 12 | Set-Content $settingsFile -Encoding UTF8
if (-not (Test-Path $Marker)) { Step 'First-run Spotify login'; Start-Process -FilePath (Join-Path $Portable 'Spotify Portable.exe') -WorkingDirectory $Portable | Out-Null; Read-Host 'Log into Spotify, let Spicetify load, then press Enter here to enable background mode'; New-Item -ItemType File -Path $Marker -Force | Out-Null }
if (Test-Path $Overlay) { Step 'Starting LiquidCloud'; Start-Process -FilePath $Overlay -WorkingDirectory $InstallRoot | Out-Null }
Write-Host "`nLiquidCloud + Bridged Spices installation complete: $InstallRoot" -ForegroundColor Green
Write-Host "Bridged Spices token: $token" -ForegroundColor Yellow
Write-Host 'Install the LiquidCloud userscript from https://github.com/Cagiest/LiquidCloud/blob/main/liquidcloud.user.js' -ForegroundColor Yellow
