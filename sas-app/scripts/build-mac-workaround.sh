#!/bin/bash

# Build script with workaround for macOS DMG creation issues

echo "Building Signals & Sorcery for macOS..."

# Clean previous builds
rm -rf dist/mac*
rm -f dist/*.dmg
rm -f dist/*.zip

# Build the app
npm run build

# Build for macOS without DMG (just the app bundle)
npx electron-builder --mac --config.mac.target.target=dir

# Check if build succeeded
if [ -d "dist/mac" ] || [ -d "dist/mac-arm64" ]; then
    echo "Build successful! App bundles created."
    
    # Create a ZIP file as an alternative to DMG
    if [ -d "dist/mac-arm64" ]; then
        echo "Creating ZIP for ARM64..."
        VERSION=$(node -p "require('./package.json').version.replace(/\./g, '_')")
        cd dist/mac-arm64
        zip -r "../signals-and-sorcery-${VERSION}-arm64.zip" "Signals & Sorcery.app"
        cd ../..
        echo "ARM64 ZIP created: dist/signals-and-sorcery-${VERSION}-arm64.zip"
    fi
    
    if [ -d "dist/mac" ]; then
        echo "Creating ZIP for x64..."
        VERSION=$(node -p "require('./package.json').version.replace(/\./g, '_')")
        cd dist/mac
        zip -r "../signals-and-sorcery-${VERSION}-x64.zip" "Signals & Sorcery.app"
        cd ../..
        echo "x64 ZIP created: dist/signals-and-sorcery-${VERSION}-x64.zip"
    fi
    
    echo ""
    echo "Build complete! Distribution files:"
    ls -la dist/*.zip 2>/dev/null
    
    echo ""
    echo "To create DMG manually later, you can try:"
    echo "  npx create-dmg 'dist/mac-arm64/Signals & Sorcery.app' dist/"
else
    echo "Build failed!"
    exit 1
fi