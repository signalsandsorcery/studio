# Install Surge XT on Windows — twin of install-surge-xt.sh (macOS).
#
# Downloads the pinned Surge XT release's win64 setup from GitHub and runs it
# silently (Inno Setup; a UAC elevation prompt appears — that's the Windows
# equivalent of the macOS admin-password dialog). Progress lines on stdout are
# forwarded to the renderer by SurgeManager.
#
# Override the pinned version with SURGE_XT_VERSION=x.y.z; falls back to the
# latest release when the pinned tag (or its win64 asset) is unavailable.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$version = if ($env:SURGE_XT_VERSION) { $env:SURGE_XT_VERSION } else { '1.3.4' }

function Get-Win64SetupAsset($release) {
    return $release.assets |
        Where-Object { $_.name -match 'win64.*setup\.exe$' } |
        Select-Object -First 1
}

Write-Output "Fetching Surge XT $version release info..."
$asset = $null
try {
    $release = Invoke-RestMethod "https://api.github.com/repos/surge-synthesizer/releases-xt/releases/tags/$version"
    $asset = Get-Win64SetupAsset $release
} catch {
    # fall through to latest
}

if (-not $asset) {
    Write-Output "Pinned Surge XT $version unavailable; falling back to latest release..."
    $release = Invoke-RestMethod 'https://api.github.com/repos/surge-synthesizer/releases-xt/releases/latest'
    $asset = Get-Win64SetupAsset $release
}

if (-not $asset) {
    Write-Error 'ERROR: no win64 setup asset found in the Surge XT release'
    exit 1
}

$dest = Join-Path $env:TEMP 'surge-xt-setup.exe'
Write-Output "Downloading $($asset.name)..."
Invoke-WebRequest $asset.browser_download_url -OutFile $dest

Write-Output 'Running installer (a Windows security prompt may appear)...'
$proc = Start-Process -FilePath $dest `
    -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' `
    -Wait -PassThru

Remove-Item $dest -ErrorAction SilentlyContinue

if ($proc.ExitCode -ne 0) {
    Write-Error "ERROR: Surge XT installer exited with code $($proc.ExitCode)"
    exit $proc.ExitCode
}

Write-Output 'Surge XT installation complete.'
