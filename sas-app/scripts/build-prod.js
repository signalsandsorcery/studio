#!/usr/bin/env node

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

console.log('🚀 Starting production build...\n');

// Check if we're in the right directory
if (!fs.existsSync('package.json')) {
  console.error('❌ Error: package.json not found. Are you in the sas-app directory?');
  process.exit(1);
}

// Clean previous builds
console.log('🧹 Cleaning previous builds...');
if (fs.existsSync('dist')) {
  fs.rmSync('dist', { recursive: true, force: true });
}

// Install dependencies
console.log('📦 Installing dependencies...');
execSync('npm ci', { stdio: 'inherit' });

// Build renderer (React app)
console.log('🎨 Building renderer (React app)...');
execSync('npm run build:renderer', { stdio: 'inherit' });

// Build main process
console.log('⚡ Building main process...');
execSync('npm run build:main', { stdio: 'inherit' });

// Verify build outputs
const requiredFiles = [
  'dist/main/index.js',
  'dist/renderer/index.html'
];

let buildValid = true;
for (const file of requiredFiles) {
  if (!fs.existsSync(file)) {
    console.error(`❌ Missing required file: ${file}`);
    buildValid = false;
  }
}

if (!buildValid) {
  console.error('\n❌ Build failed - missing required files');
  process.exit(1);
}

console.log('\n✅ Build completed successfully!');
console.log('\nNext steps:');
console.log('  • To try the app with its runtime inputs: npm run electron');
console.log('  • Installer builds use the producer workspace.');
