#!/usr/bin/env bash
set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

echo -e "${BLUE}🚀 Starting production DMG build for Signals & Sorcery...${NC}\n"

# Check if we're in the right directory
if [ ! -f "package.json" ]; then
  echo -e "${RED}❌ Error: package.json not found. Please run this script from the sas-app directory.${NC}"
  exit 1
fi

# Set production environment
echo -e "${YELLOW}🔧 Setting production environment...${NC}"
if [ -f ".env.production" ]; then
  cp .env.production .env
  echo -e "${GREEN}✓ Production environment file loaded${NC}"
  echo "  API URL: https://signalsandsorceryapi.com"
  echo "  Auth URL: https://signalsandsorceryapi.com"
else
  echo -e "${RED}❌ Warning: .env.production not found, using defaults${NC}"
fi

# Export production environment variables
export NODE_ENV=production
export VITE_SAS_API_URL=https://signalsandsorceryapi.com
export VITE_AUTH_URL=https://signalsandsorceryapi.com

# Clean previous builds
echo -e "\n${YELLOW}🧹 Cleaning previous builds...${NC}"
rm -rf dist
rm -rf release
echo -e "${GREEN}✓ Previous builds cleaned${NC}"

# Install dependencies
echo -e "\n${YELLOW}📦 Installing dependencies...${NC}"
# First, ensure node_modules exists and has electron-builder
if [ ! -d "node_modules" ] || [ ! -d "node_modules/electron-builder" ]; then
  echo "  Installing fresh dependencies..."
  rm -rf node_modules package-lock.json
  npm install
else
  echo "  Updating dependencies..."
  npm ci || npm install
fi
echo -e "${GREEN}✓ Dependencies installed${NC}"

# Build all components
echo -e "\n${YELLOW}🔨 Building application components...${NC}"

echo "  Building utils..."
npm run build:utils

echo "  Building MCP server..."
npm run build:mcp

echo "  Building renderer (React app) with production API..."
NODE_ENV=production npm run build:renderer

echo "  Building main process..."
NODE_ENV=production npm run build:main

echo -e "${GREEN}✓ All components built${NC}"

# Verify build outputs
echo -e "\n${YELLOW}🔍 Verifying build outputs...${NC}"
REQUIRED_FILES=(
  "dist/main/index.js"
  "dist/renderer/index.html"
)

BUILD_VALID=true
for file in "${REQUIRED_FILES[@]}"; do
  if [ ! -f "$file" ]; then
    echo -e "${RED}❌ Missing required file: $file${NC}"
    BUILD_VALID=false
  else
    echo -e "${GREEN}✓ Found: $file${NC}"
  fi
done

if [ "$BUILD_VALID" = false ]; then
  echo -e "\n${RED}❌ Build validation failed - missing required files${NC}"
  exit 1
fi

# Verify API endpoints in built files
echo -e "\n${YELLOW}🔍 Verifying API endpoints...${NC}"
if grep -q "signalsandsorceryapi.com" dist/renderer/assets/*.js 2>/dev/null; then
  echo -e "${GREEN}✓ Production API endpoints confirmed in build${NC}"
else
  echo -e "${YELLOW}⚠️  Warning: Could not verify production API endpoints in build${NC}"
fi

# Create DMG distributables
echo -e "\n${YELLOW}📦 Creating DMG installers...${NC}"
echo "  This may take a few minutes..."

# Run electron-builder for macOS
echo "  Building for both Intel (x64) and Apple Silicon (arm64)..."
npx electron-builder --mac --x64 --arm64

# Check if DMG files were created
echo -e "\n${YELLOW}🔍 Checking for DMG files...${NC}"
DMG_COUNT=$(find dist -name "*.dmg" 2>/dev/null | wc -l)

if [ "$DMG_COUNT" -gt 0 ]; then
  echo -e "${GREEN}✓ Successfully created $DMG_COUNT DMG file(s):${NC}"
  find dist -name "*.dmg" -exec basename {} \; | while read dmg; do
    echo "  • $dmg"
  done
  
  echo -e "\n${GREEN}✅ Production build completed successfully!${NC}"
  echo -e "\n${BLUE}📁 DMG files location:${NC}"
  echo "  $(pwd)/dist/"
  
  echo -e "\n${BLUE}📝 Release checklist:${NC}"
  echo "  1. Test DMG installation on a clean macOS system"
  echo "  2. Verify API connection to https://signalsandsorceryapi.com"
  echo "  3. Test PAT token generation and authentication"
  echo "  4. Upload DMG files to GitHub releases"
  echo "  5. Update download links in documentation"
else
  echo -e "${RED}❌ No DMG files were created. Check the build logs above.${NC}"
  exit 1
fi

echo -e "\n${BLUE}🎉 Build artifacts:${NC}"
ls -lh release/*.dmg 2>/dev/null || echo "No DMG files found"
ls -lh release/*.zip 2>/dev/null || echo "No ZIP files found"