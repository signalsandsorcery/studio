#!/usr/bin/env node
/**
 * Stages Simulacrum (`WEB_INSTRUMENT_ABI_V1 = 0x46574901`) and its obfuscated
 * 3,369-preset multi-synth catalog into `<target-dir>/instruments/simulacrum/`
 * (defaulting to `sas-app/public/instruments/simulacrum/`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sasAppRoot = path.resolve(__dirname, '..');
const targetRoot = process.argv[2]
  ? path.resolve(sasAppRoot, process.argv[2])
  : path.join(sasAppRoot, 'public');
const simulacrumRoot =
  process.env.SIMULACRUM_SYNTH_DIR ||
  path.resolve(sasAppRoot, '../../../simulacrum-synth');

const wasmSrc = path.join(
  simulacrumRoot,
  'target/wasm32-unknown-unknown/release/simulacrum_abi.wasm',
);
const librarySrc = path.join(simulacrumRoot, 'library');
const destDir = path.join(targetRoot, 'instruments/simulacrum');
const pluginsDir = path.join(destDir, 'plugins');
const patchesDir = path.join(destDir, 'patches');

if (!fs.existsSync(wasmSrc)) {
  console.error(
    `Missing ${wasmSrc} — run cargo build --target wasm32-unknown-unknown --release -p simulacrum-abi in ${simulacrumRoot}`,
  );
  process.exit(1);
}
if (!fs.existsSync(path.join(librarySrc, 'preset-manifest.json'))) {
  console.error(`Missing ${librarySrc}/preset-manifest.json`);
  process.exit(1);
}

fs.rmSync(destDir, { recursive: true, force: true });
fs.mkdirSync(pluginsDir, { recursive: true });
fs.mkdirSync(patchesDir, { recursive: true });

fs.copyFileSync(wasmSrc, path.join(pluginsDir, 'simulacrum_headless.wasm'));

const factoryBody = `function createSimulacrumModule(opts) {
  let exp = null;
  if (!opts || typeof opts.instantiateWasm !== 'function') {
    return Promise.reject(new Error('Simulacrum requires instantiateWasm'));
  }
  opts.instantiateWasm({}, (instance) => {
    exp = instance.exports;
  });
  if (!exp) {
    return Promise.reject(new Error('Simulacrum synchronous instantiation failed'));
  }
  const mod = {
    get memory() { return exp.memory; },
    get HEAPU8() { return new Uint8Array(exp.memory.buffer); },
    get HEAPF32() { return new Float32Array(exp.memory.buffer); },
    _malloc: exp.malloc || exp.wasm_synth_alloc,
    _free: exp.free || exp.wasm_synth_free,
    malloc: exp.malloc || exp.wasm_synth_alloc,
    free: exp.free || exp.wasm_synth_free,
    _wasm_synth_get_block_size: exp.wasm_synth_get_block_size,
    _wasm_synth_create: exp.wasm_synth_create,
    _wasm_synth_destroy: exp.wasm_synth_destroy,
    _wasm_synth_stage_asset: exp.wasm_synth_stage_asset,
    _wasm_synth_refresh_assets: exp.wasm_synth_refresh_assets,
    _wasm_synth_set_polyphony: exp.wasm_synth_set_polyphony,
    _wasm_synth_load_preset: exp.wasm_synth_load_preset,
    _wasm_synth_midi_event: exp.wasm_synth_midi_event,
    _wasm_synth_process_32: exp.wasm_synth_process_32,
    _wasm_synth_last_error: exp.wasm_synth_last_error,
    _wasm_synth_source_info: exp.wasm_synth_source_info,
    wasm_synth_get_block_size: exp.wasm_synth_get_block_size,
    wasm_synth_create: exp.wasm_synth_create,
    wasm_synth_destroy: exp.wasm_synth_destroy,
    wasm_synth_stage_asset: exp.wasm_synth_stage_asset,
    wasm_synth_refresh_assets: exp.wasm_synth_refresh_assets,
    wasm_synth_set_polyphony: exp.wasm_synth_set_polyphony,
    wasm_synth_load_preset: exp.wasm_synth_load_preset,
    wasm_synth_midi_event: exp.wasm_synth_midi_event,
    wasm_synth_process_32: exp.wasm_synth_process_32,
    wasm_synth_last_error: exp.wasm_synth_last_error,
    wasm_synth_source_info: exp.wasm_synth_source_info,
  };
  return Promise.resolve(mod);
}
`;

fs.writeFileSync(
  path.join(pluginsDir, 'simulacrum_headless.mjs'),
  `${factoryBody}\nexport default createSimulacrumModule;\n`,
  'utf8',
);

fs.writeFileSync(
  path.join(pluginsDir, 'simulacrum_headless.worklet.mjs'),
  `${factoryBody}\nglobalThis.webInstruments = globalThis.webInstruments || {};\nglobalThis.webInstruments['simulacrum-wasm'] = { abi: 0x46574901, create: createSimulacrumModule };\n`,
  'utf8',
);

fs.copyFileSync(
  path.join(librarySrc, 'preset-manifest.json'),
  path.join(patchesDir, 'preset-manifest.json'),
);
const desktopCatManifest = path.join(librarySrc, 'desktop-category-manifest.json');
if (fs.existsSync(desktopCatManifest)) {
  fs.copyFileSync(
    desktopCatManifest,
    path.join(patchesDir, 'desktop-category-manifest.json'),
  );
}
fs.cpSync(path.join(librarySrc, 'patches'), path.join(patchesDir, 'patches'), {
  recursive: true,
  force: true,
});

const manifest = JSON.parse(
  fs.readFileSync(path.join(patchesDir, 'preset-manifest.json'), 'utf8'),
);
console.log(
  `Staged simulacrum_headless.wasm + ${manifest.presets?.length ?? 0} obfuscated presets -> ${destDir}`,
);
