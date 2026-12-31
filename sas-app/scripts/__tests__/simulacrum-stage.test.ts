/**
 * @jest-environment node
 *
 * The default synth's presets in a resources folder: whole, with the manifest's bytes, and nothing beside them.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertSimulacrumStage } = require('../simulacrum-stage') as {
  assertSimulacrumStage: (o: { resources: string; count?: number }) => number;
};

describe('the Simulacrum presets of a package', () => {
  let resources: string;
  let root: string;
  const check = (count = 2): number => assertSimulacrumStage({ resources, count });
  const manifest = (presets: unknown): void => fs.writeFileSync(path.join(root, 'preset-manifest.json'), JSON.stringify({ presets }));
  const patch = (id: string): { patchPath: string; sha256: string } => {
    const text = JSON.stringify({ id });
    fs.writeFileSync(path.join(root, 'patches', `${id}.json`), text);
    return { patchPath: `patches/${id}.json`, sha256: crypto.createHash('sha256').update(text).digest('hex') };
  };

  beforeEach(() => {
    resources = fs.mkdtempSync(path.join(os.tmpdir(), 'simulacrum-stage-'));
    root = path.join(resources, 'presets', 'Simulacrum');
    fs.mkdirSync(path.join(root, 'patches'), { recursive: true });
    manifest([patch('sim_a'), patch('sim_b')]);
  });
  afterEach(() => { fs.rmSync(resources, { recursive: true, force: true }); });

  it('accepts a whole stage and counts it', () => {
    expect(check()).toBe(2);
  });

  it('refuses a folder that was never staged, and says how to stage it', () => {
    fs.rmSync(root, { recursive: true });
    expect(() => check()).toThrow("Not staged: the default synth's presets (resources/presets/Simulacrum): run npm run stage:simulacrum:desktop");
  });

  it('refuses another number of presets than the library has', () => {
    expect(() => assertSimulacrumStage({ resources })).toThrow('lists 2 presets, want 3369');
    manifest('none');
    expect(() => check()).toThrow('lists no presets, want 2');
  });

  it('refuses a missing, changed, linked or extra patch', () => {
    const file = path.join(root, 'patches', 'sim_b.json');
    const bytes = fs.readFileSync(file);
    fs.rmSync(file);
    expect(() => check()).toThrow('Simulacrum patch is missing: patches/sim_b.json');
    fs.writeFileSync(file, 'other');
    expect(() => check()).toThrow('Simulacrum patch differs from the manifest: patches/sim_b.json');
    fs.rmSync(file);
    fs.writeFileSync(path.join(resources, 'elsewhere'), bytes);
    fs.symlinkSync(path.join(resources, 'elsewhere'), file);
    expect(() => check()).toThrow('Required regular file');
    fs.rmSync(file);
    fs.writeFileSync(file, bytes);
    fs.writeFileSync(path.join(root, 'patches', 'sim_c.json'), '{}');
    expect(() => check()).toThrow('Simulacrum patch is not in the manifest: patches/sim_c.json');
  });

  it('refuses a manifest that names a file outside its folder, or one file twice', () => {
    manifest([patch('sim_a'), { patchPath: 'patches/../../x.json', sha256: '' }]);
    expect(() => check()).toThrow('Invalid Simulacrum patch path');
    manifest([patch('sim_a'), patch('sim_a')]);
    expect(() => check()).toThrow('lists a patch twice');
  });
});
