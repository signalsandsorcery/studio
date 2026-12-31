/**
 * Build-only Linux x64 Debian package: verify the staged payload, build the .deb (never published), then
 * open the package and verify the payload again inside it.
 *
 *   npm run build && node scripts/release-linux-deb.js [--out <new dir>]
 *
 * Offline: it packages node_modules/electron/dist (installed by scripts/ensure-electron.js) and needs fpm in the
 * electron-builder cache.
 *
 * The in-package check extracts the archive with dpkg-deb and runs the same stage verification over the
 * installed resources directory, so the package holds exactly the reviewed payload bytes and modes. It
 * also checks the control fields that installation depends on. Prints the artifact path and its SHA-256.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { regular, sha256 } = require('./stage-files');
const { assertLinuxStage, expectedFiles, loadPayload } = require('./stage-linux-payload');

const APP_ROOT = path.resolve(__dirname, '..');
/**
 * The Linux install folder, `/opt/<this>`: no spaces (Steve, 2026-12-04, E12). `/opt/Signals & Sorcery` broke
 * Chromium's SUID-sandbox fallback (`failed to execvp: /opt/Signals`), so the app did not start where unprivileged user
 * namespaces are unavailable (sas-app-mgmt#545 finding B). electron-builder names the folder after the product, so the
 * .deb build is given this as its product name, and the menu entry keeps the product's own name.
 */
const LINUX_INSTALL_NAME = 'signals-and-sorcery';
/** The headless server's files in the package (E12): its launcher in the folder, and the systemd user unit (disabled). */
/** The memory-lock limit the package's maintainer scripts write and remove (E12, Steve D-861). */
const LIMITS_FILE = '/etc/security/limits.d/95-signals-and-sorcery.conf';
/** The desktop sessions' limit: a drop-in for every user's systemd user manager (limits.d does not reach it). */
const DROPIN_FILE = '/etc/systemd/system/user@.service.d/90-signals-and-sorcery.conf';

/** The package's postinst and postrm carry the limits block: written on install, removed on remove/purge. */
function assertMaintainerScripts(postinst, postrm) {
  if (!postinst.includes(`SAS_LIMITS=${LIMITS_FILE}`) || !postinst.includes("'@audio - memlock unlimited'")) {
    throw new Error('The package postinst does not set the audio group memory-lock limit');
  }
  if (!/if \[ "\$1" = remove \] \|\| \[ "\$1" = purge \]; then\n\s+rm -f \/etc\/security\/limits\.d\/95-signals-and-sorcery\.conf/.test(postrm)) {
    throw new Error('The package postrm does not remove the memory-lock limit on remove/purge');
  }
  if (!postinst.includes(`SAS_DROPIN=$SAS_DROPIN_DIR/${path.basename(DROPIN_FILE)}`) || !postinst.includes("'LimitMEMLOCK=4G'")) {
    throw new Error('The package postinst does not raise the desktop sessions\' memory-lock limit (the user manager drop-in)');
  }
  if (!postrm.includes(`rm -f ${DROPIN_FILE}`)) throw new Error('The package postrm does not remove the user manager drop-in');
}

const SERVER_FILES = {
  [`opt/${LINUX_INSTALL_NAME}/sas-server`]: '-rwxr-xr-x',
  'usr/lib/systemd/user/signals-and-sorcery.service': '-rw-r--r--',
  // The sas command, on everybody's PATH.
  'usr/bin/sas': '-rwxr-xr-x',
};
const REQUIRED_DEPENDS = [
  'libasound2t64 | libasound2',
  'libc6 (>= 2.34)',
  'libgcc-s1 (>= 4.0)',
  'libstdc++6 (>= 11)',
];

/** Shared libraries every supported system carries with libc6, libgcc-s1 and libstdc++6 (declared above). */
const BASE_LIBS = new Set([
  'ld-linux-x86-64.so.2',
  'libc.so.6',
  'libdl.so.2',
  'libgcc_s.so.1',
  'libm.so.6',
  // glibc's vector maths (libc6's, x86_64): the pinned static ffmpeg links it (D-868).
  'libmvec.so.1',
  'libpthread.so.0',
  'librt.so.1',
  'libstdc++.so.6',
]);

/**
 * The package each other shared library a payload ELF needs comes from: the .deb must declare it. A NEEDED library in
 * neither BASE_LIBS nor this map fails the build, so a new link is reviewed before it ships. libasound2t64 is the
 * 24.04 name (the 64-bit time_t transition), libasound2 the 22.04 one.
 */
const LIB_DEPENDS = {
  'libasound.so.2': 'libasound2t64 | libasound2',
};

function controlFields(text) {
  const fields = {};
  let last = null;
  for (const line of text.split('\n')) {
    if (/^\s/.test(line) && last) fields[last] += '\n' + line.trim();
    else if (line.includes(':')) {
      last = line.slice(0, line.indexOf(':'));
      fields[last] = line.slice(line.indexOf(':') + 1).trim();
    }
  }
  return fields;
}

/** `dpkg-deb -c` lines -> { path: { mode, owner } } (paths without the leading `./`; they may contain spaces). */
function debListing(text) {
  const entries = {};
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+(\S+)\s+\d+\s+\S+\s+\S+\s+\.\/(.*)$/.exec(line);
    if (m) entries[m[3].replace(/ -> .*$/, '')] = { mode: m[1], owner: m[2] };
  }
  return entries;
}

const MODE_STRING = { 0o755: '-rwxr-xr-x', 0o644: '-rw-r--r--' };
/** objdump's output can be large (a static ffmpeg's `-T` is ~4.6 MB): past Node's 1 MiB default, bounded. */
const OBJDUMP = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
/** root as the archive records it: by name, or by number when the archive stores no names. */
const ROOT_OWNERS = new Set(['root/root', '0/0']);

/** The highest `GLIBC_x.y[.z]` version any of the `objdump -T` outputs requires, as "x.y[.z]". */
function glibcFloor(objdumpOutputs) {
  const versions = objdumpOutputs.flatMap(text => [...text.matchAll(/\bGLIBC_(\d+(?:\.\d+)+)\b/g)].map(m => m[1]));
  if (!versions.length) throw new Error('No GLIBC symbol versions found in the payload ELFs');
  const key = v => v.split('.').map(Number);
  return versions.sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  }).at(-1);
}

/** Every `NEEDED` shared library in the `objdump -p` outputs. */
function neededLibs(objdumpOutputs) {
  return new Set(objdumpOutputs.flatMap(text => [...text.matchAll(/^\s*NEEDED\s+(\S+)\s*$/gm)].map(m => m[1])));
}

/** The dependencies package.json declares for the .deb (`--depends=...`). */
function declaredDepends(pkg) {
  return (pkg.build?.deb?.fpm || []).map(a => /^--depends=(.+)$/.exec(a)).filter(Boolean).map(m => m[1]);
}

/** The first problem with `objdump -p` outputs against the `declared` dependencies, or null: every NEEDED library is
 * a base library or one whose package is declared. */
function neededDependsProblem(objdumpOutputs, declared) {
  for (const lib of [...neededLibs(objdumpOutputs)].sort()) {
    if (BASE_LIBS.has(lib)) continue;
    const dep = LIB_DEPENDS[lib];
    if (!dep) return `A payload ELF needs ${lib}, which maps to no Debian dependency (add it to LIB_DEPENDS)`;
    if (!declared.includes(dep)) return `A payload ELF needs ${lib}; package.json build.deb.fpm does not declare --depends=${dep}`;
  }
  return null;
}

/** Every library the payload ELFs need is a base library or one whose package the .deb declares. */
function assertNeededDepends({ appRoot = APP_ROOT, payload = loadPayload(), exec = execFileSync } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  const outputs = payloadElfs(payload).map(rel => exec('objdump', ['-p', path.join(appRoot, 'resources', ...rel.split('/'))], OBJDUMP));
  const problem = neededDependsProblem(outputs, declaredDepends(pkg));
  if (problem) throw new Error(problem);
  return [...neededLibs(outputs)].sort();
}

/** The libc6 floor package.json declares for the .deb (`--depends=libc6 (>= X)`). */
function declaredLibcFloor(pkg) {
  const dep = (pkg.build?.deb?.fpm || []).map(a => /^--depends=libc6 \(>= ([\d.]+)\)$/.exec(a)).find(Boolean);
  if (!dep) throw new Error('package.json build.deb.fpm declares no libc6 floor');
  return dep[1];
}

/** The payload's executables (the core, the host child, and every 755 native), relative to resources/. */
function payloadElfs(payload) {
  return [...expectedFiles(payload)].filter(([, f]) => f.mode === 0o755).map(([rel]) => rel);
}

/** The declared libc6 floor must be exactly what the payload ELFs require. */
function assertLibcFloor({ appRoot = APP_ROOT, payload = loadPayload(), exec = execFileSync } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  const outputs = payloadElfs(payload).map(rel => exec('objdump', ['-T', path.join(appRoot, 'resources', ...rel.split('/'))], OBJDUMP));
  const derived = glibcFloor(outputs);
  const declared = declaredLibcFloor(pkg);
  if (declared !== derived) throw new Error(`package.json declares libc6 (>= ${declared}); the payload ELFs require GLIBC_${derived}`);
  return derived;
}

/** Verify an extracted package tree (`root`), its archive listing and its control text against the payload. */
/** The package's menu entry: its file under usr/share/applications, its Name and the folder its Exec runs from. */
function desktopEntry(root) {
  const dir = path.join(root, 'usr', 'share', 'applications');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.endsWith('.desktop')) : [];
  if (files.length !== 1) throw new Error(`Expected one menu entry in usr/share/applications, found ${files.length}`);
  const text = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  const field = key => (new RegExp(`^${key}=(.*)$`, 'm').exec(text) || [])[1];
  return { file: files[0], name: field('Name'), exec: field('Exec') };
}

function assertDebContents({ root, control, listing, productName, displayName, payload = loadPayload() }) {
  if (/\s/.test(productName)) throw new Error(`The install folder /opt/${productName} has a space (Chromium's sandbox fallback cannot start it)`);
  const fields = controlFields(control);
  if (fields.Architecture !== 'amd64') throw new Error(`Debian package architecture is ${fields.Architecture}, want amd64`);
  const depends = (fields.Depends || '').split(',').map(d => d.trim());
  for (const want of REQUIRED_DEPENDS) {
    if (!depends.includes(want)) throw new Error(`Debian package does not depend on ${want}`);
  }
  // Modes and owners from the archive itself: an extraction applies the umask and the extracting user.
  const entries = debListing(listing);
  for (const [rel, { mode }] of expectedFiles(payload)) {
    const name = `opt/${productName}/resources/${rel}`;
    const e = entries[name];
    if (!e) throw new Error(`The package does not contain ${name}`);
    if (e.mode !== MODE_STRING[mode] || !ROOT_OWNERS.has(e.owner)) {
      throw new Error(`${name} is ${e.mode} ${e.owner} in the package, want ${MODE_STRING[mode]} root/root`);
    }
  }
  // The app runs as an ordinary user: a source tree made under a private umask would ship files only root can read.
  const shut = Object.entries(entries).filter(([name, { mode }]) => name.startsWith('opt/')
    && !(mode[0] === 'd' ? /^d......r.x/ : /^(l|.......r)/).test(mode));
  if (shut.length) throw new Error(`An ordinary user cannot read ${shut.length} of the packaged files, such as ${shut[0][0]} (${shut[0][1].mode})`);
  if (displayName !== undefined) {
    const entry = desktopEntry(root);
    if (entry.name !== displayName) throw new Error(`The menu entry ${entry.file} is named ${entry.name}, want ${displayName}`);
    if (!(entry.exec || '').startsWith(`/opt/${productName}/`) && !(entry.exec || '').startsWith(`"/opt/${productName}/`)) {
      throw new Error(`The menu entry ${entry.file} runs ${entry.exec}, not from /opt/${productName}`);
    }
  }
  if (productName === LINUX_INSTALL_NAME) {
    for (const [name, mode] of Object.entries(SERVER_FILES)) {
      const e = entries[name];
      if (!e) throw new Error(`The package does not contain ${name}`);
      if (e.mode !== mode || !ROOT_OWNERS.has(e.owner)) throw new Error(`${name} is ${e.mode} ${e.owner} in the package, want ${mode} root/root`);
    }
  }
  const resources = path.join(root, 'opt', productName, 'resources');
  return assertLinuxStage({ resources, payload, modes: false });
}

function buildLinuxDeb({ appRoot = APP_ROOT, out = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-linux-deb-')), exec = execFileSync } = {}) {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('The Linux .deb builds on Linux x64 only');
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`Output directory is not empty: ${out}`);
  const payload = loadPayload();
  assertLinuxStage({ appRoot, payload });
  assertLibcFloor({ appRoot, payload, exec });
  assertNeededDepends({ appRoot, payload, exec });
  const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  // Package the Electron that scripts/ensure-electron.js installed (no download at build time).
  const electronDist = path.join(appRoot, 'node_modules', 'electron', 'dist');
  const electronVersion = JSON.parse(fs.readFileSync(path.join(appRoot, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
  if (fs.readFileSync(path.join(electronDist, 'version'), 'utf8').trim() !== electronVersion) {
    throw new Error(`node_modules/electron/dist is not Electron ${electronVersion}: run node scripts/ensure-electron.js`);
  }
  // The server's files go in with their checkout's modes, which follow the builder's umask (git keeps only 644/755):
  // set them, so the package is the same whoever builds it (the in-package check below refuses anything else).
  fs.chmodSync(path.join(appRoot, 'build', 'linux', 'sas-server'), 0o755);
  fs.chmodSync(path.join(appRoot, 'build', 'linux', 'signals-and-sorcery.service'), 0o644);
  fs.chmodSync(path.join(appRoot, 'build', 'linux', 'sas'), 0o755);
  exec(path.join(appRoot, 'node_modules', '.bin', 'electron-builder'),
    ['--linux', 'deb', '--x64', '--publish', 'never', `-c.directories.output=${out}`, `-c.electronDist=${electronDist}`,
      `-c.productName=${LINUX_INSTALL_NAME}`, `-c.linux.desktop.entry.Name=${pkg.build.productName}`],
    { cwd: appRoot, stdio: 'inherit' });
  const debs = fs.readdirSync(out).filter(name => name.endsWith('.deb'));
  if (debs.length !== 1) throw new Error(`Expected one .deb in ${out}, found ${debs.length}`);
  const artifact = path.join(out, debs[0]);
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-linux-deb-check-'));
  try {
    exec('dpkg-deb', ['-x', artifact, extracted]);
    const control = exec('dpkg-deb', ['-f', artifact], { encoding: 'utf8' });
    const scripts = path.join(extracted, 'DEBIAN');
    exec('dpkg-deb', ['-e', artifact, scripts]);
    assertMaintainerScripts(fs.readFileSync(path.join(scripts, 'postinst'), 'utf8'), fs.readFileSync(path.join(scripts, 'postrm'), 'utf8'));
    fs.rmSync(scripts, { recursive: true, force: true });
    const listing = exec('dpkg-deb', ['-c', artifact], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const files = assertDebContents({
      root: extracted, control, listing, productName: LINUX_INSTALL_NAME, displayName: pkg.build.productName, payload,
    });
    return { artifact, sha256: sha256(regular(artifact)), files: files.length };
  } finally {
    fs.rmSync(extracted, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const out = args[0] === '--out' && args.length === 2 ? path.resolve(args[1]) : args.length === 0 ? undefined : null;
  if (out === null) {
    console.error('usage: release-linux-deb.js [--out <new dir>]');
    process.exit(2);
  }
  const result = buildLinuxDeb(out ? { out } : {});
  console.log(`Linux .deb verified (${result.files} payload files): ${result.artifact}\nsha256 ${result.sha256}`);
}

module.exports = {
  buildLinuxDeb,
  assertDebContents,
  controlFields,
  debListing,
  glibcFloor,
  declaredLibcFloor,
  payloadElfs,
  assertLibcFloor,
  neededLibs,
  declaredDepends,
  assertNeededDepends,
  neededDependsProblem,
  REQUIRED_DEPENDS,
  LIB_DEPENDS,
  LINUX_INSTALL_NAME,
  SERVER_FILES,
  LIMITS_FILE,
  DROPIN_FILE,
  assertMaintainerScripts,
  desktopEntry,
};
