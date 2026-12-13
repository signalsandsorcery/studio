#!/usr/bin/env bash
set -euo pipefail

echo "📦 Installing dependencies for production build..."

# Remove old node_modules if it exists
if [ -d "node_modules" ]; then
  echo "  Removing old node_modules..."
  rm -rf node_modules
fi

# Remove package-lock if it exists to ensure fresh install
if [ -f "package-lock.json" ]; then
  echo "  Removing package-lock.json..."
  rm -f package-lock.json
fi

# Install without running postinstall scripts first
echo "  Installing dependencies (without postinstall)..."
npm install --ignore-scripts

# Now run the postinstall manually
echo "  Running postinstall scripts..."
npx electron-builder install-app-deps || true

echo "✅ Dependencies installed successfully!"
echo ""
echo "You can now run: npm run dist:prod"