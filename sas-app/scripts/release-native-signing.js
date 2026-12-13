/** electron-builder hooks: inspect/sign nested Rust files before the app seal; verify afterwards. */
const fs = require('fs');
// eslint-disable-next-line @typescript-eslint/no-var-requires -- CommonJS hook, like the requires around it
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const c = require('./rust-release-contract');
const helper = require('./process-metadata-artifact');
const bundled = require('./release-bundled-signing');
const APP = path.resolve(__dirname, '..');
const TEAM = 'PD2P7M9P57';
const IDENTITY = `Developer ID Application: Stephen Hiehn (${TEAM})`;
const CHILD_ENTITLEMENTS = {
  'com.apple.security.cs.allow-unsigned-executable-memory': true,
  'com.apple.security.cs.disable-library-validation': true,
};
function command(cmd, args, input, execute = spawnSync) {
  const timeout = cmd === 'codesign' && args.includes('--force') ? 60000 : 10000;
  const result = execute(cmd, args, { encoding: 'utf8', input, timeout, maxBuffer: 1024 * 1024, killSignal: 'SIGKILL' });
  if (result.error || result.signal || result.status !== 0) throw new Error(`Inspection/signing failed: ${cmd} ${args.join(' ')}: ${result.stderr || result.error}`);
  if (cmd === 'codesign' && args.includes('--entitlements')) return result.stdout || '';
  return result.stdout || result.stderr || '';
}
/**
 * The dylibs `otool -L` lists for a Mach-O. otool (cctools and llvm-otool alike) reads a path that ends in "(...)" as
 * archive(member), so it cannot open Electron's helpers ("Signals & Sorcery Helper (GPU)"): such a file is inspected
 * through a plain-named symlink in a private temp dir, which otool follows. The header line names the file and is skipped.
 */
function otoolDependencies(file, run = command) {
  let target = file;
  let dir = null;
  if (/\([^/]*\)$/.test(file)) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-otool-'));
    target = path.join(dir, 'binary');
    fs.symlinkSync(path.resolve(file), target);
  }
  try {
    return run('otool', ['-L', target]).split('\n').slice(1).map(l => l.trim().split(' (')[0]).filter(Boolean);
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
}
function nativeNames(dir) { return [...c.nativeFiles(dir), ...(fs.existsSync(path.join(dir, 'sas-convert')) ? ['sas-convert'] : [])]; }
function inspectNative(file, run = command) {
  c.assertArm64(file);
  run('codesign', ['--verify', '--strict', '--verbose=2', file]);
  const details = run('codesign', ['-d', '--verbose=4', file]);
  if (!details.includes(`TeamIdentifier=${TEAM}`) || !/flags=0x[0-9a-f]+\([^)]*runtime/.test(details) || details.includes('Signature=adhoc')) throw new Error(`Invalid signing identity/runtime: ${file}`);
  const plist = run('codesign', ['-d', '--entitlements', ':-', file]);
  // plutil must successfully parse the entire entitlement dictionary. Names alone are insufficient.
  const ents = plist.trim() ? JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', '--', '-'], plist)) : {};
  const expected = path.basename(file) === 'sas-host-child' ? CHILD_ENTITLEMENTS : {};
  if (Object.keys(ents).length !== Object.keys(expected).length || Object.entries(expected).some(([k,v]) => ents[k] !== v)) throw new Error(`Unexpected entitlement keys/values: ${file}`);
  const deps = otoolDependencies(file, run);
  if (!deps.length) throw new Error(`No dependency inspection result: ${file}`);
  for (const dep of deps) {
    if (/juce|tracktion/i.test(dep) || !(/^(\/usr\/lib\/|\/System\/Library\/)/.test(dep) || (path.basename(file) !== helper.NAME && c.EDITOR_DYLIBS.some(n => dep === `@loader_path/${n}`)) || (c.EDITOR_DYLIBS.includes(path.basename(file)) && dep === `@rpath/${path.basename(file)}`))) throw new Error(`Unapproved native dependency ${dep}`);
  }
  const symbols = run('nm', ['-uj', file]);
  if (/juce|tracktion/i.test(symbols)) throw new Error(`Retired symbols in ${file}`);
  // This does NOT establish static/derived-code provenance: that remains a reviewed readiness prerequisite.
}
function signNativeResources(appRoot, resources, run = command) {
  c.assertReleaseResources(appRoot, resources);
  const dir = path.join(resources, 'sas-core/arm64');
  const hashes = {};
  for (const name of nativeNames(dir).sort((a,b) => Number(!a.endsWith('.dylib')) - Number(!b.endsWith('.dylib')))) {
    const file = path.join(dir, name);
    const args = ['--force', '--sign', IDENTITY, '--options', 'runtime', '--timestamp'];
    if (name === 'sas-host-child') args.push('--entitlements', path.join(appRoot, 'build/entitlements.host-child.plist'));
    run('codesign', [...args, file]);
    inspectNative(file, run);
    hashes[name] = c.sha256(c.regular(file));
  }
  const helperDir = path.join(resources, 'release-smoke/arm64');
  const helperFile = path.join(helperDir, helper.NAME);
  const stage = c.readJson(path.join(helperDir, 'staged-from.json'));
  run('codesign', ['--force', '--sign', IDENTITY, '--options', 'runtime', '--timestamp', helperFile]);
  inspectNative(helperFile, run);
  fs.writeFileSync(path.join(helperDir, 'packaged-helper.json'), JSON.stringify({ schema: 1, protocol: 1, stageReceiptSha256: c.sha256(c.regular(path.join(helperDir, 'staged-from.json'))), unsignedSha256: stage.unsignedSha256, sha256: c.sha256(helper.binary(helperFile)) }, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'packaged-native.json'), JSON.stringify({ stageSha256: c.sha256(c.regular(path.join(dir, 'staged-from.json'))), hashes }, null, 2) + '\n');
}
function verifyPackaged(appRoot, bundle, run = command) {
  const resources = path.join(bundle, 'Contents/Resources');
  // Static check first (before notarization in every caller): each bundled Mach-O is Developer ID signed and each
  // executable carries the hardened runtime; every failing file is named.
  bundled.assertBundledSigning(bundle, args => run('codesign', args));
  c.assertReleaseResources(appRoot, resources, true);
  for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    const packaged = path.join(resources, 'notices', name);
    c.assertStagePath(resources, packaged);
    const source = path.resolve(appRoot, '..', name);
    if (!c.regular(packaged).equals(c.regular(source))) throw new Error(`Packaged notice differs from release source: ${name}`);
  }
  const dir = path.join(resources, 'sas-core/arm64');
  for (const name of nativeNames(dir)) inspectNative(path.join(dir, name), run);
  helper.validate(appRoot, resources, true);
  inspectNative(path.join(resources, helper.RELATIVE), run);
  // Verify every other native executable/dylib too, including Electron frameworks and shipped DSP tools.
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue; // framework aliases; their real files are visited
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        const fd = fs.openSync(file, 'r');
        const b = Buffer.alloc(4);
        try { fs.readSync(fd, b, 0, 4, 0); } finally { fs.closeSync(fd); }
        if ([0xfeedfacf, 0xcafebabe, 0xbebafeca].includes(b.readUInt32LE(0))) {
          const arch = run('lipo', ['-archs', file]).trim();
          if (arch !== 'arm64') throw new Error(`Unexpected packaged architecture ${arch}: ${file}`);
          run('codesign', ['--verify', '--strict', '--verbose=2', file]);
          const deps = otoolDependencies(file, run);
          if (deps.length === 0 || deps.some(dep => /juce|tracktion|\/Users\/|\/private\/tmp\//i.test(dep))) throw new Error(`Unshippable packaged dependency: ${file}`);
        }
      }
    }
  }
  walk(bundle);
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', bundle]);
}
module.exports = { command, otoolDependencies, inspectNative, signNativeResources, verifyPackaged, CHILD_ENTITLEMENTS };
if (require.main === module) {
  try { verifyPackaged(APP, path.join(APP, 'dist/mac-arm64/Signals & Sorcery.app')); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
