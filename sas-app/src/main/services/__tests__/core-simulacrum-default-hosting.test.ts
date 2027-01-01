/**
 * @jest-environment node
 *
 * Verifies Local Lab `DEFAULT_SYNTH = 'Simulacrum'` cutover & Option A legacy Surge XT preservation:
 *   - New synth tracks load built-in `Simulacrum` (`sas.simulacrum`) with zero VST3 plugin scan wait.
 *   - `shufflePreset` on Simulacrum (or empty tracks) draws from the 3,369 Simulacrum catalog across
 *     24 unsplit categories (both random and pinned-anchor `similar` mode) and writes `plugin.setRawState`.
 *   - Legacy project preservation: saved/ported tracks with `VST3-Surge XT-4e479fad-190e4fbd` keep their external
 *     `Surge XT` identity, report `playsDefaultSurge === true` (while Simulacrum reports `false`), refuse
 *     `shufflePreset` with `INCOMPATIBLE`, and preserve their cloned `stateRef` untouched on `duplicateTrack`.
 *   - `buildCoreDependencyInventory` skips built-in `sas.simulacrum` while checking `Surge XT.vst3` against scan.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { dispatchCoreHostMethod } from '../core-host-methods';
import {
  _resetCoreHostingForTests,
  _resetCoreScanWaitForTests,
  _setCoreHostingEngineForTests,
  coreSlotSoundIdentity,
  coreTrackInstrumentKind,
  DEFAULT_SYNTH,
  playsDefaultSurge,
  SIMULACRUM_IDENTIFIER,
} from '../core-plugin-hosting';
import { buildCoreDependencyInventory } from '../core-project-dependencies';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreTrack } from '../core-document';
import { registerCorePanelDataPort } from '../core-panel-data-port';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeHostingCore, SYNTH_CLASS } from './fixtures/core-hosting-fake';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('real shared engine should not be called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

// Simulate a cold machine with ZERO installed VST3 plugins and an unsettled plugin scan!
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async () => undefined),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    peekByClassId: jest.fn(() => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set()),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
jest.mock('../core-first-scan', () => ({
  coreFirstScanPhase: () => 'pending',
  coreFirstScanInFlight: () => null, coreFirstScanStart: () => 1,
  coreFirstScanEndedWithin: async () => false,
}));

const PANEL = '@signalsandsorcery/synth-generator';

describe('Local Lab Simulacrum default hosting & Option A legacy Surge XT preservation', () => {
  let fake: FakeHostingCore;
  let panelData: Map<string, unknown>;

  const hostCall = <T = unknown>(method: string, args: unknown[] = []): Promise<T> =>
    dispatchCoreHostMethod(
      { pluginId: PANEL, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID },
      method,
      args,
    ) as Promise<T>;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    fake = new FakeHostingCore();
    fake.scanIndex.clear(); // Zero VST3 plugins installed!
    // Own IDS.lead (which starts with converted `VST3-Surge XT-4e479fad-190e4fbd` in the S3 fixture!)
    const lead = fake.track(IDS.lead)!;
    lead.track.meta = { 'app.owner': PANEL };
    ((lead.track.chain as Array<Record<string, unknown>>)[0]!).stateRef =
      'plugin-state/1111111111111111111111111111111111111111111111111111111111111111.bin';

    panelData = new Map();
    registerCorePanelDataPort({
      get: async (_caller, scope, key) =>
        panelData.get(`${scope.kind === 'scene' ? scope.sceneId : 'proj'}:${key}`) ?? null,
      getAll: async () => ({}),
      set: async (_caller, scope, key, val) => {
        const k = `${scope.kind === 'scene' ? scope.sceneId : 'proj'}:${key}`;
        if (val === null || val === undefined) panelData.delete(k);
        else panelData.set(k, val);
      },
      delete: async (_caller, scope, key) => {
        panelData.delete(`${scope.kind === 'scene' ? scope.sceneId : 'proj'}:${key}`);
      },
    });

    installFakeCore(fake);
    _setCoreHostingEngineForTests(async () => fake);
  });

  afterEach(() => {
    uninstallFakeCore();
    registerCorePanelDataPort(null);
    _setCoreHostingEngineForTests(null);
    _resetCoreHostingForTests();
    _resetCoreScanWaitForTests();
    jest.restoreAllMocks();
  });

  it('creates new tracks with built-in Simulacrum immediately on a zero-VST3 machine and shuffles random + similar presets', async () => {
    expect(DEFAULT_SYNTH).toBe('Simulacrum');

    const created = await hostCall<{ id: string; instrumentPluginId: string | null; instrumentName: string | null }>(
      'createTrack',
      [{ name: 'Arcane Bass', role: 'bass', loadSynth: true }],
    );
    expect(created.instrumentPluginId).toBeNull();
    expect(created.instrumentName).toBeNull();

    const doc = activeCoreDocument()!.doc;
    const track = findCoreTrack(doc.project, created.id)!.track;
    expect(track.chain[0]?.fields.identifier).toBe(SIMULACRUM_IDENTIFIER);
    expect(playsDefaultSurge(track)).toBe(false);
    expect(await coreTrackInstrumentKind(created.id)).toEqual({ kind: 'simulacrum' });
    expect(await hostCall('getTrackInstrument', [created.id])).toBeNull();
    expect(await coreSlotSoundIdentity(doc, track, track.chain[0]!)).toEqual({
      role: 'instrument',
      instrumentId: 'internal:simulacrum',
    });

    // Random shuffle selects from unsplit `Basses` category and applies raw PatchSpec JSON
    const shuffled1 = await hostCall<{ presetName: string; presetCategory: string }>('shufflePreset', [created.id]);
    expect(shuffled1.presetCategory).toBe('Basses');
    expect(shuffled1.presetName).toMatch(/\(Basses\)$/);
    const presetId1 = panelData.get(`${IDS.verse}:track:${created.id}:presetId`) as string;
    expect(presetId1).toMatch(/^simulacrum:sim_[0-9a-f]{16}$/);
    expect(panelData.get(`${IDS.verse}:track:${created.id}:similarAnchorPresetId`)).toBeUndefined();

    const raw1 = await hostCall<string>('getRawPluginState', [created.id, 0]);
    expect(Buffer.from(raw1, 'base64').toString('utf8')).toContain('"generator"');

    // Pinned-anchor Similar shuffle pins `presetId1` as the anchor across consecutive similar shuffles
    const simA = await hostCall<{ presetName: string; presetCategory: string }>('shufflePreset', [
      created.id,
      [shuffled1.presetName],
      { mode: 'similar' },
    ]);
    expect(simA.presetCategory).toBe('Basses');
    expect(simA.presetName).not.toBe(shuffled1.presetName);
    expect(panelData.get(`${IDS.verse}:track:${created.id}:similarAnchorPresetId`)).toBe(presetId1);

    const simB = await hostCall<{ presetName: string; presetCategory: string }>('shufflePreset', [
      created.id,
      [shuffled1.presetName, simA.presetName],
      { mode: 'similar' },
    ]);
    expect(simB.presetName).not.toBe(simA.presetName);
    expect(panelData.get(`${IDS.verse}:track:${created.id}:similarAnchorPresetId`)).toBe(presetId1);

    // Duplicating a Simulacrum track shuffles a fresh preset onto the copy
    const copy = await hostCall<{ id: string; instrumentPluginId: string | null }>('duplicateTrack', [created.id]);
    expect(copy.instrumentPluginId).toBeNull();
    const copyPreset = panelData.get(`${IDS.verse}:track:${copy.id}:presetName`);
    expect(typeof copyPreset).toBe('string');
    expect(copyPreset).not.toBe(simB.presetName);
  });

  it('Option A: preserves saved Surge XT.vst3 tracks, refuses shufflePreset on them, and keeps their saved stateRef on duplicateTrack', async () => {
    const doc = activeCoreDocument()!.doc;
    const legacyLead = findCoreTrack(doc.project, IDS.lead)!.track;
    const legacySurgeId = String(legacyLead.chain[0]?.fields.identifier ?? '');
    expect(legacySurgeId).toMatch(/^VST3-Surge XT-/);
    expect(playsDefaultSurge(legacyLead)).toBe(true);
    expect(await coreTrackInstrumentKind(IDS.lead)).toEqual({ kind: 'other', name: 'Surge XT' });

    // On a zero-VST3 machine, `getTrackInstrument` reports external `Surge XT` (marked missing until installed)
    const instDesc = await hostCall<{ pluginId: string; name: string; missing?: boolean }>('getTrackInstrument', [
      IDS.lead,
    ]);
    expect(instDesc).toMatchObject({ pluginId: legacySurgeId, name: 'Surge XT', missing: true });

    // `shufflePreset` on a saved Surge XT.vst3 track refuses cleanly with INCOMPATIBLE
    await expect(hostCall('shufflePreset', [IDS.lead])).rejects.toMatchObject({
      code: 'INCOMPATIBLE',
    });

    // `duplicateTrack` on a saved Surge XT.vst3 track keeps its cloned SASP `stateRef` untouched (no shuffle!)
    const setRawBefore = fake.hostingOf('plugin.setRawState').length;
    const copied = await hostCall<{ id: string; instrumentPluginId: string | null; warnings: string[] }>(
      'duplicateTrack',
      [IDS.lead],
    );
    expect(copied.instrumentPluginId).toBe(legacySurgeId);
    expect(copied.warnings).toEqual([]);
    expect(fake.hostingOf('plugin.setRawState').length).toBe(setRawBefore);
    const copiedTrack = findCoreTrack(activeCoreDocument()!.doc.project, copied.id)!.track;
    expect(copiedTrack.chain[0]?.fields.identifier).toBe(legacySurgeId);
    expect(copiedTrack.chain[0]?.fields.stateRef).toBe(
      'plugin-state/1111111111111111111111111111111111111111111111111111111111111111.bin',
    );

    // Dependency inventory: skips built-in Simulacrum, reports Surge XT.vst3 against VST3 scan
    await hostCall('createTrack', [{ name: 'Sim Pad', role: 'pad', loadSynth: true }]);
    const inv = buildCoreDependencyInventory(activeCoreDocument()!.doc, {
      scan: { hits: new Map(), blacklistedBasenames: new Set(), incompatibleByName: new Map() },
      projectSamples: [],
      manifestAudio: null,
      panels: new Map(),
    });
    expect(inv.thirdPartyInstruments.some((d) => d.identifier === SIMULACRUM_IDENTIFIER)).toBe(false);
    expect(inv.thirdPartyInstruments.some((d) => d.name === 'Surge XT' && d.availability === 'not_installed')).toBe(
      true,
    );
  });
});
