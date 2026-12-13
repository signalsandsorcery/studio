#!/usr/bin/env node

/**
 * Install platform-specific dev tooling that cannot live in package.json.
 *
 * create-dmg depends on appdmg, which declares {"os": ["darwin"]} — npm
 * hard-fails the whole install with EBADPLATFORM on Windows/Linux if it is a
 * regular devDependency. It also must NOT be an optionalDependency: those are
 * production deps, and electron-builder would bundle DMG tooling into the
 * shipped app. So it is installed here, darwin-only, with --no-save.
 *
 * Skip with SKIP_PLATFORM_DEV_DEPS=true (e.g. minimal CI lanes that never
 * build a DMG).
 */

const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

if (process.env.SKIP_PLATFORM_DEV_DEPS === 'true') {
  console.log('[postinstall-platform-deps] skipped (SKIP_PLATFORM_DEV_DEPS=true)');
  process.exit(0);
}

if (process.platform !== 'darwin') {
  console.log(`[postinstall-platform-deps] nothing to do on ${process.platform}`);
  process.exit(0);
}

const CREATE_DMG_SPEC = 'create-dmg@^7.0.0';
const createDmgPath = path.join(__dirname, '..', 'node_modules', 'create-dmg', 'package.json');

if (fs.existsSync(createDmgPath)) {
  console.log('[postinstall-platform-deps] create-dmg already present');
  process.exit(0);
}

console.log(`[postinstall-platform-deps] installing ${CREATE_DMG_SPEC} (darwin dev tool, --no-save)...`);
try {
  execSync(`npm install --no-save --no-audit --no-fund "${CREATE_DMG_SPEC}"`, {
    stdio: 'inherit',
    cwd: path.join(__dirname, '..'),
  });
} catch (err) {
  // Non-fatal: scripts/build-dmg-alt.sh falls back to hdiutil when create-dmg
  // is unavailable. Warn loudly instead of failing every npm install.
  console.warn(`[postinstall-platform-deps] WARNING: create-dmg install failed: ${err.message}`);
  console.warn('[postinstall-platform-deps] DMG builds will fall back to hdiutil styling.');
}
