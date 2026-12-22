/**
 * @jest-environment node
 *
 * PluginHost.getRandomPreset and getPresetByName, through the real host and the real preset service, on a small library
 * written to disk for the test.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-presets-'));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));
jest.mock('../../../shared/paths', () => ({
  ...(jest.requireActual('../../../shared/paths') as Record<string, unknown>),
  getConsistentUserDataPath: () => mockUserData,
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { randomPreset, type PresetLibrary } from '../plugin-preset-lookup';
import { EnginePresetService, enginePresetService } from '../../../music-engine/services/engine-preset-service';
import { createTestDatabase, seedProject } from '../../../test/helpers/create-test-database';

jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const FOLDER = path.join(mockUserData, 'presets', 'SurgeXT');
const FILES: Record<string, Record<string, string>> = {
  'Basses-Hi': { Growl: 'hi-growl', Shared: 'hi-shared' },
  'Basses-Low': { Sub: 'low-sub', Shared: 'low-shared' },
  FX: { Riser: 'fx-riser' },
};
const install = (): void => {
  fs.mkdirSync(FOLDER, { recursive: true });
  const presets = Object.entries(FILES).flatMap(([category, states]) => Object.keys(states).map((name) => ({ name, category })));
  fs.writeFileSync(path.join(FOLDER, 'manifest.json'), JSON.stringify({ plugin: 'Surge XT', version: 'test', presets }));
  for (const [category, states] of Object.entries(FILES)) fs.writeFileSync(path.join(FOLDER, `${category}.json`), JSON.stringify(states));
};

describe('the presets a plugin gets from its host', () => {
  let db: Database.Database;
  let host: PluginHostImpl;

  beforeEach(async () => {
    enginePresetService.clearCache();
    db = await createTestDatabase();
    host = new PluginHostImpl('@signalsandsorcery/synth-generator', { projectId: seedProject(db, { tempo: 120 }).id, generatorType: 'midi' });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    db.close();
    fs.rmSync(FOLDER, { recursive: true, force: true });
  });
  const refusal = async (call: Promise<unknown>): Promise<PluginError> => {
    const err = await call.then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(PluginError);
    return err as PluginError;
  };

  it('finds a preset by a category it offers, and by the library category itself', async () => {
    install();
    expect(await host.getPresetCategories('Surge XT')).toContain('Basses');
    expect(await host.getPresetByName('Basses', 'Sub')).toEqual({ name: 'Sub', category: 'Basses-Low', state: 'low-sub' });
    expect(await host.getPresetByName('basses-low', 'Shared')).toEqual({ name: 'Shared', category: 'Basses-Low', state: 'low-shared' });
    expect(await host.getPresetByName('FX', 'Riser')).toEqual({ name: 'Riser', category: 'FX', state: 'fx-riser' });
  });
  it('a name in two registers is the first in the library order', async () => {
    install();
    expect((await host.getPresetByName('Basses', 'Shared'))?.state).toBe('hi-shared');
  });
  it('a random preset can be any of the category, from every register', async () => {
    install();
    const library = new EnginePresetService(FOLDER);
    const got = await Promise.all([0, 0.25, 0.5, 0.99].map((r) => randomPreset(library, 'Basses', () => r)));
    expect(got.map((p) => p?.state)).toEqual(['hi-growl', 'hi-shared', 'low-sub', 'low-shared']);
    expect(['hi-growl', 'hi-shared', 'low-sub', 'low-shared']).toContain((await host.getRandomPreset('Basses'))?.state);
  });
  it('null means that nothing matches', async () => {
    install();
    expect(await host.getRandomPreset('Bass')).toBeNull();
    expect(await host.getPresetByName('Basses', 'growl?')).toBeNull();
  });
  it('without an installed library both refuse, and say so', async () => {
    for (const call of [() => host.getRandomPreset('Basses'), () => host.getPresetByName('Basses', 'Sub')]) {
      const e = await refusal(call());
      expect(e.details).toEqual({ reason: 'PRESETS_NOT_INSTALLED' });
      expect(e.message).toContain('not installed');
    }
  });
  it('a listed preset that cannot be read is refused, not reported as absent', async () => {
    const damaged: PresetLibrary = { getCategories: async () => ['FX'], getPresetsForCategory: async () => ['Riser'], getPreset: async () => null };
    expect((await refusal(randomPreset(damaged, 'FX'))).details).toEqual({ reason: 'PRESET_UNREADABLE' });
  });
});
