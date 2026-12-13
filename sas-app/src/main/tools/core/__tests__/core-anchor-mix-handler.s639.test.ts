/**
 * @jest-environment node
 *
 * S-639 B4 (D-499): anchor_mix on a core project, through the registry: the anchor measured by the core's
 * scene.renderOnly (fader-neutral, no RMS, no limit; stubbed here), the same delta on every fader as ONE batch of
 * mix.setLevel in the call's plan group; a dry run writes nothing; a transition scene is refused. Never the music DB.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
const mockUserData: { dir: string } = { dir: '/nonexistent' };
jest.mock('../../../../shared/paths', () => {
  const actual = jest.requireActual('../../../../shared/paths') as Record<string, unknown>;
  return { ...actual, getConsistentUserDataPath: () => mockUserData.dir };
});
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), on: jest.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => mockUserData.dir, getVersion: () => '0.0.0-test', getName: () => 'sas-test', isPackaged: false, getAppPath: () => '/nonexistent' },
}));
/** The panel door: every host call the tools make, and what it answers (an Error: the host's refusal). */
const mockHost: { calls: Array<{ pluginId: string; method: string; args: unknown[] }>; groups: Array<string | undefined>; answer: (method: string, args: unknown[]) => unknown } = {
  calls: [],
  groups: [],
  answer: () => undefined,
};
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[]): Promise<unknown> => {
    mockHost.calls.push({ pluginId, method, args });
    // the D26 group the host's write would join (core-plugin-hosting.ts hostingWrite: the call's context when set)
    const { currentCoreWrite } = jest.requireActual('../../../services/core-write-context') as typeof import('../../../services/core-write-context');
    mockHost.groups.push(currentCoreWrite()?.group);
    const a = mockHost.answer(method, args);
    if (a instanceof Error) throw a;
    return a;
  },
}));
/** The core's scan list (plugin-scan-cache.ts): the name → id the C++ engine's load-by-name looked up. */
const mockScan: { fx: Array<{ pluginId: string; name: string; type: string }>; instruments: Array<{ pluginId: string; name: string }>; fail?: boolean } = { fx: [], instruments: [] };
const SCAN_FX = [{ pluginId: 'VST3-Warm Room-1a2b3c4d-5e6f7a8b', name: 'Warm Room', type: 'vst3' }];
jest.mock('../../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getAvailableFx: async (): Promise<Array<{ pluginId: string; name: string; type: string }>> => {
      if (mockScan.fail) throw new Error('scan cache unavailable');
      return mockScan.fx;
    },
    getInstrumentByName: async (n: string): Promise<{ pluginId: string; name: string } | undefined> => mockScan.instruments.find((i) => i.name.toLowerCase() === n.toLowerCase()),
  },
}));
const mockPreset: { byCategory: Record<string, string | null> } = { byCategory: {} };
jest.mock('../../rack-operations', () => ({
  getRandomPresetFromCategory: async (c: string): Promise<string | null> => mockPreset.byCategory[c] ?? null,
}));

import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { installFakeCore, uninstallFakeCore, FakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { _setCoreAnchorMixSeamsForTests, coreAnchorMixIpc } from '../core-anchor-mix-handler';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { findCoreTrack } from '../../../services/core-document';

type Json = Record<string, unknown>;
const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';

class OwnedFake extends FakeCore {
  own(trackId: string, pluginId: string): void {
    const t = this.track(trackId);
    if (!t) throw new Error(`no track ${trackId}`);
    (t.track as Json).meta = { 'app.owner': pluginId };
  }
}

const registry = ToolRegistry.getInstance();
const renders: Array<{ sceneId: string; options: Record<string, unknown> }> = [];
const mockPeak = { db: -20 };
let fakeCore: OwnedFake;
let dir: string;

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'agent' });

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's639-b1-'));
  mockUserData.dir = dir;
  const fake = new OwnedFake();
  fakeCore = fake;
  fake.own(IDS.lead, SYNTH);
  fake.own(IDS.bass, BASS);
  installFakeCore(fake);
  mockHost.calls = [];
  mockHost.groups = [];
  mockHost.answer = () => undefined;
  mockPreset.byCategory = {};
  mockScan.fx = [...SCAN_FX];
  mockScan.instruments = [];
  mockScan.fail = false;
  registerTools();
  renders.length = 0;
  _setCoreAnchorMixSeamsForTests({
    engine: async () => ({ sceneRenderOnly: async (sceneId: string, options: Record<string, unknown>) => { renders.push({ sceneId, options }); return { ok: true, data: { success: true, peakDb: mockPeak.db } }; } }),
    sampleRate: async () => 48_000,
    withRenderLock: <T,>(fn: () => Promise<T>): Promise<T> => fn(),
  });
});

afterEach(() => {
  _setCoreAnchorMixSeamsForTests(null);
  uninstallFakeCore();
  registry.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('anchor_mix on a core project', () => {
  it('is routed; measures the anchor fader-neutral on the core and moves every fader by ONE delta in one batch', async () => {
    expect(classifyToolForCore('anchor_mix')).toEqual({ core: 'native', route: 'core' });
    const before = new Map(activeCoreDocument()!.doc.project.decks[0]!.scenes.find((s) => s.id === IDS.verse)!.tracks.map((t) => [t.id, t.levelDb]));
    const n = fakeCore.submits().length;
    const r = await run('anchor_mix', { targetPeakDb: -24, track: IDS.bass });
    expect(r.success).toBe(true);
    expect(renders).toHaveLength(1);
    expect(renders[0]).toEqual({ sceneId: IDS.verse, options: expect.objectContaining({ trackIds: [IDS.bass], neutralizeVolume: true, neutralizePan: false, normaliseByRMS: false, peakLimitEnabled: false, sampleRate: 48_000 }) });
    const c = r.changes as { deltaDb: number; anchor: { trackId: string; measuredPeakDb: number }; tracks: Array<{ trackId: string; fromDb: number; toDb: number }> };
    // the measured peak the reply names is the effective one: the raw -20 plus the anchor's -6 dB fader (no bus)
    expect(c.anchor).toMatchObject({ trackId: IDS.bass, measuredPeakDb: -26, faderDb: expect.any(Number) });
    expect(c.tracks.length).toBeGreaterThan(1);
    for (const t of c.tracks) expect(t.toDb - t.fromDb).toBeCloseTo(c.deltaDb, 1);
    // the document moved, every track by the same delta
    for (const t of c.tracks) expect(findCoreTrack(activeCoreDocument()!.doc.project, t.trackId)!.track.levelDb).toBeCloseTo(t.toDb, 4);
    expect(before.size).toBeGreaterThan(0);
    const sent = fakeCore.submits().slice(n);
    expect(sent).toHaveLength(1); // ONE write: one undo step, all or nothing
    expect(String(sent[0]!.command)).toBe('intent.batch');
    expect(String(sent[0]!.group)).toMatch(/^plan:/);
  });

  it('a dry run measures and writes nothing; with no anchor named the kick is picked; a silent anchor and a bad target are refused', async () => {
    const n = fakeCore.submits().length;
    const dry = await run('anchor_mix', { targetPeakDb: -10, track: IDS.bass, dryRun: true });
    expect(dry).toMatchObject({ success: true, changes: { dryRun: true } });
    expect(fakeCore.submits().length).toBe(n);
    // no anchor named: the scene's kick is picked, as the legacy picks it (a dry run: nothing moves)
    expect(await run('anchor_mix', { targetPeakDb: -8, dryRun: true })).toMatchObject({ success: true, changes: { anchor: { track: 'Drums' }, dryRun: true } });
    mockPeak.db = -120;
    expect(await run('anchor_mix', { targetPeakDb: -8, track: IDS.bass })).toMatchObject({ success: false, message: expect.stringMatching(/renders silent/) });
    mockPeak.db = -20;
    expect(await run('anchor_mix', { targetPeakDb: 3 })).toMatchObject({ success: false, message: 'Invalid target peak' });
    expect(fakeCore.submits().length).toBe(n);
  });

  it('B4 NIT: a fader at the core floor (-60 dB) is fader-off (dbToSlider(-60) is 0) and is not moved', async () => {
    const { dbToSlider } = await import('../../../../shared/utils/volume-conversion');
    expect(dbToSlider(-60)).toBe(0);
    await fakeCore.coreIntentSubmit({ command: 'mix.setLevel', params: { strip: IDS.lead, levelDb: -60 }, actor: 'app' });
    const { peekCoreDocumentStore } = await import('../../../services/core-document-runtime');
    await peekCoreDocumentStore()?.resync();
    const r = await run('anchor_mix', { targetPeakDb: -24, track: IDS.bass, dryRun: true });
    const c = r.changes as { tracks: Array<{ trackId: string }>; skipped: Array<{ track: string; reason: string }> };
    expect(c.tracks.map((t) => t.trackId)).not.toContain(IDS.lead);
    expect(c.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'fader-off' })]));
  });
});

describe('J17: the Anchor Mix modal (anchorMix:plan / anchorMix:apply) on a core project is the same core body', () => {
  it('the measure answers the full plan and writes nothing; the apply moves every fader in ONE batch and names the moves', async () => {
    const n = fakeCore.submits().length;
    const plan = await coreAnchorMixIpc({ targetPeakDb: -24, anchorTrackId: IDS.bass }, true);
    expect(plan.events).toEqual([]);
    expect(plan.reply).toMatchObject({ success: true, plan: { sceneId: IDS.verse, anchor: { trackDbId: IDS.bass, effectivePeakDb: -26 } } });
    expect(plan.reply.moved).toBeUndefined();
    expect(fakeCore.submits().length).toBe(n);
    const applied = await coreAnchorMixIpc({ targetPeakDb: -24, anchorTrackId: IDS.bass }, false);
    expect(applied.reply.success).toBe(true);
    expect(applied.reply.failed).toEqual([]);
    const tracks = applied.reply.plan!.tracks;
    expect(applied.reply.moved).toEqual(tracks.map((t) => t.name));
    expect(applied.events.map((e) => e.type)).toEqual(tracks.map(() => 'track:volume-changed'));
    for (const t of tracks) expect(findCoreTrack(activeCoreDocument()!.doc.project, t.engineTrackId)!.track.levelDb).toBeCloseTo(t.toDb, 4);
    expect(fakeCore.submits().length).toBe(n + 1);
  });

  it("a refusal answers the core body's words (the modal shows error); an unknown anchor id is the legacy anchor_not_found", async () => {
    const bad = await coreAnchorMixIpc({ targetPeakDb: 3 }, false);
    expect(bad.reply).toMatchObject({ success: false, error: expect.stringMatching(/^Invalid target peak: targetPeakDb must be/) });
    const ghost = await coreAnchorMixIpc({ targetPeakDb: -8, anchorTrackId: 'no-such-track' }, true);
    expect(ghost.reply).toMatchObject({ success: false, error: expect.stringMatching(/anchor track is not in this scene/) });
  });
});
