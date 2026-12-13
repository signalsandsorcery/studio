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
export NODE_ENV=production
export VITE_SAS_API_URL=https://signalsandsorceryapi.com
export VITE_AUTH_URL=https://signalsandsorceryapi.com

# Copy production env file if it exists
if [ -f ".env.production" ]; then
  cp .env.production .env
  echo -e "${GREEN}✓ Production environment configured${NC}"
  echo "  API URL: $VITE_SAS_API_URL"
  echo "  Auth URL: $VITE_AUTH_URL"
fi

# Clean previous builds
echo -e "\n${YELLOW}🧹 Cleaning previous builds...${NC}"
rm -rf dist release
echo -e "${GREEN}✓ Cleaned${NC}"

# Check if dependencies are installed
echo -e "\n${YELLOW}📦 Checking dependencies...${NC}"
if [ ! -d "node_modules/electron" ] || [ ! -d "node_modules/electron-builder" ]; then
  echo "  Dependencies missing or incomplete, installing..."
  npm install
  echo -e "${GREEN}✓ Dependencies installed${NC}"
else
  echo -e "${GREEN}✓ Dependencies already installed${NC}"
fi

# Build all components
echo -e "\n${YELLOW}🔨 Building application...${NC}"

echo "  Building utilities..."
npm run build:utils

echo "  Building MCP server..."
npm run build:mcp

echo "  Building renderer with production API..."
VITE_SAS_API_URL=https://signalsandsorceryapi.com \
VITE_AUTH_URL=https://signalsandsorceryapi.com \
NODE_ENV=production \
npm run build:renderer

echo "  Building main process..."
NODE_ENV=production npm run build:main

echo -e "${GREEN}✓ Build complete${NC}"

# Verify build
echo -e "\n${YELLOW}🔍 Verifying build...${NC}"
if [ ! -f "dist/main/index.js" ] || [ ! -f "dist/renderer/index.html" ]; then
  echo -e "${RED}❌ Build verification failed${NC}"
  exit 1
fi
echo -e "${GREEN}✓ Build verified${NC}"

# Create DMGs
echo -e "\n${YELLOW}📦 Creating DMG installers...${NC}"
echo "  This will take a few minutes..."

# Build for macOS
npx electron-builder --mac --publish never

# Check results
echo -e "\n${YELLOW}🔍 Checking output...${NC}"
# electron-builder outputs to dist/ directory by default
if [ -d "dist" ]; then
  DMG_FILES=$(find dist -name "*.dmg" 2>/dev/null)
  if [ -n "$DMG_FILES" ]; then
    echo -e "${GREEN}✅ Success! DMG files created:${NC}"
    for dmg in $DMG_FILES; do
      size=$(du -h "$dmg" | cut -f1)
      echo "  • $(basename "$dmg") ($size)"
    done
    echo -e "\n${BLUE}📁 Location: $(pwd)/dist/${NC}"
  else
    echo -e "${RED}❌ No DMG files found in dist directory${NC}"
    exit 1
  fi
else
  echo -e "${RED}❌ dist directory not found${NC}"
  exit 1
fi

echo -e "\n${GREEN}🎉 Production build complete!${NC}"
echo -e "\n${BLUE}Next steps:${NC}"
echo "  1. Test the DMG on a clean macOS system"
echo "  2. Verify API connection to $VITE_SAS_API_URL"
echo "  3. Upload to GitHub releases"