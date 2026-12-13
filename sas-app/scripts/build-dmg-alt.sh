#!/bin/bash
set -e  # Exit on error

# Alternative DMG build script using create-dmg

echo "Building Signals & Sorcery DMG..."

# Fail before credential access or builds when the cutover is not ready.
node scripts/rust-release-contract.js
NOTARIZE=true

# Clean previous builds
rm -rf dist/mac*
rm -f dist/*.dmg
rm -f dist/*.zip

# Build the app first
npm run build

# Build for macOS — arm64 ONLY. Intel/x86_64 was retired with the Windows
# port: release.js builds arm64 natives only, so an x64 app would bundle
# stale Intel binaries. Windows ships from a Windows host via `npm run
# dist:win`; this script must never produce a second mac arch.
# Revalidate immediately before packaging in case the preceding app build changed inputs.
node scripts/rust-release-contract.js || exit 1

echo "Building for macOS (arm64)..."
npx electron-builder --mac --arm64 --config.mac.target.target=dir

node scripts/release-native-signing.js --verify

# Get version once
VERSION=$(node -p "require('./package.json').version.replace(/\./g, '_')")

# package_arch_dmg <arch> <app-source-dir>
# Builds + (optionally) notarizes a single-arch DMG. Tries create-dmg first; if
# that fails to produce a DMG, falls back to hdiutil. ZIP is NOT a fallback —
# the release pipeline (downloads.json publisher) treats per-arch absence as an
# arch-specific failure, and silent ZIPs caused the v2.45.0 x64 drift incident.
package_arch_dmg() {
    local arch="$1"
    local src_dir="$2"
    local out_dmg="dist/signals-and-sorcery-${VERSION}-${arch}.dmg"

    echo "Creating DMG for ${arch} build..."

    # Try create-dmg first (nicer-looking output). Don't `|| true` it — we want
    # the exit status so the fallback only fires on actual failure, not on the
    # warnings create-dmg emits as it succeeds.
    local create_dmg_ok=false
    if npx create-dmg "${src_dir}/Signals & Sorcery.app" dist/ \
        --overwrite \
        --dmg-title="Signals & Sorcery Studio"; then
        create_dmg_ok=true
    else
        echo "❌ create-dmg failed; partial output is not a release artifact"
        return 1
    fi

    # Match only the default-named DMG (not already-renamed ones with arch suffix)
    local default_dmg
    default_dmg=$(ls dist/*.dmg 2>/dev/null | grep -v -E -- '-(arm64|x64)\.dmg$' | head -n 1)

    if [ -n "$default_dmg" ]; then
        mv "$default_dmg" "$out_dmg"
    else
        echo "⚠️  create-dmg did not produce a DMG for ${arch}; falling back to hdiutil…"
        if hdiutil create \
            -volname "Signals & Sorcery Studio" \
            -srcfolder "${src_dir}/Signals & Sorcery.app" \
            -ov -format UDZO \
            "$out_dmg"; then
            echo "✅ hdiutil fallback succeeded for ${arch}"
        else
            echo "❌ DMG creation failed for ${arch} (both create-dmg and hdiutil)"
            echo "   Refusing to ship a ZIP fallback — the release pipeline assumes"
            echo "   per-arch DMGs exist, and a missing DMG silently propagates as"
            echo "   a downloads.json drift (see v2.45.0 x64 incident)."
            echo "   Investigate the create-dmg / hdiutil failure above."
            return 1
        fi
    fi

    codesign --force --sign "Developer ID Application: Stephen Hiehn (PD2P7M9P57)" --timestamp "$out_dmg"
    codesign --verify --strict "$out_dmg"

    # Every release artifact is notarized; failure is fatal.
    if [ "$NOTARIZE" = true ]; then
        echo "📝 Notarizing ${arch} DMG..."
        if xcrun notarytool submit "$out_dmg" \
            --keychain-profile "notarytool-password" \
            --wait; then

            echo "📎 Stapling notarization ticket..."
            xcrun stapler staple "$out_dmg"
            xcrun stapler validate "$out_dmg"
            spctl -a -vv -t install "$out_dmg"
            echo "✅ ${arch} DMG created and notarized: $out_dmg"
        else
            echo "❌ Notarization failed for ${arch} DMG"
            echo "   DMG is signed but not notarized - users will see installation errors on macOS 12+"
            return 1
        fi
    else
        echo "⚠️  ${arch} DMG created (signed but NOT notarized): $out_dmg"
    fi
}

# Package the arm64 build — the only mac artifact we ship.
if [ ! -d "dist/mac-arm64" ]; then
    echo "❌ No ARM64 build found (dist/mac-arm64 doesn't exist) — electron-builder failed above."
    exit 1
fi
package_arch_dmg arm64 "dist/mac-arm64"

# The arm64 DMG is THE mac release artifact — hard-require it. (release.js
# uploads whatever -arm64.dmg it finds and aborts when there is none.)
if [ ! -f "dist/signals-and-sorcery-${VERSION}-arm64.dmg" ]; then
    echo "❌ ARM64 DMG missing after packaging — see errors above."
    exit 1
fi

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "Build complete! Distribution files:"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
ls -lh dist/*.dmg 2>/dev/null || true
echo ""
if [ "$NOTARIZE" = true ]; then
    echo "✅ DMGs are SIGNED and NOTARIZED - ready for distribution"
else
    echo "⚠️  WARNING: DMGs are SIGNED but NOT NOTARIZED"
    echo "   Users on macOS 12+ will see installation permission errors"
    echo "   Set up notarization credentials before releasing"
fi
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
exit 0