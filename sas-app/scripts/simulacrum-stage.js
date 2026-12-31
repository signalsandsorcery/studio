'use strict';
/**
 * The default synth's sounds: `presets/Simulacrum/` in a resources folder (staged by stage-simulacrum-desktop.mjs, not
 * kept in the repository). electron-builder leaves out a folder that is not there and says nothing, so the pack hooks
 * ask here before and after packing.
 */
const fs = require('node:fs');
const path = require('node:path');
const { regular, sha256 } = require('./stage-files');

const FOLDER = 'presets/Simulacrum';
const PRESET_COUNT = 3369;
const HOW = 'run npm run stage:simulacrum:desktop';

/** Every preset of the manifest is there with the manifest's bytes, and no other patch is. Returns their number. */
function assertSimulacrumStage({ resources, count = PRESET_COUNT }) {
  const root = path.join(resources, ...FOLDER.split('/'));
  if (!fs.existsSync(path.join(root, 'preset-manifest.json'))) {
    throw new Error(`Not staged: the default synth's presets (resources/${FOLDER}): ${HOW}`);
  }
  const { presets } = JSON.parse(regular(path.join(root, 'preset-manifest.json')).toString('utf8'));
  if (!Array.isArray(presets) || presets.length !== count) {
    throw new Error(`The Simulacrum manifest lists ${Array.isArray(presets) ? presets.length : 'no'} presets, want ${count}: ${HOW}`);
  }
  const listed = new Set();
  for (const { patchPath, sha256: want } of presets) {
    if (!/^patches\/[\w-]+\.json$/.test(patchPath)) throw new Error(`Invalid Simulacrum patch path: ${patchPath}`);
    if (listed.has(patchPath)) throw new Error(`The Simulacrum manifest lists a patch twice: ${patchPath}`);
    listed.add(patchPath);
    const file = path.join(root, ...patchPath.split('/'));
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error(`Simulacrum patch is missing: ${patchPath}`);
    if (sha256(regular(file)) !== want) throw new Error(`Simulacrum patch differs from the manifest: ${patchPath}`);
  }
  for (const name of fs.readdirSync(path.join(root, 'patches'))) {
    if (!listed.has(`patches/${name}`)) throw new Error(`Simulacrum patch is not in the manifest: patches/${name}`);
  }
  return listed.size;
}

module.exports = { assertSimulacrumStage, FOLDER, PRESET_COUNT };
