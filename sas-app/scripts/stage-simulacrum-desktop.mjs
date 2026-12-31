#!/usr/bin/env node
/**
 * Stages the 3,369-preset Simulacrum catalog (`preset-manifest.json` + `patches/sim_*.json`)
 * into `<target-dir>/presets/Simulacrum/` (defaulting to `sas-app/resources/presets/Simulacrum/`)
 * for macOS, Windows, and Linux desktop builds.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sasAppRoot = path.resolve(__dirname, '..');
const targetRoot = process.argv[2]
  ? path.resolve(sasAppRoot, process.argv[2])
  : path.join(sasAppRoot, 'resources');

const EXPECTED_PRESET_COUNT = 3369;

function resolveLibrarySource() {
  const candidates = [];
  if (process.env.SIMULACRUM_SYNTH_DIR) {
    candidates.push(path.join(path.resolve(process.env.SIMULACRUM_SYNTH_DIR), 'library'));
  }
  candidates.push(
    path.resolve(sasAppRoot, '../../../simulacrum-synth/library'),
    path.resolve(sasAppRoot, '../../simulacrum-synth/library'),
    path.resolve(sasAppRoot, '../../../../simulacrum-synth/library'),
    path.join(sasAppRoot, 'public/instruments/simulacrum/patches'),
  );
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'preset-manifest.json')) &&
      fs.existsSync(path.join(dir, 'patches'))
    ) {
      return dir;
    }
  }
  console.error(
    `Unable to locate Simulacrum library (checked SIMULACRUM_SYNTH_DIR and sibling simulacrum-synth/library paths:\n  ${candidates.join('\n  ')})`,
  );
  process.exit(1);
}

const librarySrc = resolveLibrarySource();
const destDir = path.join(targetRoot, 'presets', 'Simulacrum');
const destPatchesDir = path.join(destDir, 'patches');

const rawManifest = fs.readFileSync(path.join(librarySrc, 'preset-manifest.json'), 'utf8');
const manifest = JSON.parse(rawManifest);
if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.presets)) {
  console.error(`Invalid Simulacrum preset-manifest.json at ${librarySrc}`);
  process.exit(1);
}
if (manifest.presets.length !== EXPECTED_PRESET_COUNT) {
  console.error(
    `Expected ${EXPECTED_PRESET_COUNT} Simulacrum presets in manifest, found ${manifest.presets.length}`,
  );
  process.exit(1);
}

fs.rmSync(destDir, { recursive: true, force: true });
fs.mkdirSync(destPatchesDir, { recursive: true });
fs.writeFileSync(path.join(destDir, 'preset-manifest.json'), rawManifest, 'utf8');
fs.cpSync(path.join(librarySrc, 'patches'), destPatchesDir, {
  recursive: true,
  force: true,
});

let missingCount = 0;
for (const entry of manifest.presets) {
  const rel = entry.patchPath || `patches/${entry.id}.json`;
  if (!fs.existsSync(path.join(destDir, rel))) {
    missingCount++;
  }
}
if (missingCount > 0) {
  console.error(`Simulacrum desktop staging incomplete: ${missingCount} patch files missing in ${destDir}`);
  process.exit(1);
}

// If the headless WASM binary is present in a sibling simulacrum-synth build, stage it for cross-host Web/Desktop parity tests.
const wasmCandidates = [
  process.env.SIMULACRUM_SYNTH_DIR
    ? path.join(path.resolve(process.env.SIMULACRUM_SYNTH_DIR), 'target/wasm32-unknown-unknown/release/simulacrum_abi.wasm')
    : '',
  path.resolve(librarySrc, '../target/wasm32-unknown-unknown/release/simulacrum_abi.wasm'),
].filter(Boolean);
for (const wasmSrc of wasmCandidates) {
  if (fs.existsSync(wasmSrc)) {
    const webPluginDir = path.join(sasAppRoot, 'public/instruments/simulacrum/plugins');
    fs.mkdirSync(webPluginDir, { recursive: true });
    fs.cpSync(wasmSrc, path.join(webPluginDir, 'simulacrum_headless.wasm'), { force: true });
    break;
  }
}

console.log(`Staged ${manifest.presets.length} Simulacrum desktop presets -> ${destDir}`);
