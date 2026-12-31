/**
 * Unit tests for Surge XT WASM factory preset catalog, Desktop-aligned
 * role/category mapping, shuffle exhaustion, preset state roundtrip,
 * SHA-256 verification, and shim integration with Web Synth fallback.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import { createHash } from 'crypto';
import {
  fetchVerifiedSurgeBlob,
  getSurgeCategories,
  getSurgePresetById,
  getSurgePresets,
  isSafeSurgeAssetPath,
  isSurgeAvailable,
  resolveDefaultSurgePreset,
  shuffleSurgePreset,
  SURGE_INSTRUMENT_ID,
  surgePreferredCategories,
  surgeRolesForPanel,
  useSurgeManifestForTests,
  type SurgePresetManifest,
} from '../browserSurgePresets';
import { decodePresetState, encodePresetState } from '../browserTrackSound';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { loadBrowserShim } from './loadBrowserShim';

const TEST_MANIFEST: SurgePresetManifest = {
  schemaVersion: 1,
  assets: {},
  presets: [
    { id: 'factory/leads/asymptote', name: 'Asymptote', folder: 'Leads', category: 'Monosynth', role: 'lead', fxpPath: 'patches_factory/Leads/Asymptote.fxp', shuffleEligible: true },
    { id: 'factory/leads/banter', name: 'Banter', folder: 'Leads', category: 'Monosynth', role: 'lead', fxpPath: 'patches_factory/Leads/Banter.fxp', shuffleEligible: true },
    { id: 'factory/basses/attacky', name: 'Attacky', folder: 'Basses', category: 'Bass', role: 'bass', fxpPath: 'patches_factory/Basses/Attacky.fxp', shuffleEligible: true },
    { id: 'factory/basses/deep-end', name: 'Deep end', folder: 'Basses', category: 'Bass', role: 'bass', fxpPath: 'patches_factory/Basses/Deep end.fxp', shuffleEligible: true },
    { id: 'factory/pads/bell-pad', name: 'Bell pad', folder: 'Pads', category: 'Pad', role: 'pad', fxpPath: 'patches_factory/Pads/Bell pad.fxp', shuffleEligible: true },
    { id: 'factory/plucks/bell-1', name: 'Bell 1', folder: 'Plucks', category: 'Pluck', role: 'pluck', fxpPath: 'patches_factory/Plucks/Bell 1.fxp', shuffleEligible: true },
    { id: 'factory/polysynths/anthemish-1', name: 'Anthemish 1', folder: 'Polysynths', category: 'Polysynth', role: 'poly', fxpPath: 'patches_factory/Polysynths/Anthemish 1.fxp', shuffleEligible: true },
    { id: 'factory/templates/init-saw', name: 'Init Saw', folder: 'Templates', category: 'Templates', role: 'template', fxpPath: 'patches_factory/Templates/Init Saw.fxp', shuffleEligible: false },
  ],
};

afterEach(() => {
  useSurgeManifestForTests(null);
});

describe('browserSurgePresets', () => {
  it('stays unavailable until a valid manifest is loaded', () => {
    expect(isSurgeAvailable()).toBe(false);
    expect(getSurgeCategories()).toEqual([]);
    expect(getSurgePresets()).toEqual([]);
    expect(resolveDefaultSurgePreset('@signalsandsorcery/synth-generator')).toBeNull();
  });

  it('maps panel ids and track roles to Desktop-aligned Surge categories', () => {
    expect(surgeRolesForPanel('@signalsandsorcery/synth-generator')).toEqual(['lead', 'poly']);
    expect(surgeRolesForPanel('@signalsandsorcery/bass-generator')).toEqual(['bass']);
    expect(surgeRolesForPanel('@signalsandsorcery/pad-generator')).toEqual(['pad']);
    expect(surgeRolesForPanel('@signalsandsorcery/arp-generator')).toEqual(['pluck', 'poly', 'lead']);
    expect(surgeRolesForPanel('@signalsandsorcery/ensemble-generator')).toEqual(['poly', 'pad', 'brass', 'keys']);
    expect(surgeRolesForPanel('@signalsandsorcery/synth-generator', 'strings')).toEqual(['pad', 'poly']);
    expect(surgePreferredCategories('@signalsandsorcery/bass-generator')).toEqual(['Basses']);
  });

  it('resolves clean defaults, excludes ineligible templates, and fuzzy-filters categories', () => {
    expect(useSurgeManifestForTests(TEST_MANIFEST)).toBe(true);
    expect(isSurgeAvailable()).toBe(true);
    expect(getSurgeCategories()).toEqual(['Basses', 'Leads', 'Pads', 'Plucks', 'Polysynths']);
    expect(getSurgePresets().some((p) => p.role === 'template')).toBe(false);
    expect(getSurgePresets('Synths').map((p) => p.manifestId)).toEqual(
      expect.arrayContaining(['factory/leads/asymptote', 'factory/polysynths/anthemish-1']),
    );
    expect(resolveDefaultSurgePreset('@signalsandsorcery/synth-generator')?.id).toBe('surge:factory/leads/asymptote');
    expect(resolveDefaultSurgePreset('@signalsandsorcery/bass-generator')?.id).toBe('surge:factory/basses/attacky');
    expect(resolveDefaultSurgePreset('@signalsandsorcery/pad-generator')?.id).toBe('surge:factory/pads/bell-pad');
    expect(resolveDefaultSurgePreset('@signalsandsorcery/arp-generator')?.id).toBe('surge:factory/plucks/bell-1');
    expect(resolveDefaultSurgePreset('@signalsandsorcery/ensemble-generator')?.id).toBe('surge:factory/polysynths/anthemish-1');
    expect(getSurgePresetById('factory/basses/attacky')?.id).toBe('surge:factory/basses/attacky');
  });

  it('shuffles within role, honors excludeNames, and reports exhaustion clearly', () => {
    useSurgeManifestForTests(TEST_MANIFEST);
    const picked = shuffleSurgePreset({
      pluginId: '@signalsandsorcery/bass-generator',
      role: 'bass',
      currentId: 'surge:factory/basses/attacky',
      random: () => 0,
    });
    expect(picked.id).toBe('surge:factory/basses/deep-end');
    expect(() => shuffleSurgePreset({
      pluginId: '@signalsandsorcery/bass-generator',
      role: 'bass',
      currentId: 'surge:factory/basses/attacky',
      excludeNames: ['Deep end'],
    })).toThrow(/No presets available: every sound/);
  });

  it('round-trips Surge preset ids through encodePresetState / decodePresetState', () => {
    useSurgeManifestForTests(TEST_MANIFEST);
    const encoded = encodePresetState('surge:factory/pads/bell-pad');
    expect(decodePresetState(encoded)).toEqual({
      id: 'surge:factory/pads/bell-pad',
      name: 'Bell pad',
    });
  });

  it('rejects unsafe paths and SHA-256 mismatches', async () => {
    expect(isSafeSurgeAssetPath('../secret')).toBe(false);
    expect(isSafeSurgeAssetPath('/etc/passwd')).toBe(false);
    expect(isSafeSurgeAssetPath('patches_factory/Basses/Attacky.fxp')).toBe(true);

    const payload = new Uint8Array([1, 2, 3, 4]).buffer;
    const goodSha = createHash('sha256').update(Buffer.from(payload)).digest('hex');
    const mockFetch = (async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => payload.slice(0),
    })) as unknown as typeof fetch;

    const bytes = await fetchVerifiedSurgeBlob('patches_factory/Basses/Attacky.fxp', goodSha, {
      fetch: mockFetch,
      skipIdb: true,
    });
    expect(bytes.byteLength).toBe(4);

    await expect(fetchVerifiedSurgeBlob('patches_factory/Basses/Bad.fxp', '0'.repeat(64), {
      fetch: mockFetch,
      subtle: {
        digest: async () => createHash('sha256').update(Buffer.from(payload)).digest().buffer,
      } as unknown as SubtleCrypto,
      skipIdb: true,
    })).rejects.toThrow(/integrity check failed/);
  });

  it('switches getAvailableInstruments, getPresetCategories, getPluginPresets, and shufflePreset to Surge XT when loaded', async () => {
    useSurgeManifestForTests(TEST_MANIFEST);
    const api = loadBrowserShim<{
      pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId?: string): Promise<unknown> };
    }>(() => getBrowserPluginStateStore().clearTracksAndSceneData());
    const invoke = (method: string, args: unknown[] = [], plugin = '@signalsandsorcery/bass-generator') =>
      api.pluginHost.invoke(plugin, method, args, 'scene-1');

    const instruments = await invoke('getAvailableInstruments') as Array<Record<string, unknown>>;
    expect(instruments).toEqual([
      expect.objectContaining({
        id: SURGE_INSTRUMENT_ID,
        pluginId: SURGE_INSTRUMENT_ID,
        name: 'Surge XT',
        isDefault: true,
        defaultPresetId: 'surge:factory/basses/attacky',
      }),
    ]);

    const cats = await invoke('getPresetCategories') as string[];
    expect(cats).toContain('Basses');
    expect(cats).toContain('Leads');

    const presets = await invoke('getPluginPresets', ['Basses']) as Array<Record<string, unknown>>;
    expect(presets.map((p) => p.id)).toEqual(
      expect.arrayContaining(['surge:factory/basses/attacky', 'surge:factory/basses/deep-end']),
    );

    const created = await invoke('createTrack', [{ name: 'Bass', role: 'bass' }]) as { id: string };
    const plugins = await invoke('getTrackPlugins', [created.id]) as Array<Record<string, unknown>>;
    expect(plugins).toEqual([expect.objectContaining({ name: 'Surge XT', instrumentId: SURGE_INSTRUMENT_ID })]);

    const shuffled = await invoke('shufflePreset', [created.id, []]) as { presetName: string; presetCategory: string };
    expect(shuffled.presetCategory).toBe('Basses');
    expect(['Attacky', 'Deep end']).toContain(shuffled.presetName);
  });
});
