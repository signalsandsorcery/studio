#!/usr/bin/env bash
# install-surge-xt.sh - Install Surge XT synthesizer on macOS

set -euo pipefail

echo "Checking for existing Surge XT installation..."

# Target plugin path
SURGE_VST3="/Library/Audio/Plug-Ins/VST3/Surge XT.vst3"

# Function to run command with admin privileges using macOS native dialog
run_with_admin() {
    local cmd="$1"
    local description="$2"

    if [ -n "${TEST_MACOS_PASSWORD:-}" ]; then
        # Automated mode: use password from environment variable
        echo "$TEST_MACOS_PASSWORD" | sudo -S bash -c "$cmd" 2>/dev/null
    else
        # Interactive mode: show native macOS password dialog
        osascript -e "do shell script \"$cmd\" with administrator privileges with prompt \"$description\""
    fi
}

# Function to verify Surge XT is actually installed
verify_installation() {
    if [ -d "$SURGE_VST3" ]; then
        return 0
    fi
    return 1
}

# Check if already properly installed
if verify_installation; then
    echo "✅ Surge XT is already installed!"
    exit 0
fi

# NOTE: We skip Homebrew because `brew install --cask` prompts for password in
# the terminal, which doesn't work when spawned from Electron. Instead, we use
# direct DMG download with osascript for a native macOS password dialog.

# Download latest DMG from GitHub releases
echo "Downloading Surge XT from GitHub releases..."
echo "Fetching release information..."

TMPDIR=$(mktemp -d)
trap "rm -rf $TMPDIR" EXIT

# Surge XT version is pinned for reproducible installs. Override with
# SURGE_XT_VERSION=x.y.z. If the pinned tag (or its macOS DMG asset) can't be
# found, fall back to the latest release so installs still succeed.
SURGE_XT_VERSION="${SURGE_XT_VERSION:-1.3.4}"

# Extract the macOS DMG URL from a GitHub release JSON blob (pkg -> dmg switch).
extract_dmg_url() {
    echo "$1" |
        grep -o '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*macOS[^"]*\.dmg"' |
        grep -o 'https://[^"]*' |
        head -1
}

echo "Fetching Surge XT ${SURGE_XT_VERSION} release info..."
RELEASE_JSON=$(curl -s \
    "https://api.github.com/repos/surge-synthesizer/releases-xt/releases/tags/${SURGE_XT_VERSION}")
DMG_URL=$(extract_dmg_url "$RELEASE_JSON")

# Fall back to the latest release if the pinned version/asset is unavailable.
if [ -z "$DMG_URL" ]; then
    echo "Pinned Surge XT ${SURGE_XT_VERSION} unavailable; falling back to latest release..."
    RELEASE_JSON=$(curl -s \
        https://api.github.com/repos/surge-synthesizer/releases-xt/releases/latest)
    DMG_URL=$(extract_dmg_url "$RELEASE_JSON")
fi

if [ -z "$DMG_URL" ]; then
    echo "Could not find macOS DMG URL (pinned or latest)"
    exit 1
fi

# Download the DMG with progress output that works in non-TTY environments
echo "Downloading Surge XT installer (about 150MB)..."
echo "This may take 1-2 minutes depending on your connection..."

# Use -# for progress but write to stdout, and periodically echo progress
# Since curl progress doesn't work well in non-TTY, we'll show periodic updates
(
    curl -L "$DMG_URL" -o "$TMPDIR/surge-xt.dmg" -s &
    CURL_PID=$!

    # Monitor download progress by checking file size
    while kill -0 $CURL_PID 2>/dev/null; do
        if [ -f "$TMPDIR/surge-xt.dmg" ]; then
            SIZE=$(stat -f%z "$TMPDIR/surge-xt.dmg" 2>/dev/null || echo "0")
            # Surge XT is ~150MB
            PERCENT=$((SIZE * 100 / 157286400))
            if [ $PERCENT -gt 100 ]; then PERCENT=100; fi
            echo "Downloading... ${PERCENT}%"
        fi
        sleep 2
    done

    wait $CURL_PID
    exit $?
)

if [ $? -ne 0 ]; then
    echo "Failed to download Surge XT DMG"
    exit 1
fi

# Verify download
if [ ! -f "$TMPDIR/surge-xt.dmg" ] || [ ! -s "$TMPDIR/surge-xt.dmg" ]; then
    echo "Downloaded file is empty or missing"
    exit 1
fi

echo "Download complete. Preparing installer..."

# Mount the DMG
echo "Mounting disk image..."
MOUNT_POINT=$(hdiutil attach "$TMPDIR/surge-xt.dmg" -nobrowse -readonly | tail -1 | awk '{print $3}')

if [ -z "$MOUNT_POINT" ] || [ ! -d "$MOUNT_POINT" ]; then
    echo "Failed to mount DMG"
    exit 1
fi

# Find the pkg installer in the mounted DMG
PKG_PATH=$(find "$MOUNT_POINT" -name "*.pkg" -maxdepth 1 | head -1)

if [ -z "$PKG_PATH" ] || [ ! -f "$PKG_PATH" ]; then
    hdiutil detach "$MOUNT_POINT" -quiet 2>/dev/null || true
    echo "Could not find installer package in DMG"
    exit 1
fi

echo "Running installer (you may need to enter your password)..."

# Install the package
if run_with_admin "installer -pkg '$PKG_PATH' -target /" "Signals & Sorcery Studio needs to install Surge XT synthesizer"; then
    hdiutil detach "$MOUNT_POINT" -quiet 2>/dev/null || true

    echo "Verifying installation..."

    # Verify installation
    if verify_installation; then
        echo "Surge XT installed successfully!"
        exit 0
    else
        echo "Installation completed but plugin not found at expected location"
        exit 1
    fi
else
    hdiutil detach "$MOUNT_POINT" -quiet 2>/dev/null || true
    echo "Installation failed or was cancelled"
    exit 1
fi
