#!/usr/bin/env node
/**
 * Builds the loop engine of the Web app: ../sas-native-tools/loop-web as WebAssembly, into public/loop-web/, where the
 * browser build picks it up. The module is never committed. src/renderer/services/browserLoopEngine.pin.json names the
 * source tree and the compiler it is built from, and the SHA-256 of the published module. The same source and compiler
 * can give other bytes on another computer, so loop_web.json beside the module says what this one is: the page is built
 * with its digest, and refuses any other.
 *
 *   node scripts/build-loop-web.js         build, and fail when the source or the compiler differs from the pin
 *   node scripts/build-loop-web.js --pin   build, and write the pin (after a change of the source or the toolchain)
 *
 * Needs the Rust toolchain named in the pin, with its wasm32-unknown-unknown target.
 */
'use strict';

const { execFileSync } = require('child_process');
const { createHash } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = path.resolve(__dirname, '..');
const native = path.resolve(app, '../sas-native-tools');
const pinFile = path.join(app, 'src/renderer/services/browserLoopEngine.pin.json');
const outFile = path.join(app, 'public/loop-web/loop_web.wasm');
const target = process.env.CARGO_TARGET_DIR || path.join(native, 'target');
const write = process.argv.includes('--pin');
const read = (cmd, args) => execFileSync(cmd, args, { cwd: native, encoding: 'utf8' }).trim();

const source = createHash('sha256');
const files = read('git', ['ls-files', '--', 'Cargo.toml', 'Cargo.lock', 'audio-tool', 'loop-web']).split('\n');
for (const file of files) source.update(`${file}\0`).update(fs.readFileSync(path.join(native, file))).update('\0');
const built = { source: source.digest('hex'), rustc: read('rustc', ['--version']) };

const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
execFileSync('cargo', ['build', '--release', '--locked', '-p', 'sas-loop-web', '--target', 'wasm32-unknown-unknown'], {
  cwd: native,
  stdio: 'inherit',
  env: {
    ...process.env,
    CARGO_TARGET_DIR: target,
    CARGO_PROFILE_RELEASE_PANIC: 'abort',
    CARGO_PROFILE_RELEASE_STRIP: 'symbols',
    CARGO_ENCODED_RUSTFLAGS: [`--remap-path-prefix=${native}=/src`, `--remap-path-prefix=${cargoHome}=/cargo`].join('\x1f'),
  },
});
const wasm = fs.readFileSync(path.join(target, 'wasm32-unknown-unknown/release/sas_loop_web.wasm'));
for (const local of [os.homedir(), native]) {
  if (wasm.includes(Buffer.from(local))) throw new Error('the module holds a local folder path');
}
built.sha256 = createHash('sha256').update(wasm).digest('hex');

if (write) fs.writeFileSync(pinFile, `${JSON.stringify(built, null, 2)}\n`);
const pin = JSON.parse(fs.readFileSync(pinFile, 'utf8'));
for (const key of ['source', 'rustc']) {
  if (pin[key] !== built[key]) throw new Error(`${key} is ${built[key]}, the pin says ${pin[key]}; run with --pin after a deliberate change`);
}
fs.writeFileSync(outFile, wasm);
fs.writeFileSync(outFile.replace(/wasm$/, 'json'), `${JSON.stringify(built, null, 2)}\n`);
console.log(`loop engine ${built.sha256} (${wasm.length} bytes) -> ${path.relative(app, outFile)}${built.sha256 === pin.sha256 ? '' : '\nIts bytes are not those of the published module; source and compiler are the same.'}`);
