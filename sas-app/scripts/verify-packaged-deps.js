/**
 * Packaged-app guard for `file:` dependencies (S-070).
 *
 * sas-app's main process `require`s built entries of its `file:` dependencies
 * at runtime — the plugin SDK, every plugin, and the arranger contract
 * (`@signalsandsorcery/arranger-contract` → dist/index.cjs). Those dists are
 * gitignored build artifacts; a machine that packages without building them
 * ships an app that throws at `require` on first launch. This check runs in
 * electron-builder's afterPack hook (fix-python-framework.js) for EVERY
 * packaged build (mac dmg/zip/dir, Windows NSIS) and fails the build when any
 * runtime entry is absent from the packed app.
 *
 * Reads the asar header directly (no dependency): an asar starts with a
 * pickled uint32 header size, then a pickled JSON string —
 *   [0..4) 4 · [4..8) headerPickleSize · [8..12) payload · [12..16) jsonLength · [16..) JSON
 * — whose `files` tree lists every entry (unpacked ones too, flagged).
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires -- CommonJS afterPack hook
const fs = require('fs');
// eslint-disable-next-line @typescript-eslint/no-var-requires -- CommonJS afterPack hook
const path = require('path');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { prebuildName } = require('./better-sqlite3-binary');

/**
 * The runtime entry every `file:` dependency must ship: node_modules/<name>/<main>.
 * Only `dependencies` are packaged (devDependencies never are).
 */
function requiredRuntimeEntries(appRoot) {
  const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  const entries = [];
  for (const [name, spec] of Object.entries(pkg.dependencies || {})) {
    if (typeof spec !== 'string' || !spec.startsWith('file:')) continue;
    const depDir = path.resolve(appRoot, spec.slice('file:'.length));
    let depPkg;
    try {
      depPkg = JSON.parse(fs.readFileSync(path.join(depDir, 'package.json'), 'utf8'));
    } catch {
      if (name === '@signalsandsorcery/plugin-sdk') throw new Error('Missing SDK manifest for packaged runtime checks');
      continue; // missing checkout: build:deps reports it
    }
    // Main loads these SDK utilities directly. An intact root entry cannot replace them.
    if (name === '@signalsandsorcery/plugin-sdk') {
      for (const subpath of ['./song-lyrics', './track-onsets', './url-text']) {
        const target = depPkg.exports?.[subpath]?.require;
        if (typeof target !== 'string' || !target.startsWith('./dist/') || path.posix.normalize(target) !== target.slice(2)) {
          throw new Error(`Missing or invalid SDK CommonJS entry: ${subpath}`);
        }
        entries.push(path.posix.join('node_modules', name, target));
      }
    }
    const main = depPkg.main || 'index.js';
    entries.push(path.posix.join('node_modules', name, path.posix.normalize(main.replace(/\\/g, '/'))));
  }
  return entries.sort();
}

/** Parse an asar archive's header → its file tree. */
function readAsarHeader(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const sizeBuf = Buffer.alloc(8);
    fs.readSync(fd, sizeBuf, 0, 8, 0);
    const headerPickleSize = sizeBuf.readUInt32LE(4);
    const headerBuf = Buffer.alloc(headerPickleSize);
    fs.readSync(fd, headerBuf, 0, headerPickleSize, 8);
    const jsonLength = headerBuf.readUInt32LE(4);
    return JSON.parse(headerBuf.toString('utf8', 8, 8 + jsonLength));
  } finally {
    fs.closeSync(fd);
  }
}

/** Does the asar header's tree contain the file at `relPath` (posix)? */
function asarHasFile(header, relPath) {
  let node = header;
  for (const part of relPath.split('/').filter(Boolean)) {
    if (!node || !node.files || !Object.prototype.hasOwnProperty.call(node.files, part)) return false;
    node = node.files[part];
  }
  return !!node && !node.files; // a file, not a directory
}

/**
 * The runtime entries missing from a packed app. `resourcesDir` holds either
 * app.asar or (asar disabled) an app/ directory.
 */
function missingRuntimeEntries(resourcesDir, entries) {
  const asarPath = path.join(resourcesDir, 'app.asar');
  if (fs.existsSync(asarPath)) {
    const header = readAsarHeader(asarPath);
    return entries.filter((e) => !asarHasFile(header, e));
  }
  const appDir = path.join(resourcesDir, 'app');
  return entries.filter((e) => !fs.existsSync(path.join(appDir, ...e.split('/'))));
}

// A present SDK file can still be unreachable if the packaged exports point elsewhere.
// Check the four runtime targets against the producer's staged package without loading it.
function assertSdkPayload(resourcesDir, appRoot) {
  const name = '@signalsandsorcery/plugin-sdk';
  const spec = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')).dependencies?.[name];
  if (typeof spec !== 'string' || !spec.startsWith('file:')) return;
  const root = path.resolve(appRoot, spec.slice(5));
  const archive = path.join(resourcesDir, 'app.asar');
  const packed = fs.existsSync(archive);
  // eslint-disable-next-line @typescript-eslint/no-var-requires -- existing build-time ASAR reader
  const asar = packed ? require('@electron/asar') : null;
  if (asar) asar.uncache(archive);
  const read = rel => {
    const key = path.posix.join('node_modules', name, rel);
    let file = resourcesDir;
    if (asar) {
      // The reader takes a path as this system writes it.
      const member = key.split('/').join(path.sep);
      const info = asar.statFile(archive, member, false);
      if (!info || info.link || info.files) throw new Error('not a regular member: ' + key);
      if (!info.unpacked) {
        if (fs.existsSync(path.join(archive + '.unpacked', key))) throw new Error('unexpected loose copy: ' + key);
        return asar.extractFile(archive, member, false);
      }
    }
    for (const part of [packed ? 'app.asar.unpacked' : 'app', ...key.split('/')]) {
      file = path.join(file, part);
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('linked file or directory: ' + key);
    }
    if (!fs.lstatSync(file).isFile()) throw new Error('not a regular file: ' + key);
    return fs.readFileSync(file);
  };
  try {
    const staged = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const actual = JSON.parse(read('package.json').toString('utf8'));
    for (const field of ['name', 'version', 'type', 'main']) {
      if (actual[field] !== staged[field]) throw new Error('manifest differs at ' + field);
    }
    for (const key of ['.', './song-lyrics', './track-onsets', './url-text']) {
      const exported = staged.exports?.[key];
      // Conditional export ordering affects Node resolution.
      if (!exported || JSON.stringify(actual.exports?.[key]) !== JSON.stringify(exported)) {
        throw new Error('export mismatch at ' + key);
      }
      const target = exported.require;
      if (typeof target !== 'string' || !/^\.\/dist\/[a-zA-Z0-9_-]+\.c?js$/.test(target)) {
        throw new Error('invalid CommonJS export at ' + key);
      }
      const expected = fs.readFileSync(path.join(root, target));
      if (!expected.length || !read(target).equals(expected)) throw new Error('staged bytes differ at ' + key);
    }
  } catch (err) {
    throw new Error('[verify-packaged-deps] SDK check failed: ' + err.message);
  }
}

/** Throw (failing electron-builder) when a runtime entry is absent. */
function assertPackagedRuntimeDeps(resourcesDir, appRoot) {
  const entries = requiredRuntimeEntries(appRoot);
  const missing = missingRuntimeEntries(resourcesDir, entries);
  if (missing.length > 0) {
    throw new Error(
      `[verify-packaged-deps] ${missing.length} file: dependency runtime entr${missing.length === 1 ? 'y is' : 'ies are'} ` +
        `missing from the packaged app:\n  ${missing.join('\n  ')}\n` +
        'Build the dependency dists first (`npm run build:deps` in sas-app), then package again.'
    );
  }
  assertSdkPayload(resourcesDir, appRoot);
  console.log(`[verify-packaged-deps] ${entries.length} file: dependency runtime entries present`);
  return entries;
}

/** The `.node` files under node_modules/<pkg> in the packed app, posix paths relative to the package, sorted. */
function packagedNativeFiles(resourcesDir, pkg) {
  const asarPath = path.join(resourcesDir, 'app.asar');
  const found = [];
  if (fs.existsSync(asarPath)) {
    let node = readAsarHeader(asarPath);
    for (const part of ['node_modules', pkg]) node = node && node.files && Object.prototype.hasOwnProperty.call(node.files, part) ? node.files[part] : null;
    if (!node) return null;
    (function walk(n, rel) {
      for (const [name, child] of Object.entries(n.files || {})) {
        const p = rel ? `${rel}/${name}` : name;
        if (child.files) walk(child, p);
        else if (name.endsWith('.node')) found.push(p);
      }
    })(node, '');
    // A native addon cannot load from inside the asar: it must be on disk in app.asar.unpacked.
    const unpacked = path.join(resourcesDir, 'app.asar.unpacked', 'node_modules', pkg);
    return found.sort().map((p) => (fs.existsSync(path.join(unpacked, ...p.split('/'))) ? p : `${p} (inside the asar, not unpacked)`));
  }
  const dir = path.join(resourcesDir, 'app', 'node_modules', pkg);
  if (!fs.existsSync(dir)) return null;
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), p);
      else if (e.name.endsWith('.node')) found.push(p);
    }
  })(dir, '');
  return found.sort();
}

/**
 * better-sqlite3 13 ships a prebuilt addon for 8 targets. A packaged app must carry exactly the one for its own
 * target, unpacked: on macOS the release verify (release-native-signing.js verifyPackaged) refuses any non-arm64
 * Mach-O (prebuilds/darwin-x64.node), and the Linux/Windows files would be signed and notarized for nothing. The
 * excludes live in package.json build.<mac|win|linux>.files.
 */
function assertBetterSqlite3Packaged(resourcesDir, platform, arch) {
  const want = `prebuilds/${prebuildName({ platform, arch })}`;
  const found = packagedNativeFiles(resourcesDir, 'better-sqlite3');
  if (found === null) throw new Error('[verify-packaged-deps] better-sqlite3 is missing from the packaged app');
  if (found.length !== 1 || found[0] !== want) {
    throw new Error(
      `[verify-packaged-deps] better-sqlite3 must ship exactly ${want} (unpacked) for ${platform}-${arch}; found: ` +
        `${found.join(', ') || 'none'}. Exclude the other prebuilds in package.json build.${platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : 'linux'}.files.`
    );
  }
  console.log(`[verify-packaged-deps] better-sqlite3 ships only ${want}`);
  return want;
}

/**
 * The platform-arch a native binary is built for, from its header: Mach-O (thin or fat), PE or ELF. Reads 4 KiB.
 * 'darwin-fat' for a universal Mach-O (the release verify wants thin arm64), 'unknown' for anything else.
 */
function binaryTarget(file) {
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(4096);
  let n;
  try {
    n = fs.readSync(fd, b, 0, b.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (n >= 8 && b.readUInt32LE(0) === 0xfeedfacf) {
    return { 0x0100000c: 'darwin-arm64', 0x01000007: 'darwin-x64' }[b.readUInt32LE(4)] || 'unknown';
  }
  if (n >= 4 && (b.readUInt32BE(0) === 0xcafebabe || b.readUInt32LE(0) === 0xcafebabe)) return 'darwin-fat';
  if (n >= 20 && b.readUInt32BE(0) === 0x7f454c46) return { 0x3e: 'linux-x64', 0xb7: 'linux-arm64' }[b.readUInt16LE(18)] || 'unknown';
  if (n >= 0x40 && b.toString('latin1', 0, 2) === 'MZ') {
    const pe = b.readUInt32LE(0x3c);
    if (pe + 6 <= n && b.toString('latin1', pe, pe + 4) === 'PE\0\0') {
      return { 0x8664: 'win32-x64', 0xaa64: 'win32-arm64', 0x14c: 'win32-ia32' }[b.readUInt16LE(pe + 4)] || 'unknown';
    }
  }
  return 'unknown';
}

/**
 * Every native addon (`.node`) the packaged app carries on disk (app.asar.unpacked, or app/ with asar off) must be a
 * binary for the build's own target. better-sqlite3, bufferutil and utf-8-validate all ship other platforms'
 * prebuilds; a darwin-x64 Mach-O among them fails the release verify (lipo arm64 only), and the rest are dead weight
 * that osx-sign and notarization would process. Returns the offenders as "<path> (<target>)".
 */
function foreignNativeAddons(resourcesDir, platform, arch) {
  const want = `${platform}-${arch}`;
  const root = fs.existsSync(path.join(resourcesDir, 'app.asar'))
    ? path.join(resourcesDir, 'app.asar.unpacked')
    : path.join(resourcesDir, 'app');
  const out = [];
  (function walk(dir, rel) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), p);
      else if (e.isFile() && e.name.endsWith('.node')) {
        const t = binaryTarget(path.join(dir, e.name));
        if (t !== want) out.push(`${p} (${t})`);
      }
    }
  })(root, '');
  return out.sort();
}

/** Throw (failing electron-builder) when any packaged native addon is not for the build's target. */
function assertNativeAddonsForTarget(resourcesDir, platform, arch) {
  const bad = foreignNativeAddons(resourcesDir, platform, arch);
  if (bad.length > 0) {
    throw new Error(
      `[verify-packaged-deps] ${bad.length} packaged native addon${bad.length === 1 ? ' is' : 's are'} not for ${platform}-${arch}:\n  ` +
        `${bad.join('\n  ')}\nExclude them in package.json build.${platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : 'linux'}.files.`
    );
  }
  console.log(`[verify-packaged-deps] every packaged native addon is ${platform}-${arch}`);
}

module.exports = {
  requiredRuntimeEntries,
  readAsarHeader,
  asarHasFile,
  missingRuntimeEntries,
  assertPackagedRuntimeDeps,
  packagedNativeFiles,
  assertBetterSqlite3Packaged,
  binaryTarget,
  foreignNativeAddons,
  assertNativeAddonsForTarget,
};
