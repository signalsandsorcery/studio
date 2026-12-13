#!/usr/bin/env node
'use strict';
/* eslint-disable @typescript-eslint/no-var-requires -- CommonJS script */
/**
 * Make sure node_modules/electron/dist holds Electron's binary, as a bounded, explicit step.
 *
 * Electron >= 42 no longer downloads its binary at `npm install`. The first `require('electron')` from Node
 * downloads it on the spot (spawnSync, no timeout) into node_modules/electron/dist; offline that fails mid-run, and on
 * a black-holed network it waits on the socket. This script is the one place that fetches it:
 *
 *   - CI runs it after `npm ci`, before the tests;
 *   - the live drivers (core-proof, the smoke driver) only CHECK dist/ and print `missingElectronMessage`.
 *
 * Exit 0 when the binary is already there (no network). Otherwise run electron's own installer (its cache, mirror and
 * checksum settings apply) with a hard timeout (SAS_ELECTRON_INSTALL_TIMEOUT_MS, default 300000), then check again;
 * any failure prints what to do and exits 1.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_TIMEOUT_MS = 300000;

/** electron's install.js getPlatformPath(): the executable inside dist/. */
function platformPath(platform = process.platform) {
  if (platform === 'darwin' || platform === 'mas') return 'Electron.app/Contents/MacOS/Electron';
  if (platform === 'win32') return 'electron.exe';
  return 'electron';
}

/** electron's install.js isInstalled(): dist/version matches the package, path.txt names the executable, it exists. */
function electronStatus(electronDir, { platform = process.platform, existsSync = fs.existsSync, readFileSync = fs.readFileSync } = {}) {
  const version = JSON.parse(readFileSync(path.join(electronDir, 'package.json'), 'utf8')).version;
  const executable = path.join(electronDir, 'dist', platformPath(platform));
  let installed = false;
  try {
    installed =
      String(readFileSync(path.join(electronDir, 'dist', 'version'), 'utf8')).replace(/^v/, '').trim() === version &&
      String(readFileSync(path.join(electronDir, 'path.txt'), 'utf8')) === platformPath(platform) &&
      existsSync(executable);
  } catch {
    installed = false;
  }
  return { version, executable, installed };
}

/** What to tell a person whose tree has no Electron binary. */
function missingElectronMessage(electronDir, version) {
  return (
    `Electron ${version}'s binary is missing from ${path.join(electronDir, 'dist')} ` +
    '(Electron >= 42 does not download it at npm install). With network access, run `node scripts/ensure-electron.js` ' +
    'in sas-app (or electron\'s own `npx install-electron --no`), then retry.'
  );
}

function ensureElectron({ electronDir, timeoutMs = DEFAULT_TIMEOUT_MS, spawn = spawnSync, log = console.log, platform = process.platform } = {}) {
  const before = electronStatus(electronDir, { platform });
  if (before.installed) {
    log(`[ensure-electron] Electron ${before.version} present: ${before.executable}`);
    return before;
  }
  log(`[ensure-electron] Electron ${before.version} binary missing; downloading (timeout ${timeoutMs} ms)...`);
  const r = spawn(process.execPath, [path.join(electronDir, 'install.js')], { stdio: 'inherit', timeout: timeoutMs, killSignal: 'SIGKILL' });
  const after = electronStatus(electronDir, { platform });
  if (r.status === 0 && after.installed) {
    log(`[ensure-electron] Electron ${after.version} installed: ${after.executable}`);
    return after;
  }
  const why = r.error && r.error.code === 'ETIMEDOUT' ? `the download did not finish in ${timeoutMs} ms` : r.signal ? `the installer was killed (${r.signal})` : `the installer exited ${r.status}`;
  throw new Error(`[ensure-electron] ${why}. ${missingElectronMessage(electronDir, before.version)}`);
}

module.exports = { DEFAULT_TIMEOUT_MS, platformPath, electronStatus, missingElectronMessage, ensureElectron };

if (require.main === module) {
  try {
    const timeoutMs = Number(process.env.SAS_ELECTRON_INSTALL_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
    const electronDir = process.env.SAS_ELECTRON_DIR || path.dirname(require.resolve('electron/package.json'));
    ensureElectron({ electronDir, timeoutMs });
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
