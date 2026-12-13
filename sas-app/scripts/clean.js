#!/usr/bin/env node
/**
 * Cross-platform `rm -rf` for npm scripts (cmd.exe has no rm). Deletes each
 * argument recursively, resolving relative paths against the sas-app root.
 *
 *   node scripts/clean.js dist/main dist/preload dist/renderer
 */

const fs = require('fs');
const path = require('path');

const PROJECT_ROOT = path.resolve(__dirname, '..');

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error('Usage: node scripts/clean.js <dir> [dir...]');
  process.exit(1);
}

for (const target of targets) {
  const resolved = path.resolve(PROJECT_ROOT, target);
  // Refuse anything that escapes the repo — a typo must never rm the home dir.
  if (!resolved.startsWith(PROJECT_ROOT + path.sep)) {
    console.error(`clean.js: refusing to delete outside the project root: ${resolved}`);
    process.exit(1);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  console.log(`cleaned ${target}`);
}
