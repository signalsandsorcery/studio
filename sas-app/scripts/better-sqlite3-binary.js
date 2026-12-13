'use strict';
/* eslint-disable @typescript-eslint/no-var-requires -- CommonJS script */
/**
 * Which better-sqlite3 addon file a process loads. Mirrors better-sqlite3 13's lib/binding.js:
 *
 *   build/Debug/better_sqlite3.node, then build/Release/better_sqlite3.node (both exist only when one was compiled
 *   on purpose), then prebuilds/<platform>-<arch>.node (linuxmusl-<arch> on a musl Linux).
 *
 * One answer for three callers: scripts/rebuild-electron.js (the file to ad-hoc sign), the jest shim
 * (src/test/jest/better-sqlite3-env.js) and the packaged-app check (scripts/verify-packaged-deps.js). Pure: the
 * caller passes `existsSync`, so a test, or a jest config whose suites mock fs, decides what exists.
 */
const path = require('path');

const PREBUILD_PLATFORMS = ['linux', 'darwin', 'win32'];
const PREBUILD_ARCHS = ['x64', 'arm64'];
/** better-sqlite3 13's prebuilds are compiled with NAPI_VERSION=10 (binding.gyp): Node 22.14.0 is the first 22.x. */
const MIN_NODE_API = 10;

/** `prebuilds/` file name for a target, or null when better-sqlite3 ships none for it. */
function prebuildName({ platform = process.platform, arch = process.arch, musl = false } = {}) {
  if (!PREBUILD_PLATFORMS.includes(platform) || !PREBUILD_ARCHS.includes(arch)) return null;
  return `${platform === 'linux' && musl ? 'linuxmusl' : platform}-${arch}.node`;
}

/** Every file better-sqlite3 would try, in its own order. */
function candidates(dir, target = {}) {
  const list = [
    path.join(dir, 'build', 'Debug', 'better_sqlite3.node'),
    path.join(dir, 'build', 'Release', 'better_sqlite3.node'),
  ];
  const pre = prebuildName(target);
  if (pre) list.push(path.join(dir, 'prebuilds', pre));
  return list;
}

/** The file better-sqlite3 in `dir` loads for `target`, or null when it would find none. */
function betterSqliteBinary(dir, { existsSync = require('fs').existsSync, ...target } = {}) {
  return candidates(dir, target).find((p) => existsSync(p)) || null;
}

/** Same libc test better-sqlite3 uses (the loader's mapped libc, then the report). Only meaningful on Linux. */
function isMuslLinux() {
  if (process.platform !== 'linux') return false;
  try {
    const maps = require('fs').readFileSync('/proc/self/maps', 'latin1');
    if (/\/ld-musl-[^/\s]*\.so/.test(maps)) return true;
    if (/\/(?:ld-linux[^/\s]*|libc)\.so\.\d/.test(maps)) return false;
  } catch {
    // fall through to the report
  }
  return !process.report.getReport().header.glibcVersionRuntime;
}

/**
 * Refuse a Node whose Node-API is older than the prebuild's. Measured on Mac B: Node 20.20.2 (Node-API 9) does not
 * refuse the addon, it SIGSEGVs (exit 139) on load; a clear message is better than a crash.
 */
function assertNodeApi(napi = process.versions.napi, node = process.version) {
  if (!(Number(napi) >= MIN_NODE_API)) {
    throw new Error(
      `better-sqlite3 13 needs Node-API ${MIN_NODE_API} (Node >= 22.14.0); this is Node ${node} (Node-API ${napi}). ` +
        'Use the repo pin (.nvmrc / .tool-versions).'
    );
  }
}

module.exports = { MIN_NODE_API, prebuildName, candidates, betterSqliteBinary, isMuslLinux, assertNodeApi };
