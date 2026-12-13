/**
 * Build-only Linux x64 AppImage, beside the Debian package (E12, Steve 2026-12-04: ".deb + AppImage"): verify the
 * staged payload, build the AppImage (never published), then open it and verify the payload again inside it.
 *
 *   npm run build && node scripts/release-linux-appimage.js [--out <new dir>]
 *
 * Offline, like the .deb: it packages node_modules/electron/dist and needs the AppImage toolset in the
 * electron-builder cache.
 *
 * The toolset is the static runtime (APPIMAGE_TOOLSET): it needs no libfuse2, which stock Ubuntu 22.04+ does not
 * install, and its menu entry carries no `--no-sandbox` (the legacy FUSE2 toolset puts one there unconditionally).
 *
 * The sandbox (Steve, 2026-12-04: "Refuse, point to .deb"): electron-builder's AppRun adds `--no-sandbox` where
 * unprivileged user namespaces are restricted (Ubuntu 24.04+ by default). The app refuses to start like that
 * (src/main/appimage-sandbox-guard.ts, first in main-entry) and points to the .deb. The in-image check requires that
 * guard in the packaged main, a menu entry without `--no-sandbox`, and no AppRun line that switches the sandbox off
 * beyond electron-builder's own user-namespace probe. Prints the artifact path and its SHA-256.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { regular, sha256 } = require('./rust-release-contract');
const { assertLinuxStage, loadPayload } = require('./stage-linux-payload');
const { assertLibcFloor, assertNeededDepends, LINUX_INSTALL_NAME } = require('./release-linux-deb');
const asar = require('@electron/asar');

const APP_ROOT = path.resolve(__dirname, '..');
/** electron-builder's static-runtime AppImage toolset (no libfuse2, no forced --no-sandbox). */
const APPIMAGE_TOOLSET = '1.0.3';
/** The AppRun lines that may name --no-sandbox: electron-builder's probe (sandbox off only where namespaces are refused). */
const APPRUN_PROBE_LINES = new Set([
  'if [ "$arg" = --no-sandbox ] ; then',
  'NO_SANDBOX=(--no-sandbox)',
]);
/** The guard's call in the packaged main entry (compiled from src/main/main-entry.ts). */
const GUARD_CALL = 'appImageSandboxRefusal)(process.platform';

/** The image's menu entry (at the AppDir root) and AppRun: the sandbox stays on and the name is the product's. */
function assertAppImageContents({ root, displayName, payload = loadPayload() }) {
  const entries = fs.readdirSync(root).filter(n => n.endsWith('.desktop'));
  if (entries.length !== 1) throw new Error(`Expected one menu entry at the AppImage root, found ${entries.length}`);
  const desktop = fs.readFileSync(path.join(root, entries[0]), 'utf8');
  const name = (/^Name=(.*)$/m.exec(desktop) || [])[1];
  if (name !== displayName) throw new Error(`The AppImage menu entry is named ${name}, want ${displayName}`);
  if (/--no-sandbox\b/.test(desktop)) throw new Error("The AppImage menu entry turns Chromium's sandbox off (--no-sandbox)");
  const appRun = path.join(root, 'AppRun');
  if (!fs.existsSync(appRun)) throw new Error('The AppImage has no AppRun');
  for (const line of fs.readFileSync(appRun, 'utf8').split('\n')) {
    const code = line.trim();
    if (/--no-sandbox\b/.test(code) && !code.startsWith('#') && !APPRUN_PROBE_LINES.has(code)) {
      throw new Error(`The AppImage AppRun turns Chromium's sandbox off (--no-sandbox): ${code}`);
    }
  }
  const main = asar.extractFile(path.join(root, 'resources', 'app.asar'), 'dist/main/main-entry.js').toString('utf8');
  if (!main.includes(GUARD_CALL)) throw new Error('The packaged main does not run the AppImage sandbox guard');
  return assertLinuxStage({ resources: path.join(root, 'resources'), payload });
}

function buildLinuxAppImage({ appRoot = APP_ROOT, out = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-linux-appimage-')), exec = execFileSync } = {}) {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('The Linux AppImage builds on Linux x64 only');
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error(`Output directory is not empty: ${out}`);
  const payload = loadPayload();
  assertLinuxStage({ appRoot, payload });
  assertLibcFloor({ appRoot, payload, exec });
  assertNeededDepends({ appRoot, payload, exec });
  const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8'));
  const electronDist = path.join(appRoot, 'node_modules', 'electron', 'dist');
  const electronVersion = JSON.parse(fs.readFileSync(path.join(appRoot, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
  if (fs.readFileSync(path.join(electronDist, 'version'), 'utf8').trim() !== electronVersion) {
    throw new Error(`node_modules/electron/dist is not Electron ${electronVersion}: run node scripts/ensure-electron.js`);
  }
  exec(path.join(appRoot, 'node_modules', '.bin', 'electron-builder'),
    ['--linux', 'AppImage', '--x64', '--publish', 'never', `-c.directories.output=${out}`, `-c.electronDist=${electronDist}`,
      `-c.toolsets.appimage=${APPIMAGE_TOOLSET}`, `-c.productName=${LINUX_INSTALL_NAME}`,
      // The published name (release-publication.js canonicalArtifactBasename), so the built file is the one published.
      `-c.appImage.artifactName=signals-and-sorcery-${pkg.version}-x86_64.AppImage`,
      `-c.linux.desktop.entry.Name=${pkg.build.productName}`],
    { cwd: appRoot, stdio: 'inherit' });
  const images = fs.readdirSync(out).filter(name => name.endsWith('.AppImage'));
  if (images.length !== 1) throw new Error(`Expected one .AppImage in ${out}, found ${images.length}`);
  const artifact = path.join(out, images[0]);
  if ((fs.statSync(artifact).mode & 0o111) === 0) throw new Error(`${artifact} is not executable`);
  // The static runtime extracts itself (squashfs-root in the working directory), keeping modes; nothing is run.
  const extracted = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-linux-appimage-check-'));
  try {
    exec(artifact, ['--appimage-extract'], { cwd: extracted, stdio: 'ignore' });
    const files = assertAppImageContents({ root: path.join(extracted, 'squashfs-root'), displayName: pkg.build.productName, payload });
    return { artifact, sha256: sha256(regular(artifact)), files: files.length };
  } finally {
    fs.rmSync(extracted, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const out = args[0] === '--out' && args.length === 2 ? path.resolve(args[1]) : args.length === 0 ? undefined : null;
  if (out === null) {
    console.error('usage: release-linux-appimage.js [--out <new dir>]');
    process.exit(2);
  }
  const result = buildLinuxAppImage(out ? { out } : {});
  console.log(`Linux AppImage verified (${result.files} payload files): ${result.artifact}\nsha256 ${result.sha256}`);
}

module.exports = { buildLinuxAppImage, assertAppImageContents, APPIMAGE_TOOLSET };
