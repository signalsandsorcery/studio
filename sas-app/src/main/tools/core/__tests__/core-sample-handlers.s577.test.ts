/**
 * @jest-environment node
 *
 * S-577 (Steve, D-475: "The end goal is EVERY UI feature should be able to be controlled via an API ... if you find
 * something you want to test and isn't exposed via an API please add it on demand"): the loops panel and the audio
 * panels on a core project through the registry (the HTTP / MCP / CLI door), each on the button's own path:
 *   - add_sample_track: the loops panel's fitSampleToScene, then its createSampleTrack, in the ACTIVE scene;
 *   - sample_preview / sample_preview_stop: the core's preview player;
 *   - sample_track_list / audio_track_list: the document; sample_track_delete: the owning panel's deleteSampleTrack;
 *   - track_place_audio_clip (core only): the owning panel's writeAudioClip.
 * The legacy handlers never run; the legacy engine and the music DB are never touched (D-452).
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
import { IntentLog } from '../../../services/intent-log';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { findCoreTrack } from '../../../services/core-document';
import { CORE_ONLY_TOOLS, CORE_ROUTED_DOC_FREE, CORE_ROUTED_READS, CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { CORE_SAMPLE_TOOL_HANDLERS, LOOPS_PLUGIN_ID } from '../core-sample-handlers';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../services/core-plugin-hosting';
import { _setCorePreviewEngineForTests, type CorePreviewEngine } from '../../../services/core-sample-tracks';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { FakeSampleCore } from '../../../services/__tests__/fixtures/core-sample-fake';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { coreSampleTools } from '../../core-sample-tools';

let fake: FakeSampleCore;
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
  mockSamples.set('smp-break', { id: 'smp-break', filename: 'break-loop.wav', filePath: loop, originalPath: null, bpm: 120, category: 'drums', tags: null, keyTonic: null, keyMode: null, durationSeconds: 2, fileSizeBytes: 4, createdAt: '2026-11-13 10:00:00' });
  mockFit.fail = false;
  mockInvokes.length = 0;
  previewCalls.length = 0;
  fake = new FakeSampleCore();
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
  _setCorePreviewEngineForTests(async () => preview);
  _resetCoreHostingForTests();
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  _setCorePreviewEngineForTests(null);
  registry.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('every S-577 tool is core-routed with its core handler; track_place_audio_clip is core-only', () => {
    for (const name of Object.keys(CORE_SAMPLE_TOOL_HANDLERS)) {
      expect([name, classifyToolForCore(name)]).toEqual([name, { core: 'native', route: 'core' }]);
      expect(CORE_TOOL_HANDLERS[name]).toBe(CORE_SAMPLE_TOOL_HANDLERS[name]);
    }
    expect(CORE_ONLY_TOOLS.has('track_place_audio_clip')).toBe(true);
    // D-688: remove_project_sample is core-only too (project samples exist on new-engine projects only)
    expect(coreSampleTools.map((t) => t.name)).toEqual(['track_place_audio_clip', 'remove_project_sample']);
    // the lists read, the preview writes nothing: they run on a read-only document too
    for (const n of ['sample_track_list', 'audio_track_list']) expect(CORE_ROUTED_READS.has(n)).toBe(true);
    for (const n of ['sample_preview', 'sample_preview_stop']) expect(CORE_ROUTED_DOC_FREE.has(n)).toBe(true);
    // S-577 AMEND (D-452 hold): the library import is refused in words on core
    expect(classifyToolForCore('import_samples')).toEqual({ core: 'native', route: 'core' });
  });
});

describe('add_sample_track', () => {
  it("runs the loops panel's fit then its create in the active scene: a sample track with one clip", async () => {
    const r = await run('add_sample_track', { sampleId: 'smp-break' });
    expect(r).toMatchObject({ success: true, changes: { sceneId: IDS.verse, sampleId: 'smp-break-fit', originalSampleId: 'smp-break', operation: 'fit' } });
    const id = (r.changes as { trackId: string }).trackId;
    const t = findCoreTrack(doc().project, id)!.track;
    expect(t.meta['app.owner']).toBe(LOOPS_PLUGIN_ID);
    expect(t.meta['app.sample']).toEqual({ sampleId: 'smp-break-fit', filename: 'fit_break-loop.wav' });
    expect(t.audioClips.length).toBe(1);
    expect(mockInvokes.map((c) => [c.pluginId, c.method, c.sceneId])).toEqual([
      [LOOPS_PLUGIN_ID, 'fitSampleToScene', IDS.verse],
      [LOOPS_PLUGIN_ID, 'createSampleTrack', IDS.verse],
    ]);
    const list = await run('sample_track_list', {});
    expect(list).toMatchObject({ success: true, changes: { sceneId: IDS.verse, tracks: [{ id, sampleId: 'smp-break-fit', pluginId: LOOPS_PLUGIN_ID, clips: [expect.objectContaining({ startFrames: 0 })] }] } });
  });

  it('by name; a failed fit places the sample as it is and says so', async () => {
    mockFit.fail = true;
    const r = await run('add_sample_track', { sampleName: 'break' });
    expect(r).toMatchObject({ success: true, changes: { sampleId: 'smp-break', operation: 'unfitted', warnings: [expect.stringMatching(/fit to the scene failed/)] } });
  });

  it('refuses before the panel is asked: no selector, an unknown sample', async () => {
    expect(await run('add_sample_track', {})).toMatchObject({ success: false, error: 'missing selector' });
    expect(await run('add_sample_track', { sampleId: 'nope' })).toMatchObject({ success: false, error: 'sample_not_found' });
    expect(mockInvokes).toEqual([]);
  });
});

describe('import_samples on core (S-871 P3a: into the project, never the v1 library)', () => {
  it('is no longer the library refusal; a missing path is refused before anything is sent (the flow: core-project-samples.p3a)', async () => {
    const r = await run('import_samples', { paths: [path.join(path.dirname(loop), 'no-such.wav')] });
    expect(r).toMatchObject({ success: false, message: expect.stringMatching(/^Path not found/) });
    expect(r.error).not.toBe('library_import_not_on_new_engine');
    expect(mockInvokes).toEqual([]);
  });
});

describe('sample_preview / sample_preview_stop', () => {
  it('previews a path through the core preview player and stops it', async () => {
    expect(await run('sample_preview', { path: loop })).toMatchObject({ success: true, changes: { filename: 'break-loop.wav', path: loop, quantized: false } });
    expect(previewCalls).toEqual(['stopAndReset', `load:${loop}`, 'play']);
    expect(await run('sample_preview_stop', {})).toMatchObject({ success: true });
    expect(previewCalls[previewCalls.length - 1]).toBe('stopAndReset');
    expect(fake.submits().length).toBe(0);
  });

  it('S-747: a database file is refused by name, with a non-retryable remediation', async () => {
    jest.spyOn(preview, 'previewLoadFile').mockResolvedValueOnce({ ok: true, data: { success: false, errorCode: 'DATABASE_FILE_REFUSED', errorMessage: 'REFUSED: a database file' } } as never);
    const r = await run('sample_preview', { path: loop });
    expect(r).toMatchObject({ success: false, message: 'That file is a database, not audio, so it was refused.', error: 'DATABASE_FILE_REFUSED' });
    expect(r.remediation).toMatchObject({ category: 'validation_failed', retryable: false, fix: expect.stringContaining('Choose an audio file') });
  });

  it('needs exactly one of sample / path, and an existing file', async () => {
    expect(await run('sample_preview', {})).toMatchObject({ success: false, error: 'need sample XOR path' });
    expect(await run('sample_preview', { path: path.join(dir, 'nope.wav') })).toMatchObject({ success: false, error: 'file not found' });
    expect(previewCalls).toEqual([]);
  });
});

describe('scene_activate (S-577, D-475: the Scenes list click)', () => {
  it('selects the scene on loop-a through the deck:setActiveScene path and re-reads the document; a bad selector sends nothing', async () => {
    mockActivations.length = 0;
    expect(classifyToolForCore('scene_activate')).toEqual({ core: 'native', route: 'core' });
    // s577-r1: the session change has no seq; the held document is re-read so the renderer's reload sees it
    const { peekCoreDocumentStore } = jest.requireActual('../../../services/core-document-runtime') as typeof import('../../../services/core-document-runtime');
    const resync = jest.spyOn(peekCoreDocumentStore()!, 'resync');
    const r = await run('scene_activate', { sceneId: IDS.chorus });
    expect(resync).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ success: true, changes: { activatedId: IDS.chorus, mutedCount: 0 } });
    expect(r.events?.map((e) => [e.type, (e.payload as { sceneId: string }).sceneId])).toEqual([['scene:activated', IDS.chorus]]);
    expect(mockActivations).toEqual([{ deckId: 'loop-a', contentId: IDS.chorus, byTool: true }]);
    expect(await run('scene_activate', {})).toMatchObject({ success: false, error: 'validation_failed' });
    expect(await run('scene_activate', { sceneId: 'no such scene anywhere' })).toMatchObject({ success: false });
    expect(mockActivations.length).toBe(1);
    expect(fake.submits().length).toBe(0);
  });

  it('S-921 (D-726): stopped it is now; while another scene plays it is queued until the end of that loop', async () => {
    const { getSceneQueueTracker } = jest.requireActual('../../../services/scene-queue-state') as typeof import('../../../services/scene-queue-state');
    const t = getSceneQueueTracker();
    t.reset();
    const stopped = await run('scene_activate', { sceneId: IDS.chorus });
    expect(stopped).toMatchObject({ success: true, changes: { switch: 'now', playingSceneId: null, queuedSceneId: null } });
    expect(stopped.message).toContain('now (the deck is stopped)');
    t.sceneActivated(IDS.verse);
    t.deckPlaying(true);
    const queued = await run('scene_activate', { sceneId: IDS.chorus });
    expect(queued).toMatchObject({ success: true, changes: { switch: 'queued', playingSceneId: IDS.verse, queuedSceneId: IDS.chorus } });
    expect(queued.message).toContain('queued until bar 1 of the next loop');
    // The playing scene's length is reported (the hand-over waits for it), not only the target's.
    expect(typeof (queued.changes as { playingSceneBars: unknown }).playingSceneBars).toBe('number');
    t.reset();
  });
});

describe('track_place_audio_clip, audio_track_list, sample_track_delete', () => {
  it("runs the owning panel's writeAudioClip; the track then lists as an audio track", async () => {
    const created = (await run('add_sample_track', { sampleId: 'smp-break' })).changes as { trackId: string };
    mockInvokes.length = 0;
    const r = await run('track_place_audio_clip', { trackId: created.trackId, filePath: take, position: 2 });
    expect(r).toMatchObject({ success: true, changes: { trackId: created.trackId, filePath: take, position: 2, clips: [expect.objectContaining({ startFrames: 2 * 44_100 })] } });
    // no scene is passed to the invoke chain (an edit never repoints the panels)
    expect(mockInvokes).toEqual([{ pluginId: LOOPS_PLUGIN_ID, method: 'writeAudioClip', sceneId: undefined, args: [created.trackId, take, 2] }]);
    // a sample track is a sample track still (its library sample is kept), not an audio track
    expect(await run('audio_track_list', {})).toMatchObject({ success: true, changes: { audioTracks: [] } });
    expect(await run('track_place_audio_clip', { trackId: created.trackId, filePath: take, position: -1 })).toMatchObject({ success: false, error: 'bad_position' });
  });

  it('a track no panel owns is refused; sample_track_delete runs the owner\'s delete', async () => {
    const unowned = doc().project.decks[0]!.scenes[0]!.tracks.find((t) => t.meta['app.owner'] === undefined);
    if (unowned) expect(await run('track_place_audio_clip', { trackId: unowned.id, filePath: take })).toMatchObject({ success: false, error: 'no_owning_panel' });
    const created = (await run('add_sample_track', { sampleId: 'smp-break' })).changes as { trackId: string };
    mockInvokes.length = 0;
    expect(await run('sample_track_delete', { trackId: created.trackId })).toMatchObject({ success: true, changes: { trackId: created.trackId } });
    expect(mockInvokes.map((c) => c.method)).toEqual(['deleteSampleTrack']);
    expect(findCoreTrack(doc().project, created.trackId)).toBeNull();
  });
});
