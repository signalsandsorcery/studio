/**
 * #591 (mac-a's ruling): S&S's preset map lives under userData on every OS. An existing map in the old place (the
 * REAPER FXChains folder earlier versions used) is copied once into userData: copy only, atomic, the source untouched.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { migrateLegacyPresetMapOnce } from '../preset-map-migration';

let root: string;
let legacy: string;
let target: string;

function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${path.relative(dir, p)}=${fs.readFileSync(p, 'utf8')}`);
    }
  };
  walk(dir);
  return out.sort();
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'preset-map-'));
  legacy = path.join(root, 'REAPER', 'FXChains', 'SAS_Preset_Map');
  target = path.join(root, 'userData', 'presets', 'SAS_Preset_Map');
  fs.mkdirSync(path.join(legacy, 'FX', 'Cockos', 'eq'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'config.json'), '[]');
  fs.writeFileSync(path.join(legacy, 'FX', 'Cockos', 'manifest.json'), '{"presets":[]}');
  fs.writeFileSync(path.join(legacy, 'FX', 'Cockos', 'eq', 'Bright.RfxChain'), 'chain');
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the one-time preset map copy', () => {
  it('copies an old map into userData whole, and leaves the old folder exactly as it was', async () => {
    const before = tree(legacy);
    expect(await migrateLegacyPresetMapOnce({ legacyDir: legacy, targetDir: target })).toBe('copied');
    expect(tree(target)).toEqual(before);
    expect(tree(legacy)).toEqual(before);
    expect(fs.readdirSync(path.dirname(target)).filter((n) => n.includes('.copying-'))).toEqual([]);
  });

  it('runs once: a map already in userData is never overwritten', async () => {
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'config.json'), '["mine"]');
    expect(await migrateLegacyPresetMapOnce({ legacyDir: legacy, targetDir: target })).toBe('present');
    expect(tree(target)).toEqual(['config.json=["mine"]']);
  });

  it('nothing to copy when there is no old map', async () => {
    expect(await migrateLegacyPresetMapOnce({ legacyDir: path.join(root, 'none'), targetDir: target })).toBe('none');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('a failed copy leaves no map and no partial copy behind, and the next run tries again', async () => {
    const cp = jest.spyOn(fs.promises, 'cp').mockRejectedValueOnce(new Error('disk full'));
    expect(await migrateLegacyPresetMapOnce({ legacyDir: legacy, targetDir: target })).toBe('failed');
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(path.dirname(target)) ? fs.readdirSync(path.dirname(target)) : []).toEqual([]);
    cp.mockRestore();
    expect(await migrateLegacyPresetMapOnce({ legacyDir: legacy, targetDir: target })).toBe('copied');
  });
});

describe('the readers use userData', () => {
  it('the preset map, the Surge category base and the FX folder all resolve under userData', async () => {
    const { presetMapDir, getConsistentUserDataPath } = await import('../../../shared/paths');
    const { presetBaseDir } = await import('../../../music-engine/constants/preset-categories');
    expect(presetMapDir()).toBe(path.join(getConsistentUserDataPath(), 'presets', 'SAS_Preset_Map'));
    expect(presetBaseDir().startsWith(presetMapDir())).toBe(true);
    expect(presetBaseDir()).not.toMatch(/REAPER/);
  });

  it('no source file builds the REAPER FXChains folder except the copy source in shared/paths.ts', () => {
    const src = path.resolve(__dirname, '../../..');
    const offenders: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          if (e.name !== '__tests__' && e.name !== 'node_modules') walk(p);
        } else if (/\.(ts|tsx|js)$/.test(e.name) && !/\.test\./.test(e.name)) {
          const text = fs.readFileSync(p, 'utf8');
          if (/REAPER\/FXChains|['"]REAPER['"],\s*['"]FXChains['"]/.test(text) && !p.endsWith(path.join('shared', 'paths.ts'))) offenders.push(path.relative(src, p));
        }
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});
