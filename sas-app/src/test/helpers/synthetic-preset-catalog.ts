import * as fs from 'fs';
import * as path from 'path';

export const SYNTHETIC_PRESET_VERSION = '0.0.0';

export function syntheticPresetCatalog(category = 'FX-Hi') {
  const name = 'Generated test sound';
  const state = Buffer.from('synthetic test state').toString('base64');
  const files = {
    'manifest.json': JSON.stringify({
      plugin: 'Surge XT',
      version: SYNTHETIC_PRESET_VERSION,
      presets: [{ name, category }],
    }),
    [`${category}.json`]: JSON.stringify({ [name]: state }),
  };
  return { category, name, state, files };
}

export function writeSyntheticPresetCatalog(root: string): string {
  const directory = path.join(root, 'SurgeXT');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(root, 'PRESET_VERSION'), `${SYNTHETIC_PRESET_VERSION}\n`);
  for (const [filename, contents] of Object.entries(syntheticPresetCatalog().files)) {
    fs.writeFileSync(path.join(directory, filename), contents);
  }
  return directory;
}
