/**
 * The live harness's engine core (launch.mjs): where a dev launch finds it, and the scratch app root that runs another
 * `sas-core` build without ever writing it into the tree's resources/.
 *
 * A dev launch runs `<app root>/resources/sas-core/<arch>/sas-core` (audio-engine-manager's dev path, the layout
 * build-native-core.js stages), where the app root is dist/main's grandparent. So the harness launches from a scratch
 * app root: dist is an APFS clone, every other root entry and every other resources/* entry is a symlink to the tree's,
 * the files beside the tree's staged core (the plugin-host child and its editor dylib) are symlinks too, and the core is
 * an APFS CLONE of the build named: a rebuild of that build mid-run cannot change what runs.
 */
const fs = require('fs');
const path = require('path');

/** The arch folder under resources/sas-core/ (build-native-core.js: arm64, else x86_64). */
function coreArchDir(arch = process.arch) {
  return arch === 'arm64' ? 'arm64' : 'x86_64';
}

/** The core a dev launch of `appDir` runs. */
function stagedCorePath(appDir, arch = process.arch) {
  return path.join(appDir, 'resources', 'sas-core', coreArchDir(arch), 'sas-core');
}

/** Why `binary` may not be the harness's core ('' = it may). Only a `sas-core*` file is: the app launches nothing else. */
function coreBinaryViolation(binary) {
  if (!/^sas-core/.test(path.basename(binary))) return `${binary}: not a sas-core build (the file name must start with sas-core)`;
  let st;
  try {
    st = fs.statSync(binary);
  } catch {
    return `${binary}: no such file`;
  }
  if (!st.isFile()) return `${binary}: not a regular file`;
  return '';
}

/**
 * Build the scratch app root under `root` (wiped first) and return `{ root, staged }`, `staged` being the cloned core.
 * opts: app (the tree), binary (the core to run), arch, distSource (the dist to clone), sqliteOverride (a better-sqlite3
 * package for Electron, or null), clone(src, dst) (`cp -cR`).
 */
function stageCoreAppRoot(root, opts) {
  const { app, binary, arch, distSource, sqliteOverride, clone } = opts;
  const why = coreBinaryViolation(binary);
  if (why) throw new Error(`LIVE_ENGINE_BINARY: ${why}`);
  fs.rmSync(root, { recursive: true, force: true });
  const coreDir = path.join(root, 'resources', 'sas-core', coreArchDir(arch));
  fs.mkdirSync(coreDir, { recursive: true });
  // dist is a COPY-ON-WRITE CLONE: Electron resolves symlinks in the app path, so a symlinked dist would lead straight
  // back to the real tree (and its staged core).
  clone(distSource, path.join(root, 'dist'));
  for (const entry of fs.readdirSync(app)) {
    if (entry === 'dist' || entry === 'resources') continue;
    if (entry === 'node_modules' && sqliteOverride) {
      const nm = path.join(root, 'node_modules');
      fs.mkdirSync(nm);
      for (const m of fs.readdirSync(path.join(app, 'node_modules'))) {
        fs.symlinkSync(m === 'better-sqlite3' ? sqliteOverride : path.join(app, 'node_modules', m), path.join(nm, m));
      }
      continue;
    }
    fs.symlinkSync(path.join(app, entry), path.join(root, entry));
  }
  for (const entry of fs.readdirSync(path.join(app, 'resources'))) {
    if (entry !== 'sas-core') fs.symlinkSync(path.join(app, 'resources', entry), path.join(root, 'resources', entry));
  }
  // The tree's plugin-host child and its dylib stay beside the core (the core runs without plugin hosting when the tree
  // has none). The tree's own core and its build id never come along.
  const treeCoreDir = path.dirname(stagedCorePath(app, arch));
  if (fs.existsSync(treeCoreDir)) {
    for (const entry of fs.readdirSync(treeCoreDir)) {
      if (entry !== 'sas-core' && entry !== 'sas-core.build-id') fs.symlinkSync(path.join(treeCoreDir, entry), path.join(coreDir, entry));
    }
  }
  const staged = path.join(coreDir, 'sas-core');
  clone(binary, staged);
  fs.chmodSync(staged, 0o755);
  return { root, staged };
}

module.exports = { coreArchDir, stagedCorePath, coreBinaryViolation, stageCoreAppRoot };
