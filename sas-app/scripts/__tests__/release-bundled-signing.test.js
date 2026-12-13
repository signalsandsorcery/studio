// The static signing check over a packaged app's Contents/Resources (release-bundled-signing.js), with a fake
// `codesign` runner and fake Mach-O files: no real codesign, no real bundle.
const nodeTest = require('node:test');
// Developer ID signing is a step of the macOS release only, and these fixtures name files by '/'-separated paths: on
// Windows the suite skips.
const test = process.platform === 'win32' ? name => nodeTest(name, { skip: 'a macOS release step (codesign, Mach-O)' }, () => {}) : nodeTest;
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { assertBundledSigning, machO, signingProblems } = require('../release-bundled-signing');

const MH_EXECUTE = 2;
const MH_DYLIB = 6;
const DEV_ID = 'Authority=Developer ID Application: Stephen Hiehn (PD2P7M9P57)\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA';
const signed = (flags = '0x10000(runtime)', authority = DEV_ID) =>
  `Executable=x\nIdentifier=x\nCodeDirectory v=20500 size=1 flags=${flags} hashes=1+2 location=embedded\n${authority}\nTeamIdentifier=PD2P7M9P57\n`;

/** A thin little-endian arm64 Mach-O header (cffaedfe) of the given file type, plus some body bytes. */
function thin(type) {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(0xcffaedfe, 0);
  b.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
  b.writeUInt32LE(0, 8);
  b.writeUInt32LE(type, 12);
  return b;
}
/** A universal (fat) file with one slice of the given type at offset 64. */
function fat(type) {
  const head = Buffer.alloc(64);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(1, 4);
  head.writeUInt32BE(0x0100000c, 8);
  head.writeUInt32BE(0, 12);
  head.writeUInt32BE(64, 16); // offset
  head.writeUInt32BE(64, 20); // size
  head.writeUInt32BE(14, 24); // align
  return Buffer.concat([head, thin(type)]);
}

function bundleWith(files) {
  const bundle = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sas-bundled-signing-')), 'Signals & Sorcery.app');
  const resources = path.join(bundle, 'Contents/Resources');
  for (const [rel, bytes] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(resources, rel)), { recursive: true });
    fs.writeFileSync(path.join(resources, rel), bytes);
  }
  return { bundle, resources };
}

/** A fake codesign: `reports[relative path]` is the -dvvv report, or an Error to throw (unsigned); default passes. */
function fakeCodesign(resources, reports = {}, calls = []) {
  return args => {
    assert.equal(args[0], '-dvvv');
    const rel = path.relative(resources, args[1]);
    calls.push(rel);
    const r = reports[rel];
    if (r instanceof Error) throw r;
    return r ?? signed();
  };
}

const STANDARD = {
  'ffmpeg/arm64/ffmpeg': thin(MH_EXECUTE),
  'audio-tool/arm64/sas-audio-tool': thin(MH_EXECUTE),
  'sas-core/arm64/sas-core': thin(MH_EXECUTE),
  'sas-core/arm64/sas-host-child': thin(MH_EXECUTE),
  'sas-core/arm64/libsummoner_editor.dylib': thin(MH_DYLIB),
  'stem-splitter/arm64/sas-stem-splitter': fat(MH_EXECUTE),
  'sas-core/arm64/staged-from.json': '{"schema":1}',
};

test('passes when every bundled Mach-O is Developer ID signed and every executable has the hardened runtime', () => {
  const { bundle, resources } = bundleWith(STANDARD);
  const calls = [];
  // A dylib needs Developer ID but not the runtime flag (notarization requires the runtime on executables only).
  const files = assertBundledSigning(bundle, fakeCodesign(resources, { 'sas-core/arm64/libsummoner_editor.dylib': signed('0x0(none)') }, calls));
  assert.equal(files.length, 6);
  assert.deepEqual(calls.sort(), Object.keys(STANDARD).filter(f => !f.endsWith('.json')).sort());
});

test('refuses an executable without the hardened runtime flag, naming it', () => {
  const { bundle, resources } = bundleWith(STANDARD);
  assert.throws(() => assertBundledSigning(bundle, fakeCodesign(resources, { 'ffmpeg/arm64/ffmpeg': signed('0x0(none)') })),
    e => /ffmpeg\/arm64\/ffmpeg: hardened runtime flag missing/.test(e.message) && /1 of 6/.test(e.message));
  // Other flags beside runtime still pass; a flag word that only contains "runtime" as part of another name does not.
  assertBundledSigning(bundle, fakeCodesign(resources, { 'ffmpeg/arm64/ffmpeg': signed('0x10002(adhoc_x,runtime)', DEV_ID) }));
  assert.throws(() => assertBundledSigning(bundle, fakeCodesign(resources, { 'ffmpeg/arm64/ffmpeg': signed('0x2(noruntime)') })), /hardened runtime/);
});

test('refuses ad-hoc and unsigned binaries, naming each one', () => {
  const { bundle, resources } = bundleWith(STANDARD);
  const adhoc = 'Executable=x\nCodeDirectory v=20400 size=1 flags=0x20002(adhoc,linker-signed) hashes=1+0 location=embedded\nSignature=adhoc\nTeamIdentifier=not set\n';
  assert.throws(() => assertBundledSigning(bundle, fakeCodesign(resources, {
    'audio-tool/arm64/sas-audio-tool': adhoc,
    'sas-core/arm64/sas-core': new Error('code object is not signed at all'),
  })), e => /audio-tool\/arm64\/sas-audio-tool: ad-hoc signature, not Developer ID; hardened runtime flag missing/.test(e.message)
    && /sas-core\/arm64\/sas-core: not signed \(code object is not signed at all\)/.test(e.message)
    && /2 of 6/.test(e.message));
  // A signature with no authority at all (and not marked ad-hoc) is not Developer ID either.
  assert.throws(() => assertBundledSigning(bundle, fakeCodesign(resources, { 'sas-core/arm64/sas-host-child': signed('0x10000(runtime)', '') })),
    /sas-host-child: no signing authority/);
});

test('refuses a signature from a non-Developer ID authority', () => {
  const { bundle, resources } = bundleWith(STANDARD);
  for (const leaf of ['Apple Development: Stephen Hiehn (ABCDE12345)', 'Developer ID Installer: Stephen Hiehn (PD2P7M9P57)', 'Mac Developer: x']) {
    assert.throws(() => assertBundledSigning(bundle, fakeCodesign(resources, {
      'sas-core/arm64/libsummoner_editor.dylib': signed('0x10000(runtime)', `Authority=${leaf}\nAuthority=Apple Root CA`),
    })), e => e.message.includes(`libsummoner_editor.dylib: signed by "${leaf}", not a Developer ID Application identity`));
  }
  // Another team's Developer ID (an upstream vendor's signature left in place) fails: only our re-signature passes.
  assert.throws(() => assertBundledSigning(bundle, fakeCodesign(resources, {
    'ffmpeg/arm64/ffmpeg': signed('0x10000(runtime)', 'Authority=Developer ID Application: Martin Riedl (KU3N25YGLU)\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA'),
  })), e => e.message.includes('ffmpeg/arm64/ffmpeg: signed by "Developer ID Application: Martin Riedl (KU3N25YGLU)", not this release\'s team PD2P7M9P57') && /1 of 6/.test(e.message));
  assert.deepEqual(signingProblems('Authority=Developer ID Application: Someone (PD2P7M9P57X)\nflags=0x10000(runtime)', true),
    ['signed by "Developer ID Application: Someone (PD2P7M9P57X)", not this release\'s team PD2P7M9P57']);
  // Only the leaf (first) Authority line counts: a Developer ID further up the chain does not rescue it.
  assert.deepEqual(signingProblems('Authority=Apple Development: x\nAuthority=Developer ID Application: y\nflags=0x10000(runtime)', true),
    ['signed by "Apple Development: x", not a Developer ID Application identity']);
});

test('ignores non-Mach-O files whatever their name, and symlinks', () => {
  const javaClass = Buffer.concat([Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x34]), Buffer.alloc(4096)]);
  const { bundle, resources } = bundleWith({
    'audio-tool/arm64/sas-audio-tool': thin(MH_EXECUTE),
    'fake/sas-core': '#!/bin/sh\necho not a binary\n',
    'fake/libfoo.dylib': 'text that is named like a dylib',
    'fake/tiny': Buffer.from([0xcf, 0xfa]),
    'fake/Thing.class': javaClass,
    'fake/empty': '',
    'mir/thresholds-v1.json': '{}',
  });
  fs.symlinkSync(path.join(resources, 'audio-tool/arm64/sas-audio-tool'), path.join(resources, 'fake/link-to-tool'));
  const calls = [];
  const files = assertBundledSigning(bundle, fakeCodesign(resources, {}, calls));
  assert.deepEqual(calls, ['audio-tool/arm64/sas-audio-tool']);
  assert.equal(files.length, 1);
  assert.equal(machO(path.join(resources, 'fake/Thing.class')), null);
});

test('finds a Mach-O nested deep under Resources (an unpacked native addon) and judges a fat executable by its slice', () => {
  const { bundle, resources } = bundleWith({
    'app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node': thin(8 /* MH_BUNDLE */),
    'a/b/c/d/e/helper-tool': fat(MH_EXECUTE),
  });
  assert.deepEqual(machO(path.join(resources, 'a/b/c/d/e/helper-tool')), { executable: true });
  assert.throws(() => assertBundledSigning(bundle, fakeCodesign(resources, {
    'app.asar.unpacked/node_modules/better-sqlite3/prebuilds/darwin-arm64.node': 'Signature=adhoc\nflags=0x2(adhoc)',
    'a/b/c/d/e/helper-tool': signed('0x0(none)'),
  })), e => /app\.asar\.unpacked\/node_modules\/better-sqlite3\/prebuilds\/darwin-arm64\.node: ad-hoc signature/.test(e.message)
    && /a\/b\/c\/d\/e\/helper-tool: hardened runtime flag missing/.test(e.message));
});

test('the packaged verifier (afterSign hook, --verify, candidate verification) runs this check first', () => {
  const signing = require('../release-native-signing');
  const { bundle } = bundleWith({ 'audio-tool/arm64/sas-audio-tool': thin(MH_EXECUTE) });
  const run = (cmd, args) => {
    if (cmd === 'codesign' && args[0] === '-dvvv') return 'Signature=adhoc\nCodeDirectory v=1 flags=0x2(adhoc)';
    throw new Error(`unexpected ${cmd} ${args.join(' ')}`);
  };
  assert.throws(() => signing.verifyPackaged(path.resolve(__dirname, '../..'), bundle, run),
    /Bundled Mach-O signing check failed[\s\S]*audio-tool\/arm64\/sas-audio-tool: ad-hoc signature/);
});
