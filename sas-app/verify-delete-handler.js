#!/usr/bin/env node
/**
 * Verification script for scene deletion handler
 *
 * This script verifies that:
 * 1. The IPC handler exists in compiled main process
 * 2. The API is exposed in compiled preload
 * 3. The backend service method exists
 */

const fs = require('fs');
const path = require('path');

console.log('=== Scene Delete Handler Verification ===\n');

let allPassed = true;

// Check 1: Main process handler
console.log('1. Checking compiled main process...');
const mainPath = path.join(__dirname, 'dist/main/index.js');
if (!fs.existsSync(mainPath)) {
  console.log('  ❌ Main process not compiled. Run: npm run build');
  allPassed = false;
} else {
  const mainContent = fs.readFileSync(mainPath, 'utf8');
  if (mainContent.includes('project-binding:delete-scene')) {
    console.log('  ✓ IPC handler "project-binding:delete-scene" found');
  } else {
    console.log('  ❌ IPC handler "project-binding:delete-scene" NOT found');
    allPassed = false;
  }
}

// Check 2: Preload API
console.log('\n2. Checking compiled preload...');
const preloadPath = path.join(__dirname, 'dist/preload/index.js');
if (!fs.existsSync(preloadPath)) {
  console.log('  ❌ Preload not compiled. Run: npm run build');
  allPassed = false;
} else {
  const preloadContent = fs.readFileSync(preloadPath, 'utf8');
  if (preloadContent.includes('deleteScene')) {
    console.log('  ✓ deleteScene API found in preload');
  } else {
    console.log('  ❌ deleteScene API NOT found in preload');
    allPassed = false;
  }
}

// Check 3: Source files
console.log('\n3. Checking source files...');
const setupHandlersPath = path.join(__dirname, 'src/main/setup-handlers.ts');
const setupHandlersContent = fs.readFileSync(setupHandlersPath, 'utf8');
if (setupHandlersContent.includes('project-binding:delete-scene')) {
  console.log('  ✓ Handler exists in setup-handlers.ts');
} else {
  console.log('  ❌ Handler NOT found in setup-handlers.ts');
  allPassed = false;
}

const preloadTsPath = path.join(__dirname, 'src/preload/index.ts');
const preloadTsContent = fs.readFileSync(preloadTsPath, 'utf8');
if (preloadTsContent.includes('deleteScene')) {
  console.log('  ✓ deleteScene API exists in preload/index.ts');
} else {
  console.log('  ❌ deleteScene API NOT found in preload/index.ts');
  allPassed = false;
}

// Check 4: Backend service
console.log('\n4. Checking backend service...');
const projectBindingPath = path.join(__dirname, 'src/music-engine/services/project-binding-service.ts');
const projectBindingContent = fs.readFileSync(projectBindingPath, 'utf8');
if (projectBindingContent.includes('async deleteScene(')) {
  console.log('  ✓ deleteScene() method exists in project-binding-service.ts');
} else {
  console.log('  ❌ deleteScene() method NOT found in project-binding-service.ts');
  allPassed = false;
}

// Summary
console.log('\n=== Summary ===');
if (allPassed) {
  console.log('✓ All checks passed!');
  console.log('\nIf delete is still not working:');
  console.log('1. Close the app COMPLETELY (Cmd+Q)');
  console.log('2. Restart: npm run electron:dev');
  console.log('3. Check the browser console for errors');
  console.log('4. Check main process logs for "[IPC] Deleting scene:"');
} else {
  console.log('❌ Some checks failed. Run: npm run build');
}

process.exit(allPassed ? 0 : 1);
