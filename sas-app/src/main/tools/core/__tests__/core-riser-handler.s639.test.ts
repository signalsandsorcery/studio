/**
 * @jest-environment node
 *
 * S-639 B4 (D-499): dsl_place_riser on a core project, through the registry and the loops panel's REAL core host
 * handlers (the fake core answers the wire): createSampleTrack (the clip at the scene start), then
 * setAudioOffsetSamples (the clip moved so it ENDS at the scene end or at the start of endAtBar), one plan group.
 * The library is read only; never the music DB or the legacy engine.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async () => undefined),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set()),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
/** The core deck wire's scene selection (core-deck-play.ts), recorded: scene_activate runs it. */
const mockActivations: Array<{ deckId: string; contentId: string }> = [];
jest.mock('../../../services/core-deck-play', () => ({
  coreDeckSetActiveScene: async (req: { deckId: string; contentId: string }) => {
    mockActivations.push(req);
    return { success: true, sceneId: req.contentId, deferTrackLoading: false };
  },
}));
/** The machine's sample library (read only here; the fit's copy is answered by the invoke mock). */
const mockSamples = new Map<string, Record<string, unknown>>();
jest.mock('../../../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({
    getSampleById: (id: string) => mockSamples.get(id) ?? null,
    getSampleByFilePath: (p: string) => [...mockSamples.values()].find((s) => s.filePath === p) ?? null,
    getAllSamples: () => [...mockSamples.values()],
    getFilteredSamples: (f: { searchQuery?: string }) => [...mockSamples.values()].filter((s) => String(s.filename).includes(f.searchQuery ?? '')),
  }),
}));
/** Every invoke's (pluginId, method, sceneId); the as-is fit answers a fitted copy (the library operation). */
const mockInvokes: Array<{ pluginId: string; method: string; sceneId: string | null | undefined; args: unknown[] }> = [];
const mockFit: { fail: boolean } = { fail: false };
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: string | null | undefined): Promise<unknown> => {
    mockInvokes.push({ pluginId, method, sceneId, args });
    if (method === 'fitSampleToScene') {
      if (mockFit.fail) throw new Error('the fit failed (fake)');
      const src = mockSamples.get(String(args[0]));
      const fitted = { ...src, id: `${String(args[0])}-fit`, filename: `fit_${String(src?.filename)}` };
      mockSamples.set(String(fitted.id), fitted);
      return fitted;
    }
    const { dispatchCoreHostMethod } = jest.requireActual('../../../services/core-host-methods') as typeof import('../../../services/core-host-methods');
    const { PROJECT_REF_ID, IDS: ids } = jest.requireActual('../../../services/__tests__/fixtures/core-s3-transcripts') as typeof import('../../../services/__tests__/fixtures/core-s3-transcripts');
    const p = dispatchCoreHostMethod({ pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : ids.verse, projectRef: PROJECT_REF_ID }, method, args);
    if (p !== null) return p;
    throw new Error(`as-is host method ${method} is not served in this test`);
  },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { findSampleBySelector } from '../../lib/prerequisites';
import { IntentLog } from '../../../services/intent-log';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { findCoreTrack } from '../../../services/core-document';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { CORE_RISER_TOOL_HANDLERS } from '../core-riser-handler';
import { LOOPS_PLUGIN_ID } from '../core-sample-handlers';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../services/core-plugin-hosting';
import { _setCorePreviewEngineForTests, type CorePreviewEngine } from '../../../services/core-sample-tracks';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { FakeClipEditCore, FakePanelDataPort } from '../../../services/__tests__/fixtures/core-clip-edit-fake';
import { registerCorePanelDataPort } from '../../../services/core-panel-data-port';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';

let fake: FakeClipEditCore;
let dir: string;
let loop: string;
let take: string;
const registry = ToolRegistry.getInstance();
const previewCalls: string[] = [];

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

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const doc = () => activeCoreDocument()!.doc;

const preview: CorePreviewEngine = {
  previewStopAndReset: async () => {
    previewCalls.push('stopAndReset');
    return { ok: true, data: { success: true } };
  },
  previewLoadFile: async (p: string) => {
    previewCalls.push(`load:${p}`);
    return { ok: true, data: { success: true, durationSeconds: 1 } };
  },
  previewPlay: async () => {
    previewCalls.push('play');
    return { ok: true, data: { success: true } };
  },
  deckGetState: async () => ({ ok: false, error: 'not playing (fake)' }),
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's577-tools-'));
  loop = path.join(dir, 'break-loop.wav');
  take = path.join(dir, 'take.wav');
  fs.writeFileSync(loop, 'RIFF');
  fs.writeFileSync(take, 'RIFF');
  mockSamples.clear();
  mockSamples.set('smp-riser', { id: 'smp-riser', filename: 'white-noise-riser.wav', filePath: loop, originalPath: null, bpm: null, category: 'fx', tags: ['riser', 'uplifter'], keyTonic: null, keyMode: null, durationSeconds: 1, fileSizeBytes: 4, createdAt: '2026-11-13 10:00:00' });
  mockFit.fail = false;
  mockInvokes.length = 0;
  previewCalls.length = 0;
  fake = new FakeClipEditCore();
  installFakeCore(fake);
  registerCorePanelDataPort(new FakePanelDataPort());
  _setCoreHostingEngineForTests(async () => fake);
  _setCorePreviewEngineForTests(async () => preview);
  _resetCoreHostingForTests();
});

afterEach(() => {
  uninstallFakeCore();
  registerCorePanelDataPort(null);
  _setCoreHostingEngineForTests(null);
  _setCorePreviewEngineForTests(null);
  registry.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('dsl_place_riser on a core project', () => {
  it('is routed to its core handler', () => {
    expect(classifyToolForCore('dsl_place_riser')).toEqual({ core: 'native', route: 'core' });
    expect(CORE_TOOL_HANDLERS.dsl_place_riser).toBe(CORE_RISER_TOOL_HANDLERS.dsl_place_riser);
  });

  it('the loops panel makes the track; the clip ENDS at the scene end; one undo step', async () => {
    const scene = doc().project.decks[0]!.scenes.find((s) => s.id === IDS.verse)!;
    const bpm = doc().project.tempo;
    const loopSeconds = scene.lengthBars * ((scene.meter.num * 4) / scene.meter.den) * (60 / bpm);
    const n = fake.submits().length;
    const r = await run('dsl_place_riser', {});
    expect(r).toMatchObject({ success: true, changes: { trackName: 'Riser', sample: 'white-noise-riser.wav', role: 'riser', endsAt: 'the scene end' } });
    const c = r.changes as { trackId: string; startSeconds: number; endsAtSeconds: number };
    expect(c.endsAtSeconds).toBeCloseTo(loopSeconds, 6);
    expect(c.startSeconds).toBeCloseTo(loopSeconds - 1, 6); // the fake's clip: one second at 44.1 kHz
    const t = findCoreTrack(doc().project, c.trackId)!.track;
    expect(t.meta['app.owner']).toBe(LOOPS_PLUGIN_ID);
    expect(t.audioClips[0]!.startFrames).toBe(Math.round((loopSeconds - 1) * 44_100));
    expect(mockInvokes.map((x) => [x.pluginId, x.method])).toEqual([
      [LOOPS_PLUGIN_ID, 'createSampleTrack'],
      [LOOPS_PLUGIN_ID, 'setAudioOffsetSamples'],
    ]);
    const groups = fake.submits().slice(n).map((s) => s.group);
    expect(groups[0]).toMatch(/^plan:/);
    expect(new Set(groups).size).toBe(1);
  });

  it('endAtBar=1 lands an impact at the top (no move); beyond the scene is refused before any write', async () => {
    const r = await run('dsl_place_riser', { role: 'impact', endAtBar: 1, description: 'riser' });
    expect(r).toMatchObject({ success: true, changes: { role: 'impact', startSeconds: 0, endsAtSeconds: 0, endsAt: 'the start of bar 1' } });
    expect(mockInvokes.map((x) => x.method)).toEqual(['createSampleTrack']);
    mockInvokes.length = 0;
    const far = await run('dsl_place_riser', { endAtBar: 999 });
    expect(far).toMatchObject({ success: false, message: 'endAtBar is beyond the scene' });
    expect(mockInvokes).toEqual([]);
  });

  it('a file imported into the project is found by its name, as one of the library is', async () => {
    const imported = [{ id: 'core-sample:one', filename: 'old door slam.wav', category: null, bpm: null, keyTonic: null, keyMode: null, tags: null }];
    expect(await findSampleBySelector('door slam', 'dsl_place_riser', { category: 'fx' }, imported)).toMatchObject({ ok: true, sampleId: 'core-sample:one' });
    expect(await findSampleBySelector('white noise riser', 'dsl_place_riser', { category: 'fx' }, imported)).toMatchObject({ ok: true, sampleId: 'smp-riser' });
  });
});
