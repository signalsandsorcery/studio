#!/usr/bin/env node
/**
 * Builds the effects of the Web app (delay, equalizer, compressor, reverb and the others):
 * ../sas-fx-rack as WebAssembly, into public/fx-rack/, where the browser build picks it up. It goes the way of the loop
 * engine (build-loop-web.js): the module is never committed. src/renderer/services/browserFxRack.pin.json names the
 * source tree and the compiler it is built from, the SHA-256 of the published module, and the knobs of each effect as
 * the module gives them. The same source and compiler can give other bytes on another computer, so fx_rack.json beside
 * the module says what this one is: the page is built with its digest, and refuses any other.
 *
 * "npm run build:web-modules" builds this module and the loop engine; "npm run build:loop-web" is the same command.
 *
 *   node scripts/build-fx-rack.js         build, and fail when the source, the compiler or a knob differs from the pin
 *   node scripts/build-fx-rack.js --pin   build, and write the pin (after a change of the source or the toolchain)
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
const native = path.resolve(app, '../sas-fx-rack');
const pinFile = path.join(app, 'src/renderer/services/browserFxRack.pin.json');
const outFile = path.join(app, 'public/fx-rack/fx_rack.wasm');
const target = process.env.CARGO_TARGET_DIR || path.join(native, 'target');
const write = process.argv.includes('--pin');
const read = (cmd, args) => execFileSync(cmd, args, { cwd: native, encoding: 'utf8' }).trim();

const source = createHash('sha256');
// What the module is made of. A text beside it, such as the README, can change without a new pin.
for (const file of read('git', ['ls-files', '--', 'Cargo.toml', 'Cargo.lock', 'src']).split('\n')) {
  source.update(`${file}\0`).update(fs.readFileSync(path.join(native, file))).update('\0');
}
const built = { source: source.digest('hex'), rustc: read('rustc', ['--version']) };

const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), '.cargo');
execFileSync('cargo', ['build', '--release', '--locked', '--target', 'wasm32-unknown-unknown'], {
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
const wasm = fs.readFileSync(path.join(target, 'wasm32-unknown-unknown/release/sas_fx_rack.wasm'));
for (const local of [os.homedir(), native]) {
  if (wasm.includes(Buffer.from(local))) throw new Error('the module holds a local folder path');
}
built.sha256 = createHash('sha256').update(wasm).digest('hex');

// The knobs as the module has them: for each effect, for each knob, its lowest and highest value, where it starts,
// and whether it is a choice. The page's table (src/shared/sasplay/panel-fx.ts) is tested against this.
const { exports: fx } = new WebAssembly.Instance(new WebAssembly.Module(wasm), {});
built.knobs = [];
for (let kind = 0; fx.fx_knobs(kind) > 0; kind += 1) {
  built.knobs.push(Array.from({ length: fx.fx_knobs(kind) }, (_, knob) => [0, 1, 2, 3].map((fact) => fx.fx_knob(kind, knob, fact))));
}
// By how many frames each effect is late, at two rates: the page makes the paths beside it wait as long.
built.late = Object.fromEntries([44_100, 48_000].map((rate) => [rate, built.knobs.map((_, kind) => {
  fx.fx_start(rate);
  const rack = fx.fx_rack_new();
  fx.fx_insert(rack, 0, kind);
  return fx.fx_latency(rack);
})]));

if (write) fs.writeFileSync(pinFile, `${JSON.stringify(built, null, 2)}\n`);
const pin = JSON.parse(fs.readFileSync(pinFile, 'utf8'));
for (const key of ['source', 'rustc', 'knobs', 'late']) {
  if (JSON.stringify(pin[key]) !== JSON.stringify(built[key])) {
    throw new Error(`${key} is ${JSON.stringify(built[key])}, the pin says ${JSON.stringify(pin[key])}; run with --pin after a deliberate change`);
  }
}
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, wasm);
fs.writeFileSync(outFile.replace(/wasm$/, 'json'), `${JSON.stringify(built, null, 2)}\n`);
console.log(`effects ${built.sha256} (${wasm.length} bytes) -> ${path.relative(app, outFile)}${built.sha256 === pin.sha256 ? '' : '\nIts bytes are not those of the published module; source and compiler are the same.'}`);
