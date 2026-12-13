#!/usr/bin/env node
/**
 * Cross-platform `chmod +x` for npm scripts. No-op on Windows (execute
 * permission doesn't exist there; the CLI runs via `node`).
 *
 *   node scripts/make-executable.js dist/cli/sas.js
 */

const fs = require('fs');
const path = require('path');

if (process.platform === 'win32') process.exit(0);

for (const target of process.argv.slice(2)) {
  const resolved = path.resolve(__dirname, '..', target);
  try {
    fs.chmodSync(resolved, 0o755);
    console.log(`chmod +x ${target}`);
  } catch (err) {
    console.error(`make-executable: ${target}: ${err.message}`);
    process.exit(1);
  }
}
