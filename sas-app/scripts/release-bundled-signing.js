/**
 * Static signing check of a packaged macOS app, run before notarization: every Mach-O file under
 * `Contents/Resources` (ffmpeg, the Rust sas-audio-tool, sas-core, sas-host-child, the stem splitter, native addons…)
 * must carry this release's Developer ID Application signature (leaf `Authority=Developer ID Application: … (PD2P7M9P57)`
 * from `codesign -dvvv`; another team's Developer ID, such as an upstream vendor's, fails),
 * and every Mach-O EXECUTABLE (MH_EXECUTE, any slice) must also carry the hardened runtime flag
 * (`flags=0x10000(runtime)`). Notarization needs both; a missing one would otherwise surface only as a notary
 * rejection, or as a Gatekeeper refusal of one helper on a user's machine.
 *
 * Files are found by their Mach-O magic, never by name or extension. Symlinks are not followed (their targets are
 * visited as real files). Every failing file is named, and all failures are reported together.
 *
 * Callers: release-native-signing.js verifyPackaged (electron-builder's afterSign hook, `--verify` in
 * build-dmg-alt.sh before the DMG is notarized, and release.js's candidate verification).
 *
 * Usage: node scripts/release-bundled-signing.js [<path to Signals & Sorcery.app>]
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/** The release signing team (release-native-signing.js signs as Developer ID Application: Stephen Hiehn (PD2P7M9P57)). */
const TEAM = 'PD2P7M9P57';
const MH_EXECUTE = 2;
const THIN = new Map([
  [0xfeedface, 'BE'], [0xfeedfacf, 'BE'], // big-endian thin headers
  [0xcefaedfe, 'LE'], [0xcffaedfe, 'LE'], // little-endian thin headers (arm64, x86_64)
]);
const FAT = new Set([0xcafebabe, 0xcafebabf]); // universal (fat_arch / fat_arch_64), always big-endian

/** `codesign`, `-dvvv` style: its report (codesign writes it to stderr); throws on a non-zero exit. */
function codesign(args, execute = spawnSync) {
  const r = execute('codesign', args, { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' });
  if (r.error || r.signal || r.status !== 0) throw new Error(String(r.stderr || r.error || `exit ${r.status}`).trim());
  return `${r.stdout || ''}${r.stderr || ''}`;
}

function readAt(fd, length, position) {
  const b = Buffer.alloc(length);
  return fs.readSync(fd, b, 0, length, position) === length ? b : null;
}

/** null for a file that is not Mach-O; otherwise whether it (or any slice of it) is an executable. */
function machO(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = readAt(fd, 16, 0);
    if (!head) return null;
    const magic = head.readUInt32BE(0);
    if (THIN.has(magic)) {
      const type = THIN.get(magic) === 'BE' ? head.readUInt32BE(12) : head.readUInt32LE(12);
      return { executable: type === MH_EXECUTE };
    }
    if (!FAT.has(magic)) return null;
    const count = head.readUInt32BE(4);
    // Java class files share 0xcafebabe: a "slice" that is not a Mach-O header (or lies past the end) rejects them.
    if (count === 0) return null;
    const wide = magic === 0xcafebabf;
    const entry = wide ? 32 : 20;
    let executable = false;
    for (let i = 0; i < count; i++) {
      const arch = readAt(fd, entry, 8 + i * entry);
      if (!arch) return null;
      const offset = wide ? Number(arch.readBigUInt64BE(8)) : arch.readUInt32BE(8);
      const slice = readAt(fd, 16, offset);
      if (!slice || !THIN.has(slice.readUInt32BE(0))) return null;
      const type = THIN.get(slice.readUInt32BE(0)) === 'BE' ? slice.readUInt32BE(12) : slice.readUInt32LE(12);
      if (type === MH_EXECUTE) executable = true;
    }
    return { executable };
  } finally {
    fs.closeSync(fd);
  }
}

/** Every Mach-O file under `dir` (recursive, symlinks skipped), sorted, with its executable bit. */
function machOFiles(dir) {
  const found = [];
  (function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(d, entry.name);
      // Dirent types are lstat types: a symlink is neither a directory nor a file here, so it is never followed.
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        const kind = machO(file);
        if (kind) found.push({ file, executable: kind.executable });
      }
    }
  })(dir);
  return found;
}

/** Why one file fails, or [] when it passes. `details` is its `codesign -dvvv` report. */
function signingProblems(details, executable) {
  const problems = [];
  if (/^Signature=adhoc$/m.test(details)) problems.push('ad-hoc signature, not Developer ID');
  // The first Authority line is the leaf certificate: the identity that signed this file.
  const leaf = /^Authority=(.*)$/m.exec(details);
  if (!leaf) {
    if (!problems.length) problems.push('no signing authority (not a Developer ID signature)');
  } else if (!/^Developer ID Application: \S/.test(leaf[1])) {
    problems.push(`signed by "${leaf[1]}", not a Developer ID Application identity`);
  } else if (!leaf[1].endsWith(` (${TEAM})`)) {
    // Mac A ruling (#122): our own re-signature only; an upstream vendor's Developer ID (e.g. ffmpeg's) is refused.
    problems.push(`signed by "${leaf[1]}", not this release's team ${TEAM}`);
  }
  if (executable) {
    const flags = /\bflags=0x[0-9a-f]+\(([^)]*)\)/.exec(details); // the CodeDirectory line
    if (!flags || !flags[1].split(',').map(s => s.trim()).includes('runtime')) problems.push('hardened runtime flag missing');
  }
  return problems;
}

/**
 * Throws, naming every failing file, unless each Mach-O under `<bundle>/Contents/Resources` is Developer ID signed
 * (and each executable has the hardened runtime). `run(args)` returns the `codesign` report and throws on failure.
 * Returns the files checked.
 */
function assertBundledSigning(bundle, run = codesign) {
  const resources = path.join(bundle, 'Contents/Resources');
  const files = machOFiles(resources);
  const failures = [];
  for (const { file, executable } of files) {
    let details;
    try {
      details = run(['-dvvv', file]);
    } catch (e) {
      failures.push(`${path.relative(resources, file)}: not signed (${String(e.message || e).split('\n')[0]})`);
      continue;
    }
    const problems = signingProblems(details, executable);
    if (problems.length) failures.push(`${path.relative(resources, file)}: ${problems.join('; ')}`);
  }
  if (failures.length) {
    throw new Error(`Bundled Mach-O signing check failed for ${failures.length} of ${files.length} file(s) under Contents/Resources ` +
      `(each needs a Developer ID Application signature of team ${TEAM}; executables also the hardened runtime):\n  ${failures.join('\n  ')}`);
  }
  return files;
}

module.exports = { TEAM, assertBundledSigning, machO, machOFiles, signingProblems, codesign };

if (require.main === module) {
  const bundle = path.resolve(process.argv[2] || path.join(__dirname, '..', 'dist/mac-arm64/Signals & Sorcery.app'));
  try {
    const files = assertBundledSigning(bundle);
    console.log(`Bundled Mach-O signing check passed: ${files.length} file(s) under ${path.join(bundle, 'Contents/Resources')}`);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
