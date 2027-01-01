/**
 * @jest-environment node
 *
 * S-522 (D-403 parity first): the arrangement transport, D9 stems, the render job, the test tone and the output pair
 * on projects of the Rust core (sas-engine-core `parity-1` 01e82e6 + `parity-2` 3e6c031), against the S4 fake core
 * (the document) and the S-522 fake transport (the core's arrangement/render/output wire). No engine, no DB.
 */
import { openWav, WavReader } from '../arranger/wav-stream';
import { writeFloatWavSync } from '../arranger/__tests__/stempack-fixtures';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const ipcHandlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>): void => {
      ipcHandlers.set(channel, handler);
    },
    on: (): void => undefined,
    removeHandler: (): void => undefined,
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { everySceneOnce, FakeCoreTransport, PAIR } from './fixtures/core-s522-fake-transport';
import { IDS } from './fixtures/core-s3-transcripts';
import { _resetAheadForTests, noteLayerSeconds } from '../core-arrangement-ahead';
import { activeCoreDocument } from '../core-document-runtime';
import { _resetCorePaneForTests, _setCorePaneBroadcastForTests } from '../core-arrangement-pane';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests, arrangementListing } from '../core-arrangement-doc';
import {
  _setCoreTransportBroadcastForTests,
  _setCoreTransportEngineForTests,
  CORE_STEM_RECIPE,
  coreStemCounts,
  cueCoreArrangement,
  layersNeedingStems,
  renderCoreStems,
  _resetCoreSessionStemsForTests,
  parseCoreArrangementState,
  splitTrackKey,
} from '../core-arrangement-transport';
import { CORE_TRANSPORT_TOOL_HANDLERS, ensureCoreStems, startCoreArrangementStems, _setCoreExportMasteringForTests } from '../../tools/core/core-transport-handlers';
import type { MasterArgs, MasterReport } from '../arranger/audio-tool-master';
import { CORE_TOOL_HANDLERS } from '../../tools/core/core-tool-handlers';
import { CORE_ROUTED_DOC_FREE, CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tools/tool-core-classification';
import { runCoreRouted } from '../core-routed-call';
import { coreIpcPlay, coreIpcPosition, coreIpcSeek, coreIpcSetLoop, coreIpcStop, coreIpcLevelStreaming } from '../core-arrangement-ipc';
import { CORE_AWARE_IPC_CHANNELS, coreIpcRefusal } from '../project-write-gate';
import { setCurrentCoreProject, getCurrentCoreProject } from '../core-project-state';
import { JobManager } from '../job-manager';
import { wait_for_job } from '../../tools/job-tools';

const ARR = '77777777-7777-4777-8777-777777777777';
const H = CORE_TRANSPORT_TOOL_HANDLERS;
const passLock = <T,>(fn: () => Promise<T>): Promise<T> => fn();

let fake: FakeCoreTransport;
let core: FakeCore;

/** J10: the audio tool's master and convert, as seams (the args each call got; the master writes its output). */
const mastered: MasterArgs[] = [];
const resampledTo: number[] = [];
let masterFails: string | null = null;
function fakeReport(a: MasterArgs): MasterReport {
  const side = (p: string, lufs: number) => ({ path: p, integratedLufs: lufs, lra: 4, truePeakDbtp: -1.2, samplePeakDbfs: -1.5, plrDb: 10, durationS: 8, sampleRate: 48000, channels: 2, bitDepth: a.bitDepth, sampleFormat: 'pcm' as const });
  return {
    elapsedMs: 5,
    input: side(a.input, -20),
    output: side(a.output, a.targetLufs),
    applied: { targetLufs: a.targetLufs, ceilingDbtp: a.ceilingDbtp, preGainDb: 6, trimDb: 0, maxGainReductionDb: 1, meanGainReductionDb: 0.2, limitingTimePct: 1, iterations: 1, oversampling: 4, dither: 'tpdf', seed: 1, releaseMode: 'auto', releaseMs: null, lookaheadMs: null },
    warnings: [{ code: 'NOTE', message: 'synthetic master' }],
  };
}
function installMastering(): void {
  mastered.length = 0;
  resampledTo.length = 0;
  masterFails = null;
  _setCoreExportMasteringForTests({
    tool: async () => ({ command: '/fake/sas-audio-tool' }),
    master: async (_tool, a) => {
      mastered.push(a);
      if (masterFails) throw new Error(masterFails);
      expect(fs.existsSync(a.input)).toBe(true);
      fs.writeFileSync(a.output, 'mastered');
      return fakeReport(a);
    },
    resample: async (_tool, _input, output, rate) => {
      resampledTo.push(rate);
      fs.writeFileSync(output, 'resampled');
    },
  });
}

function docNow(): ReturnType<typeof activeCoreDocument> {
  return activeCoreDocument();
}

function layerCount(): number {
  const d = docNow();
  if (!d) return 0;
  return d.doc.project.decks.reduce((n, deck) => n + deck.scenes.reduce((m, s) => m + s.tracks.length, 0), 0);
}

async function job(id: unknown): Promise<{ status: string; result?: unknown; error?: string }> {
  const end = Date.now() + 5000;
  for (;;) {
    const j = JobManager.getInstance().getJob(String(id));
    if (j && (j.status === 'completed' || j.status === 'failed')) return j;
    if (Date.now() > end) throw new Error(`job ${String(id)} did not finish`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  core = installFakeCore(new FakeCore());
  _setCoreArrangementListingForTests(() => [arrangementListing(ARR)]);
  _setCoreArrangementClientForTests(everySceneOnce);
  fake = new FakeCoreTransport(() => docNow()?.doc ?? null);
  fake.arrangements.add(ARR);
  _setCoreTransportEngineForTests(fake);
  installMastering();
});

afterEach(() => {
  _resetAheadForTests();
  _setCoreExportMasteringForTests(null);
  _setCoreTransportEngineForTests(null);
  _setCoreArrangementListingForTests(null);
  _setCoreArrangementClientForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------

describe('S-522 classification', () => {
  const routed = ['arrangement_play', 'arrangement_stop', 'arrangement_status', 'arrangement_seek', 'arrangement_get_loop', 'arrangement_set_loop', 'arrangement_loop_instance', 'arrangement_export', 'arrangement_export_cancel', 'audio_test_tone', 'audio_list_devices', 'audio_get_current_device', 'audio_set_output_device', 'track_set_output'];

  it.each(routed)('%s is routed to its core handler', (name) => {
    expect(classifyToolForCore(name)).toEqual({ core: 'native', route: 'core' });
    expect(CORE_ROUTED_TOOLS).toContain(name);
    expect(typeof CORE_TOOL_HANDLERS[name]).toBe('function');
  });

  it('the playback and output tools run on a read-only document; start and export (which register stems) do not', () => {
    for (const n of CORE_ROUTED_DOC_FREE) expect(CORE_ROUTED_TOOLS).toContain(n);
    expect(CORE_ROUTED_DOC_FREE.has('arrangement_play')).toBe(true);
    expect(CORE_ROUTED_DOC_FREE.has('arrangement_start')).toBe(false);
    expect(CORE_ROUTED_DOC_FREE.has('arrangement_export')).toBe(false);
  });

  it('cloud push and sync stay unsupported; the input-device read is now native', () => {
    for (const n of ['arranger_push', 'arrangement_sync']) { // J3 (S-871): transition_add_fade is core-routed now; // Trial 1 r3: deck_play is core-routed now; S-642: deck_load_scene too; S-651: clip_launcher_set_enabled runs as-is
      expect(classifyToolForCore(n).core).toBe('unsupported');
    }
    expect(classifyToolForCore('audio_list_input_devices')).toEqual({ core: 'native', route: 'core' });
    expect(classifyToolForCore('arrangement_insert_instance')).toEqual({ core: 'native', route: 'core' });
  });
});

describe('getState as the app reads it', () => {
  it('splits planned keys; counts missing, stale and fresh', () => {
    expect(splitTrackKey('a|b')).toEqual({ sceneId: 'a', trackId: 'b' });
    expect(splitTrackKey('ab')).toBeNull();
    const s = parseCoreArrangementState({
      built: true,
      arrangementId: ARR,
      tracks: [
        { trackKey: 's|t1', busKey: 's|p', missingStem: false, stemFresh: true },
        { trackKey: 's|t2', busKey: null, missingStem: false, stemFresh: false },
        { trackKey: 'bad' },
      ],
      missingStems: [{ trackKey: 's|t3', stemPath: null, role: 'loop' }, { trackKey: 's|t3', stemPath: null, role: 'cold' }],
      loopRange: { startFrame: 0, endFrame: 10 },
    });
    expect(s.tracks.map((t) => [t.trackId, t.busKey])).toEqual([['t1', 's|p'], ['t2', null]]);
    expect(layersNeedingStems(s)).toEqual([
      { sceneId: 's', trackId: 't3', why: 'missing' },
      { sceneId: 's', trackId: 't2', why: 'stale' },
    ]);
    expect(coreStemCounts(s)).toEqual({ total: 3, fresh: 1, stale: 1, missing: 1, upToDate: false });
    expect(s.loopRange).toEqual({ startFrame: 0, endFrame: 10 });
  });

  it("reads the track a layer's placed treatments play on as that layer, never as one more stem to render", () => {
    const track = (trackKey: string, stemFresh: boolean) => ({ trackKey, busKey: null, missingStem: false, stemFresh });
    const s = parseCoreArrangementState({
      tracks: [track('s|kick', true), track('s|kick#treatments', false), track('s|hit#treatments', false), track('s|riser#treatments', false)],
      missingStems: [{ trackKey: 's|riser', stemPath: null }],
    });
    expect(s.tracks.map((t) => t.trackKey)).toEqual(['s|kick', 's|hit', 's|riser']);
    expect(layersNeedingStems(s)).toEqual([{ sceneId: 's', trackId: 'riser', why: 'missing' }]);
    expect(coreStemCounts(s)).toEqual({ total: 3, fresh: 2, stale: 0, missing: 1, upToDate: false });

    // A hit whose sound was changed: named with its old stem, with or without a track of its own.
    const changed = (tracks: unknown[]) => parseCoreArrangementState({ tracks, missingStems: [{ trackKey: 's|hit', stemPath: 'stems/old.wav', role: 'loop' }] });
    for (const tracks of [[], [track('s|hit', false)], [track('s|hit#treatments', false)]]) {
      expect(layersNeedingStems(changed(tracks))).toEqual([{ sceneId: 's', trackId: 'hit', why: 'missing' }]);
      expect(coreStemCounts(changed(tracks))).toMatchObject({ total: 1, fresh: 0, upToDate: false });
    }
  });
});

describe('arrangement_start: the stems (D9 register), KI-8 closed', () => {
  it('cues, renders and registers every missing layer as its own render, then the arrangement has no missing stem', async () => {
    const d = docNow();
    if (!d) throw new Error('no doc');
    const t = { projectId: d.state.id, arrangementId: ARR, doc: d.doc };
    const r = await ensureCoreStems(t, undefined, passLock);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rendered).toBe(layerCount());
    expect(r.data.counts).toMatchObject({ total: layerCount(), fresh: layerCount(), missing: 0, upToDate: true });
    const renders = fake.calls.filter((c) => c.method === 'scene.renderOnly');
    expect(renders).toHaveLength(layerCount());
    for (const c of renders) {
      const reg = c.params.register as Record<string, unknown>;
      const opts = c.params.options as Record<string, unknown>;
      expect(reg).toEqual({ kind: 'stem', sceneId: c.params.sceneId, trackId: reg.trackId, recipe: CORE_STEM_RECIPE });
      expect(opts.trackIds).toEqual([reg.trackId]);
      expect(opts).toMatchObject({ normaliseByRMS: false, peakLimitEnabled: false, neutralizePan: true, neutralizeVolume: true, bitDepth: 32 });
    }
    // The cue is a setLoopRange naming the arrangement (no loop held: cleared).
    expect(fake.calls.find((c) => c.method === 'arrangement.setLoopRange')?.params).toEqual({ clear: true, arrangementId: ARR });
  });

  it('a second start renders nothing; a touched layer re-renders alone', async () => {
    const d = docNow();
    if (!d) throw new Error('no doc');
    const t = { projectId: d.state.id, arrangementId: ARR, doc: d.doc };
    await ensureCoreStems(t, undefined, passLock);
    fake.calls.length = 0;
    const again = await ensureCoreStems(t, undefined, passLock);
    expect(again.ok && again.data.rendered).toBe(0);
    expect(fake.methods()).not.toContain('scene.renderOnly');
    fake.touch(IDS.bass);
    fake.calls.length = 0;
    const one = await ensureCoreStems(t, undefined, passLock);
    expect(one.ok && one.data.rendered).toBe(1);
    expect(fake.calls.filter((c) => c.method === 'scene.renderOnly').map((c) => (c.params.register as { trackId: string }).trackId)).toEqual([IDS.bass]);
  });

  describe('a stem that was made without a plugin\'s last settings', () => {
    beforeEach(() => _resetCoreSessionStemsForTests());
    const notRead = [{ slotId: 'slot', code: 'pluginStateNotRead' }];
    const target = () => { const d = docNow()!; return { projectId: d.state.id, arrangementId: ARR, doc: d.doc }; };
    const made = async () => {
      fake.calls.length = 0;
      const r = await ensureCoreStems(target(), undefined, passLock);
      if (!r.ok) throw new Error(r.error);
      return {
        layers: fake.calls.filter((c) => c.method === 'scene.renderOnly').map((c) => (c.params.register as { trackId: string }).trackId),
        notices: r.data.pluginNotices.map((n) => n.code),
      };
    };

    it('is made again once the plugin has answered: the engine says its stem is out of date', async () => {
      fake.pluginNoticesOf.set(IDS.bass, notRead);
      expect((await made()).notices).toEqual(['pluginStateNotRead']);
      fake.pluginNoticesOf.clear();
      fake.touch(IDS.bass);
      expect(await made()).toEqual({ layers: [IDS.bass], notices: [] });
      expect(await made()).toEqual({ layers: [], notices: [] });
    });

    it('is made again, and told again, while the plugin has still not answered and the engine calls the stem fresh', async () => {
      fake.pluginNoticesOf.set(IDS.bass, notRead);
      await made();
      expect(await made()).toEqual({ layers: [IDS.bass], notices: ['pluginStateNotRead'] });
      fake.pluginNoticesOf.clear();
      expect(await made()).toEqual({ layers: [IDS.bass], notices: [] });
      expect(await made()).toEqual({ layers: [], notices: [] });
    });

    it('is made again by an export when the background made it, where nobody was told', async () => {
      await made();
      fake.pluginNoticesOf.set(IDS.bass, notRead);
      const { sceneId } = fake.calls.find((c) => (c.params.register as { trackId?: string } | undefined)?.trackId === IDS.bass)!.params as { sceneId: string };
      await renderCoreStems([{ sceneId, trackId: IDS.bass }], { projectId: target().projectId });
      expect(await made()).toEqual({ layers: [IDS.bass], notices: ['pluginStateNotRead'] });
    });

    it('a notice of another kind does not make a stem again', async () => {
      fake.pluginNoticesOf.set(IDS.bass, [{ slotId: 'slot', code: 'notInScanRecord' }]);
      await made();
      expect((await made()).layers).toEqual([]);
    });
  });

  it('a layer whose render fails is named in the warnings; the rest register', async () => {
    fake.failRenderOf = IDS.drums;
    const progress: number[] = [];
    const r = await startCoreArrangementStems(ARR, true, 3, (p) => progress.push(p));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const ch = r.data.changes as { stems: { missing: number; served: boolean }; warnings: string[]; created: boolean };
    expect(ch.created).toBe(true);
    expect(ch.stems).toMatchObject({ missing: 1, served: true });
    expect(ch.warnings).toEqual([expect.stringContaining(IDS.drums)]);
    expect(progress[progress.length - 1]).toBe(100);
  });

  it('keeps a loop the core already holds for the arrangement when it cues', async () => {
    await H.arrangement_set_loop({ whole: true });
    fake.calls.length = 0;
    const d = docNow();
    if (!d) throw new Error('no doc');
    await ensureCoreStems({ projectId: d.state.id, arrangementId: ARR, doc: d.doc }, undefined, passLock);
    expect(fake.calls.find((c) => c.method === 'arrangement.setLoopRange')?.params).toEqual({ startFrame: 0, endFrame: fake.lengthFrames(), arrangementId: ARR });
  });

  it('the tool answers an async job (the S-516 create first)', async () => {
    const { CORE_ARRANGEMENT_TOOL_HANDLERS } = await import('../../tools/core/core-arrangement-handlers');
    const r = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_start({});
    // The listing seam says the arrangement exists: nothing is inserted, the job renders the stems.
    expect(r.success).toBe(true);
    const id = (r as { jobId?: string; changes?: { jobId?: string } }).jobId ?? (r.changes as { jobId?: string } | undefined)?.jobId;
    expect(typeof id).toBe('string');
    const j = await job(id);
    expect(j.status).toBe('completed');
    expect(fake.methods()).toContain('scene.renderOnly');
  });
});

describe('the transport tools', () => {
  it('play renders what needs it, names the project\'s arrangement, and the page arranges; a layer that cannot be rendered is said', async () => {
    fake.failRenderOf = IDS.drums;
    const sent = jest.fn();
    _resetCorePaneForTests();
    _setCorePaneBroadcastForTests(sent);
    const r = await H.arrangement_play({});
    expect(r.success).toBe(true);
    expect(fake.methods().indexOf('scene.renderOnly')).toBeLessThan(fake.methods().indexOf('arrangement.play'));
    expect(fake.calls.find((c) => c.method === 'arrangement.play')?.params).toEqual({ arrangementId: ARR });
    expect(sent).toHaveBeenCalledWith('arrangement:mode-changed', { projectId: docNow()?.state.id, arrangeMode: true });
    _resetCorePaneForTests();
    expect(r.changes).toMatchObject({ playing: true, arrangementId: ARR });
    expect((r.changes as { warnings: string[] }).warnings[0]).toMatch(/ha(s|ve) no stem yet and (is|are) silent: arrangement_start renders them/);
    expect(r.events?.map((e) => e.type)).toEqual(['arrangement:transport']);
  });

  it('play after the stems: no warning; fromSeconds is sent; a bad one is refused before the wire', async () => {
    const d = docNow();
    if (!d) throw new Error('no doc');
    await ensureCoreStems({ projectId: d.state.id, arrangementId: ARR, doc: d.doc }, undefined, passLock);
    fake.calls.length = 0;
    const r = await H.arrangement_play({ fromSeconds: 1.5 });
    expect(r.success).toBe(true);
    expect(fake.methods()).not.toContain('scene.renderOnly');
    expect(fake.calls.find((c) => c.method === 'arrangement.play')?.params).toEqual({ fromSeconds: 1.5, arrangementId: ARR });
    expect((r.changes as Record<string, unknown>).warnings).toBeUndefined();
    const bad = await H.arrangement_play({ fromSeconds: -1 });
    expect(bad).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
  });

  it('the core\'s refusals in its words: a render lock (retry), the end (seek back), no arrangement (start)', async () => {
    fake.lockHolders = 1;
    const locked = await H.arrangement_play({});
    expect(locked).toMatchObject({ success: false, error: 'ARRANGEMENT_RENDER_LOCKED', message: 'A render lock is held; arrangement play is refused' });
    expect(locked.remediation?.category).toBe('render_in_progress');
    fake.lockHolders = 0;
    const atEnd = await H.arrangement_play({ fromSeconds: 1e6 });
    expect(atEnd).toMatchObject({ success: false, error: 'ARRANGEMENT_AT_END' });
    _setCoreArrangementListingForTests(() => []);
    const none = await H.arrangement_play({});
    expect(none).toMatchObject({ success: false, error: 'NO_ARRANGEMENT' });
    expect(none.remediation?.mcp).toEqual({ tool: 'arrangement_start', args: {} });
  });

  it('stop / returnToStart / leaveArrangeMode', async () => {
    await H.arrangement_play({ fromSeconds: 2 });
    const r = await H.arrangement_stop({ returnToStart: true, leaveArrangeMode: true });
    expect(r).toMatchObject({ success: true, changes: { playing: false, leftArrangeMode: true, positionSeconds: 0 } });
    expect(r.message).toBe('Stopped. Back to composing.');
    expect(fake.calls.find((c) => c.method === 'arrangement.stop')?.params).toEqual({ returnToStart: true });
  });

  it('seek cues the arrangement first when nothing is cued, then moves the playhead', async () => {
    const r = await H.arrangement_seek({ seconds: 3 });
    expect(r).toMatchObject({ success: true, changes: { positionSeconds: 3 } });
    expect(fake.methods()).toEqual(['arrangement.getState', 'arrangement.getState', 'arrangement.setLoopRange', 'arrangement.getState', 'arrangement.setPosition']);
    expect((await H.arrangement_seek({ seconds: -2 })).success).toBe(false);
  });

  it('the page is told of each loop that is set or cleared, by an agent too, and not of one that Play sets again or that is refused', async () => {
    const told: unknown[] = [];
    _setCoreTransportBroadcastForTests((channel, payload) => told.push([channel, payload]));
    try {
      const loops = () => told.map((one) => (one as [string, { type: string; loop?: unknown }])[1]).filter(({ type }) => type === 'loop-changed').map(({ loop }) => loop);
      expect((await H.arrangement_set_loop({ startBeat: 0, endBeat: 6 })).success).toBe(true);
      expect(loops()).toEqual([{ startBeat: 0, endBeat: 6 }]);
      await H.arrangement_play({});
      expect((await H.arrangement_set_loop({})).success).toBe(false);
      expect(loops()).toHaveLength(1);
      expect((await H.arrangement_set_loop({ enabled: false })).success).toBe(true);
      expect(loops().slice(1)).toEqual([null]);
    } finally {
      _setCoreTransportBroadcastForTests(null);
    }
  });

  it('the page is told once of each move: by an agent, by the page itself, and of a Stop that returns to the start; not of a refused one', async () => {
    const told: unknown[] = [];
    _setCoreTransportBroadcastForTests((channel, payload) => told.push([channel, payload]));
    try {
      await H.arrangement_seek({ seconds: 3 });
      await coreIpcSeek(1.5);
      const at = (positionSeconds: number) => ['arrangement:playback-event', { type: 'moved', positionSeconds }];
      expect(told).toEqual([at(3), at(1.5)]);
      await coreIpcStop(false);
      await H.arrangement_seek({ seconds: -2 });
      expect(told).toHaveLength(2);
      await coreIpcStop(true);
      expect(told.slice(2)).toEqual([at(0)]);
    } finally {
      _setCoreTransportBroadcastForTests(null);
    }
  });

  it('status: not cued, then cued with its stems and position', async () => {
    const before = await H.arrangement_status({});
    expect(before.changes).toMatchObject({ arrangeMode: false, playing: false, position: null, arrangement: { arrangementId: ARR } });
    await startCoreArrangementStems(ARR, false, 3, () => undefined);
    await H.arrangement_play({});
    const after = await H.arrangement_status({});
    expect(after.changes).toMatchObject({ arrangeMode: true, playing: true, stems: { total: layerCount(), missing: 0, upToDate: true } });
    expect((after.changes as { position: { seconds: number } }).position.seconds).toBe(0);
  });
});

describe('loops, in beats', () => {
  it('whole and a range from 0 loop; get_loop reads it back in beats', async () => {
    const whole = await H.arrangement_set_loop({ whole: true });
    expect(whole.success).toBe(true);
    expect(whole.changes).toMatchObject({ looping: true, wholeArrangement: true });
    const r = await H.arrangement_set_loop({ startBeat: 0, endBeat: 8 });
    expect(r.changes).toMatchObject({ loop: { startBeat: 0, endBeat: 8, enabled: true }, looping: true, wholeArrangement: false });
    const read = await H.arrangement_get_loop({});
    expect(read.changes).toMatchObject({ loop: { startBeat: 0, endBeat: 8 }, looping: true });
    expect((read.changes as { totalBeats: number }).totalBeats).toBeGreaterThan(8);
    const off = await H.arrangement_set_loop({ enabled: false });
    expect(off.changes).toMatchObject({ looping: false, loop: null });
  });

  it('an older core that refuses a loop starting later (UNSUPPORTED) is shown in its own words, no KI-9 claim (S-642)', async () => {
    const r = await H.arrangement_set_loop({ startBeat: 4, endBeat: 8 });
    expect(r).toMatchObject({ success: false, error: 'UNSUPPORTED' });
    expect(r.message).toBe('a loop range that starts after frame 0 is not played by the core yet (KI)');
    expect(r.remediation?.category).toBe('engine_feature_unavailable');
  });

  it('get_loop carries no KI-10 note (the core keeps the loop across a reopen since S-632)', async () => {
    await H.arrangement_set_loop({ whole: true });
    const read = await H.arrangement_get_loop({});
    expect(JSON.stringify(read.changes)).not.toMatch(/KI-10|reopen/);
  });

  it('KI-12 closed: a seek with a loop set rolls in on a core that seeks with rollIn; without a loop it is plain', async () => {
    fake.seekRollIn = true;
    await H.arrangement_seek({ seconds: 1 });
    expect(fake.calls.filter((c) => c.method === 'arrangement.setPosition').map((c) => c.params)).toEqual([{ seconds: 1 }]);
    await H.arrangement_set_loop({ startBeat: 0, endBeat: 8 });
    await H.arrangement_seek({ seconds: 2 });
    expect(fake.calls.filter((c) => c.method === 'arrangement.setPosition').map((c) => c.params).slice(-1)).toEqual([{ seconds: 2, rollIn: true }]);
    fake.seekRollIn = false;
    await H.arrangement_seek({ seconds: 3 });
    expect(fake.calls.filter((c) => c.method === 'arrangement.setPosition').map((c) => c.params).slice(-1)).toEqual([{ seconds: 3 }]);
  });

  it('a section by name is refused with the way to pick it; nothing given is refused', async () => {
    expect((await H.arrangement_loop_instance({ instance: 'the chorus' })).error).toBe('INVALID_PARAMS');
    expect((await H.arrangement_loop_instance({})).error).toBe('INVALID_PARAMS');
    expect((await H.arrangement_set_loop({})).error).toBe('INVALID_PARAMS');
    expect(fake.methods()).not.toContain('arrangement.setLoopRange');
  });
});

describe('the export on the core: the mix, the panel stems, the editable stems and the master (J10)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 's522-export-'));
    fake.onOutputWritten = (outputPath): void => {
      expect(path.resolve(outputPath).startsWith(path.resolve(dir) + path.sep)).toBe(true);
      writeFloatWavSync(outputPath, new Float32Array(2), 2, 48_000);
    };
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('renders stale stems, then one render job with the mix and a file per bus / unbussed layer; the master is made from the mix', async () => {
    const r = await H.arrangement_export({ path: dir, name: 'Song', stems: true });
    expect(r.success).toBe(true);
    const j = await job((r as { jobId?: string }).jobId ?? (r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('completed');
    const start = fake.calls.find((c) => c.method === 'arrangement.renderStart');
    const outputs = (start?.params.outputs ?? []) as Array<{ path: string; busKeys?: string[]; trackKeys?: string[] }>;
    expect(outputs[0].path).toMatch(/Song Mix\.wav$/);
    expect(outputs.length).toBeGreaterThan(1);
    for (const o of outputs.slice(1)) expect((o.busKeys?.length ?? 0) + (o.trackKeys?.length ?? 0)).toBe(1);
    expect(fake.methods().indexOf('scene.renderOnly')).toBeLessThan(fake.methods().indexOf('arrangement.renderStart'));
    const ch = (j.result as { changes?: Record<string, unknown> }).changes ?? (j.result as Record<string, unknown>);
    expect(ch.notDone).toEqual([]);
    // the default outputs are the mix and the master (streaming: -14 LUFS, -1 dBTP, 24-bit), made from the rendered mix
    expect(mastered).toEqual([expect.objectContaining({ input: outputs[0].path, targetLufs: -14, ceilingDbtp: -1, bitDepth: 24 })]);
    expect(mastered[0].output).toMatch(/Song Master \(Streaming -14 LUFS, 24-bit\)\.wav$/);
    const files = ch.files as Array<{ kind: string; path: string }>;
    expect(files.length).toBe(outputs.length + 1);
    expect(files.filter((f) => f.kind === 'master').map((f) => f.path)).toEqual([mastered[0].output]);
    expect(fs.existsSync(mastered[0].output)).toBe(true);
    expect(ch.master).toMatchObject({ preset: 'Streaming', resampled: null, targetLufs: -14, input: { lufsI: -20 }, output: { lufsI: -14, truePeakDbtp: -1.2, bitDepth: 24, sampleRate: 48000 }, gainReduction: { peakDb: 1, meanDb: 0.2 } });
    expect(ch.warnings).toEqual(expect.arrayContaining(['NOTE: synthetic master']));
  });

  it('a master alone renders the mix for it and removes the mix afterwards; a delivery rate resamples first', async () => {
    const r = await H.arrangement_export({ path: dir, name: 'Solo', outputs: ['master'], preset: 'loud', bitDepth: 16, sampleRate: 44100 });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('completed');
    const start = fake.calls.find((c) => c.method === 'arrangement.renderStart');
    const outputs = (start?.params.outputs ?? []) as Array<{ path: string }>;
    expect(outputs.map((o) => path.basename(o.path))).toEqual(['Solo Mix.wav']);
    expect(resampledTo).toEqual([44100]);
    expect(mastered).toEqual([expect.objectContaining({ targetLufs: -9, ceilingDbtp: -1, bitDepth: 16, input: expect.stringMatching(/\.mix-44100\.wav$/) })]);
    const ch = (j.result as { changes: Record<string, unknown> }).changes;
    const files = ch.files as Array<{ kind: string; path: string }>;
    expect(files.map((f) => f.kind)).toEqual(['master']);
    const folder = String(ch.folder);
    expect(fs.readdirSync(folder)).toEqual([path.basename(files[0].path)]);
    expect(ch.master).toMatchObject({ preset: 'Loud', resampled: { fromRate: expect.any(Number), toRate: 44100 } });
  });

  it('what is asked for and not made is named in words, when it starts and in the result; alone it is refused by name', async () => {
    const words = 'Not written, this export cannot make it yet: export.json with the score.';
    const r = await H.arrangement_export({ path: dir, name: 'Words', outputs: ['mix'], scoreNotes: true });
    expect(r).toMatchObject({ success: true, message: expect.stringContaining(words), changes: { notDone: ['score'] } });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect((j.result as { changes: Record<string, unknown> }).changes).toMatchObject({ notDone: ['score'], warnings: expect.arrayContaining([words]) });
    expect(await H.arrangement_export({ path: dir, outputs: ['lyrics'] })).toMatchObject({
      success: false, error: 'UNSUPPORTED', message: expect.stringContaining('cannot make it yet: lyrics.'),
    });
  });

  it('the automatic tail: rendered on, and every file cut where the mix is silent, never before the song ends', async () => {
    const lengthOf = async (params: Record<string, unknown>, heardFor: number): Promise<{ seconds: number; frames: number[]; asked: unknown }> => {
      fake.onOutputWritten = (outputPath: string): void => {
        const samples = new Float32Array(2 * 48_000 * 40);
        // The stems ring as long as the mix; far below the floor there is still something, as in a real reverb.
        samples.fill(1e-6).fill(0.1, 0, 2 * Math.round(48_000 * heardFor));
        writeFloatWavSync(outputPath, samples, 2, 48_000);
      };
      const r = await H.arrangement_export({ path: dir, name: 'Tail', outputs: ['mix', 'stems'], ...params });
      const done = await job((r.changes as { jobId?: string }).jobId);
      const ch = (done.result as { changes: { lengthSeconds: number; files: { path: string }[] } }).changes;
      const starts = fake.calls.filter((c) => c.method === 'arrangement.renderStart');
      return { seconds: ch.lengthSeconds, frames: [...new Set(ch.files.map((f) => openWav(f.path).frames))], asked: starts[starts.length - 1]!.params.tailSeconds };
    };
    const song = (await lengthOf({ tail: '0' }, 1)).seconds;
    expect(await lengthOf({}, song + 2)).toEqual({ seconds: song + 2, frames: [Math.round((song + 2) * 48_000)], asked: 10 });
    expect(await lengthOf({ tail: 'auto' }, 0.5)).toEqual({ seconds: song, frames: [Math.round(song * 48_000)], asked: 10 });
    expect(await lengthOf({ tail: '3' }, song)).toMatchObject({ seconds: song + 3, asked: 3 });
  }, 30_000);

  describe.each([['dry', 0], ['ringing', 4_895]])('a %s last layer', (_name, ring) => {
    /** One export, each file as long as the engine would write it. */
    const framesOf = async (params: Record<string, unknown>, heardSeconds?: number): Promise<{ frames: number[]; seconds: number; kinds: string[] }> => {
      fake.ringFrames = ring;
      fake.onOutputWritten = (outputPath: string): void => {
        const starts = fake.calls.filter((c) => c.method === 'arrangement.renderStart');
        const { endSeconds, tailSeconds } = starts[starts.length - 1]!.params as { endSeconds?: number; tailSeconds: number };
        const long = fake.lengthFrames() / 48_000;
        const samples = new Float32Array(2 * Math.round((Math.min(endSeconds ?? long, long) + tailSeconds) * 48_000));
        samples.fill(0.1, 0, 2 * Math.round(48_000 * (heardSeconds ?? long)));
        writeFloatWavSync(outputPath, samples, 2, 48_000);
      };
      const r = await H.arrangement_export({ path: dir, name: 'End', outputs: ['mix', 'stems', 'editableStems'], ...params });
      const ch = ((await job((r.changes as { jobId?: string }).jobId)).result as { changes: { lengthSeconds: number; files: { path: string; kind: string }[] } }).changes;
      return { frames: [...new Set(ch.files.map((f) => openWav(f.path).frames))], seconds: ch.lengthSeconds, kinds: [...new Set(ch.files.map((f) => f.kind))] };
    };

    it('a fixed tail counts from the end of the last section, in every file', async () => {
      const song = fake.songFrames();
      expect(await framesOf({ tail: '0' })).toEqual({ frames: [song], seconds: song / 48_000, kinds: ['mix', 'stem', 'editable'] });
      expect(await framesOf({ tail: '1.0' })).toMatchObject({ frames: [song + 48_000], seconds: song / 48_000 + 1 });
    }, 20_000);

    it('an engine that says where the song ends is believed', async () => {
      const song = (fake.saysSongFrames = fake.songFrames() - 24_000);
      expect(await framesOf({ tail: '0' })).toMatchObject({ frames: [song], seconds: song / 48_000 });
    }, 20_000);

    it('the automatic tail keeps the ring for as long as it is heard, and no less than the song', async () => {
      const song = fake.songFrames();
      expect(await framesOf({ tail: 'auto' })).toMatchObject({ frames: [song + ring] });
      expect(await framesOf({}, 0.5)).toMatchObject({ frames: [song], seconds: song / 48_000 });
    }, 20_000);

    it('the whole song loops to the end of its last section, and that is the length that is told', async () => {
      fake.ringFrames = ring;
      const song = fake.songFrames();
      const whole = await H.arrangement_set_loop({ whole: true });
      const beats = (whole.changes as { totalBeats: number }).totalBeats;
      expect(whole.changes).toMatchObject({ looping: true, wholeArrangement: true, loop: { startBeat: 0, endBeat: beats } });
      expect((await H.arrangement_get_loop({})).changes).toMatchObject({ wholeArrangement: true, totalBeats: beats });
      const last = (): unknown => fake.calls.filter((c) => c.method === 'arrangement.setLoopRange').slice(-1)[0]!.params;
      expect(last()).toMatchObject({ startFrame: 0, endFrame: song });
      await H.arrangement_set_loop({ startBeat: 0, endBeat: beats + 100 });
      expect(last()).toMatchObject({ startFrame: 0, endFrame: song });
      expect((await H.arrangement_status({})).changes).toMatchObject({ position: { lengthSeconds: song / 48_000 } });
      const started = await startCoreArrangementStems(ARR, false, 3, () => undefined);
      expect(started.ok && started.data.changes.lengthSeconds).toBe(song / 48_000);
    });
  });

  it('a sound that never ends fades at the limit of the automatic tail, all files alike; one that ends by itself is left alone', async () => {
    const lastHalfSecond = async (heardFor: (total: number) => number): Promise<Float32Array[]> => {
      fake.onOutputWritten = (outputPath: string): void => {
        const samples = new Float32Array(2 * Math.round(48_000 * total));
        samples.fill(0.5, 0, 2 * Math.round(48_000 * heardFor(total)));
        writeFloatWavSync(outputPath, samples, 2, 48_000);
      };
      const r = await H.arrangement_export({ path: dir, name: 'Drone', outputs: ['mix', 'stems'] });
      const ch = ((await job((r.changes as { jobId?: string }).jobId)).result as { changes: { files: { path: string }[] } }).changes;
      return ch.files.map((f) => {
        const reader = new WavReader(f.path);
        try { return reader.read(reader.info.frames - 24_000, 24_000).filter((_, i) => i % 2 === 0); } finally { reader.close(); }
      });
    };
    let total = 1;
    const plain = await H.arrangement_export({ path: dir, name: 'Length', outputs: ['mix'], tail: '0' });
    total = ((await job((plain.changes as { jobId?: string }).jobId)).result as { changes: { lengthSeconds: number } }).changes.lengthSeconds + 10;
    const drone = await lastHalfSecond((all) => all);
    expect(drone.length).toBeGreaterThan(1);
    for (const end of drone) {
      expect(end[11_999]).toBeCloseTo(0.5, 3); // a quarter of a second before the end it is as it was
      expect(end[18_000]).toBeCloseTo(0.25, 2);
      expect(end[23_999]).toBe(0);
      expect(Math.max(...end.map((v, i) => (i === 0 ? 0 : Math.abs(v - end[i - 1]!))))).toBeLessThan(0.0001); // no step: no click
    }
    for (const end of await lastHalfSecond((all) => all - 1)) expect(end[23_999]).toBe(0.5);
  }, 20_000);

  it('just after an open, a sound that plays only where it is placed gets its stem too: the export waits for the engine', async () => {
    const first = await H.arrangement_export({ path: dir, name: 'All', outputs: ['editableStems'] });
    await job((first.changes as { jobId?: string }).jobId);
    const keys = (): string[] => {
      const start = fake.calls.filter((c) => c.method === 'arrangement.renderStart').at(-1);
      return (start!.params.outputs as Array<{ trackKeys?: string[] }>).flatMap((o) => o.trackKeys ?? []).sort();
    };
    const all = keys();
    expect(all.length).toBeGreaterThan(1);

    fake.placedAlone = splitTrackKey(all[0]!)!.trackId;
    fake.loadingReads = 12;
    const again = await H.arrangement_export({ path: dir, name: 'Opened', outputs: ['editableStems'] });
    expect((await job((again.changes as { jobId?: string }).jobId)).status).toBe('completed');
    expect(keys()).toEqual(all);
  }, 30_000);

  it('editable stems: each layer alone, before its bus when it has one (preBus)', async () => {
    const r = await H.arrangement_export({ path: dir, name: 'Ed', outputs: ['mix', 'editableStems'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('completed');
    const start = fake.calls.find((c) => c.method === 'arrangement.renderStart');
    const outputs = (start?.params.outputs ?? []) as Array<{ path: string; busKeys?: string[]; trackKeys?: string[]; preBus?: boolean }>;
    const editable = outputs.filter((o) => o.preBus === true);
    expect(editable.length).toBeGreaterThan(0);
    for (const o of editable) {
      expect(o.trackKeys?.length).toBe(1);
      expect(o.busKeys).toBeUndefined();
      expect(o.path).toMatch(/\(editable\)\.wav$/);
    }
    expect(mastered).toEqual([]);
    const ch = (j.result as { changes: Record<string, unknown> }).changes;
    // Without the stems, a layer that has no bus gets its file here too: none is left out.
    const layers = outputs.filter((o) => o.trackKeys?.length === 1 && /\(editable\)\.wav$/.test(o.path));
    expect(layers.length).toBeGreaterThan(editable.length);
    expect((ch.files as Array<{ kind: string }>).filter((f) => f.kind === 'editable').length).toBe(layers.length);
  }, 30_000);

  it('a treatment the engine does not play yet: the export goes on and names it with its layer, section and bar', async () => {
    fake.treatmentsFailed = [
      { trackKey: `${IDS.verse}|${IDS.bass}`, type: 'crash_wash', bar: 2, reason: 'x', notYet: true },
      { trackKey: `${IDS.verse}|${IDS.bass}`, type: 'crash_wash', bar: 2, reason: 'x', notYet: true },
    ];
    const r = await H.arrangement_export({ path: dir, name: 'Wash', outputs: ['mix'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('completed');
    const said = ((j.result as { changes: { warnings: string[] } }).changes.warnings).filter((w) => w.includes('not in the sound'));
    expect(said).toEqual([expect.stringMatching(/^Crash wash at bar 2 of "Bass" in ".+" is not in the sound: this version does not play it yet\.$/)]);
  });

  it('a treatment the engine should play and cannot make refuses the export, in names, and leaves no folder', async () => {
    fake.treatmentsFailed = [{ trackKey: `${IDS.verse}|${IDS.bass}`, type: 'reverse_bar', bar: 1, reason: "the arrangement's treatments need too much memory", notYet: false }];
    const r = await H.arrangement_export({ path: dir, name: 'Rev', outputs: ['mix'] });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/^Nothing was exported\. .+ at bar 1 of "Bass" in ".+" is not in the sound: the arrangement's treatments need too much memory\. Remove it to export\.$/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('a failed master fails the export and leaves no folder', async () => {
    masterFails = 'limiter refused';
    const r = await H.arrangement_export({ path: dir, name: 'Bad' });
    const j = await job((r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/^MASTER_FAILED: limiter refused/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('refused up front: an output it does not know, a bad master option, a missing audio tool', async () => {
    expect(await H.arrangement_export({ path: dir, outputs: ['lyrics'] })).toMatchObject({ success: false, error: 'UNSUPPORTED' });
    expect(await H.arrangement_export({ path: dir, preset: 'quiet' })).toMatchObject({ success: false, message: expect.stringMatching(/^preset must be one of/) });
    _setCoreExportMasteringForTests({ tool: async () => null });
    expect(await H.arrangement_export({ path: dir })).toMatchObject({ success: false, error: 'AUDIO_TOOL_MISSING' });
    // without the master no audio tool is needed
    const ok = await H.arrangement_export({ path: dir, outputs: ['mix'] });
    expect(ok.success).toBe(true);
    expect((await job((ok.changes as { jobId?: string }).jobId)).status).toBe('completed');
    expect(fake.methods().filter((m) => m === 'arrangement.renderStart').length).toBe(1);
  });

  it('cancel with nothing rendering says so', async () => {
    expect(await H.arrangement_export_cancel({})).toMatchObject({ success: true, changes: { cancelled: false } });
  });
});

describe('the test tone and the output pair (Family E)', () => {
  it('test tone: the core\'s preview tone (30 s, KI-5)', async () => {
    const r = await H.audio_test_tone({ frequency: 1000, level: 0.2 });
    expect(r).toMatchObject({ success: true, changes: { trackId: 'preview', frequency: 1000, level: 0.2, durationSeconds: 30 } });
    expect(r.message).toMatch(/30 seconds .* stops by itself/);
    expect((await H.audio_test_tone({ frequency: 5 })).error).toBe('INVALID_PARAMS');
    expect(fake.calls.filter((c) => c.method === 'audio.testTone')).toHaveLength(1);
  });

  it('the device reads list the one pair; choosing it works; another is the core\'s "Device not found"', async () => {
    expect((await H.audio_list_devices({})).changes).toEqual({ devices: { devices: [{ ...PAIR, isDefault: true, isEnabled: true }] } });
    expect((await H.audio_get_current_device({})).changes).toMatchObject({ device: { id: PAIR.id } });
    expect(await H.audio_set_output_device({ deviceId: PAIR.id })).toMatchObject({ success: true, changes: { deviceId: PAIR.id, switched: true } });
    const other = await H.audio_set_output_device({ deviceId: 'out_other' });
    expect(other).toMatchObject({ success: false, error: 'DEVICE_NOT_FOUND' });
    expect(other.message).toMatch(/^Device not found \(the Rust core plays on the one output pair/);
  });

  it('a real device: NOT_AVAILABLE with the reason', async () => {
    fake.halDevice = true;
    const r = await H.audio_set_output_device({ deviceId: PAIR.id });
    expect(r).toMatchObject({ success: false, error: 'NOT_AVAILABLE' });
    expect(r.message).toMatch(/T5/);
  });

  it('track output: the pair is fine; another output is the core\'s UNSUPPORTED', async () => {
    const okR = await runCoreRouted('track_set_output', () => H.track_set_output({ track: IDS.bass, deviceId: PAIR.id }));
    expect(okR).toMatchObject({ success: true, changes: { trackId: IDS.bass, deviceId: PAIR.id } });
    const no = await runCoreRouted('track_set_output', () => H.track_set_output({ track: IDS.bass, deviceId: 'out_2' }));
    expect(no).toMatchObject({ success: false, error: 'UNSUPPORTED' });
    expect(no.message).toMatch(/one output pair/);
  });
});

describe('the pane and Space-key doors (IPC) on the core', () => {
  it('play / stop / seek / meters / position in the legacy reply shapes', async () => {
    // S-525 (S-8): a Play with no stem at all is refused in words (core-followups.s525.test.ts); render them first.
    const d = docNow();
    if (!d) throw new Error('no doc');
    expect((await ensureCoreStems({ projectId: d.state.id, arrangementId: ARR, doc: d.doc }, undefined, passLock)).ok).toBe(true);
    expect(await coreIpcPlay()).toEqual({ ok: true, data: true });
    expect(await coreIpcPosition()).toEqual({ ok: true, data: { positionSeconds: 0, playing: true } });
    expect(await coreIpcStop(false)).toEqual({ ok: true, data: true });
    expect(await coreIpcSeek(2)).toEqual({ ok: true, data: true });
    expect(await coreIpcLevelStreaming(true)).toEqual({ ok: true, data: true });
    expect(fake.levelStreaming).toBe(true);
  });

  it('Play starts the song again when it has ended', async () => {
    const d = docNow();
    if (!d) throw new Error('no doc');
    expect((await ensureCoreStems({ projectId: d.state.id, arrangementId: ARR, doc: d.doc }, undefined, passLock)).ok).toBe(true);
    expect(await coreIpcSeek(1e6)).toEqual({ ok: true, data: true });
    expect(await coreIpcPlay()).toEqual({ ok: true, data: true });
    expect(await coreIpcPosition()).toEqual({ ok: true, data: { positionSeconds: 0, playing: true } });
  });

  it('a refusal carries the core\'s words as userMessage', async () => {
    fake.lockHolders = 1;
    expect(await coreIpcPlay()).toEqual({ ok: false, error: 'A render lock is held; arrangement play is refused', errorCode: 'ARRANGEMENT_RENDER_LOCKED', userMessage: 'A render lock is held; arrangement play is refused' });
    expect(await coreIpcSetLoop(null)).toEqual({ ok: true, data: true });
  });

  it('the gate lets these channels through (a read-only document too); its refusal is readable by the pane', () => {
    for (const ch of ['arrangement:play', 'arrangement:stop', 'arrangement:seek', 'arrangement:setLoop', 'audio:testTone']) {
      expect(CORE_AWARE_IPC_CHANNELS.has(ch)).toBe(true);
      expect(coreIpcRefusal(ch)).toBeNull();
    }
    const st = getCurrentCoreProject();
    if (!st) throw new Error('no core project');
    setCurrentCoreProject({ ...st, readOnly: true, readOnlyWhy: 'schemaNewer', mode: 'reader' });
    expect(coreIpcRefusal('arrangement:play')).toBeNull();
    // S-871 P12: `error` carries the words (the panels show it as it is); the typed code is `errorCode`
    expect(coreIpcRefusal('undo:undo')).toMatchObject({ ok: false, success: false, error: 'The project is read-only: schemaNewer', errorCode: 'read_only_project' });
    // Trial 1 r3: deck:play is core-aware now (and safe on a read-only document); a DB-writing channel is still refused
    // (S-600: deck:setBPM, the example here before, is core-aware now: a deck's BPM is the project tempo)
    expect(coreIpcRefusal('deck:play')).toBeNull();
    const r = coreIpcRefusal('reconcile:surface');
    expect(r).toMatchObject({
      ok: false,
      errorCode: 'unsupported_in_core_project',
      userMessage: 'There is nothing to repair: the tracks of this project cannot get out of step.',
    });
    setCurrentCoreProject(st);
  });
});

describe('the next layer is asked for before the last is done', () => {
  /** How many layers were with the engine at once. */
  async function atOnce(pace: number | null): Promise<number> {
    if (pace !== null) noteLayerSeconds(pace);
    let [now, most] = [0, 0];
    fake.afterRender = async (): Promise<void> => {
      now += 1;
      most = Math.max(most, now);
      await new Promise((resolve) => setTimeout(resolve, 10));
      now -= 1;
    };
    const d = docNow();
    if (!d) throw new Error('no doc');
    const cued = await cueCoreArrangement(ARR);
    const layers = cued.ok ? layersNeedingStems(cued.data) : [];
    expect(layers.length).toBeGreaterThan(2);
    const seen: number[] = [];
    const out = await renderCoreStems(layers, { projectId: d.state.id, onProgress: (done) => seen.push(done) });
    expect(out.registered.length + out.failed.length).toBe(layers.length);
    expect(seen).toEqual(layers.map((_, i) => i + 1));
    return most;
  }

  it('while layers are short: two are with the engine, never more', async () => {
    expect(await atOnce(0.1)).toBe(2);
  });

  it('who chooses the next layer can wait until those before it are in the song', async () => {
    noteLayerSeconds(0.1);
    let under = 0;
    fake.afterRender = async (): Promise<void> => {
      under += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      under -= 1;
    };
    const d = docNow();
    if (!d) throw new Error('no doc');
    const cued = await cueCoreArrangement(ARR);
    const layers = cued.ok ? layersNeedingStems(cued.data) : [];
    const seen: number[] = [];
    await renderCoreStems(layers, { projectId: d.state.id, next: async (left, settled) => { await settled(); seen.push(under); return left[0] ?? null; } });
    expect(seen).toEqual(layers.map(() => 0));
  });

  it('not with long ones, which would keep a jump waiting', async () => {
    for (let i = 0; i < 8; i++) noteLayerSeconds(60);
    expect(await atOnce(null)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// r2 (mgmt red team s522-red-team-2026-11-10)
// ---------------------------------------------------------------------------------------------------------------

describe('r2 B1: each layer\'s options are read from the document when that layer is sent', () => {
  it('a tempo change mid-job: the later layers render at the new tempo, never the job\'s first read', async () => {
    const d = docNow();
    if (!d) throw new Error('no doc');
    let first = true;
    fake.afterRender = async (): Promise<void> => {
      if (!first) return;
      first = false;
      await core.coreIntentSubmit({ command: 'project.setTempo', params: { bpm: 100 } });
    };
    const r = await ensureCoreStems({ projectId: d.state.id, arrangementId: ARR, doc: d.doc }, undefined, passLock);
    expect(r.ok).toBe(true);
    const bpms = fake.calls.filter((c) => c.method === 'scene.renderOnly').map((c) => (c.params.options as { bpm: number }).bpm);
    expect(bpms[0]).toBe(120);
    expect(bpms.slice(1).every((b) => b === 100)).toBe(true);
    expect(bpms.length).toBe(layerCount());
  });

  it('a read model that cannot catch up skips the layer (VIEW_LAGGING); nothing stale is sent', async () => {
    const d = docNow();
    if (!d) throw new Error('no doc');

    core.snapshotFails = true;
    await core.coreIntentSubmit({ command: 'project.setTempo', params: { bpm: 90 } });
    const out = await renderCoreStems([{ sceneId: IDS.verse, trackId: IDS.bass }], { projectId: d.state.id, lagWaitMs: 30 });
    expect(out.registered).toEqual([]);
    expect(out.failed).toEqual([expect.objectContaining({ trackId: IDS.bass, errorCode: 'VIEW_LAGGING' })]);
    expect(fake.methods()).not.toContain('scene.renderOnly');
  });

  it('a project switch stops the job: no render goes to the other project', async () => {

    const out = await renderCoreStems([{ sceneId: IDS.verse, trackId: IDS.bass }], { projectId: 'core:/elsewhere/Other.sasproject' });
    expect(out.failed[0].errorCode).toBe('PROJECT_CHANGED_WHILE_WAITING');
    expect(fake.methods()).not.toContain('scene.renderOnly');
  });

  it('NIT-1: the core\'s registerError is the reason', async () => {
    const d = docNow();
    if (!d) throw new Error('no doc');

    fake.registerErrorOf = IDS.bass;
    const out = await renderCoreStems([{ sceneId: IDS.verse, trackId: IDS.bass }], { projectId: d.state.id });
    expect(out.failed[0]).toMatchObject({ errorCode: 'NOT_REGISTERED', error: 'the project was closed, replaced or made read-only during the render' });
  });
});

describe('r2 S-3: arrangement_start says when its stems failed', () => {
  it('every stem failed: the job fails, naming the first error', async () => {
    fake.failAllRenders = true;
    const r = await startCoreArrangementStems(ARR, false, 3, () => undefined);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toMatch(/^No layer stem was rendered \(\d+ failed\); the arrangement would play silent\. First: the render failed \(fake\)/);
  });

  it('some failed: partial, with the failed layers listed', async () => {
    fake.failRenderOf = IDS.bass;
    const r = await startCoreArrangementStems(ARR, false, 3, () => undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.changes).toMatchObject({ partial: true, failedLayers: [expect.objectContaining({ trackId: IDS.bass })] });
  });
});

describe('r2 S-1 (BLOCKING) + S-2 + S-6: the export\'s destination and honesty', () => {
  let pkg: string;
  let outDir: string;
  beforeEach(() => {
    pkg = fs.mkdtempSync(path.join(os.tmpdir(), 's522-pkg-')) + '.sasproject';
    fs.mkdirSync(pkg);
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 's522-out-'));
    const st = getCurrentCoreProject();
    if (st) setCurrentCoreProject({ ...st, path: pkg });
  });
  afterEach(() => {
    fs.rmSync(pkg, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  it('the tool refuses the package itself and a folder inside it (through a symlink too); nothing is rendered', async () => {
    const link = path.join(outDir, 'link-to-pkg');
    fs.symlinkSync(pkg, link);
    for (const p of [pkg, path.join(pkg, 'exports'), path.join(link, 'x')]) {
      const r = await H.arrangement_export({ path: p, stems: true });
      expect(r).toMatchObject({ success: false, error: 'write_inside_core_package' });
    }
    expect(fake.methods()).toEqual([]);
    expect(fs.readdirSync(pkg)).toEqual([]);
  });

  it('the registry refuses it too (the guard names the export\'s path)', async () => {
    const { corePackageWriteRefusal } = await import('../core-package-guard');
    expect(corePackageWriteRefusal('arrangement_export', { path: path.join(pkg, 'a') })).toMatchObject({ error: 'write_inside_core_package' });
    expect(corePackageWriteRefusal('arrangement_export', { path: outDir })).toBeNull();
  });

  it('the dialog door (arrangement:export IPC) is refused the same way', async () => {
    const { registerArrangementHandlers } = await import('../../ipc-handlers/arrangement');
    registerArrangementHandlers();
    const h = ipcHandlers.get('arrangement:export');
    if (!h) throw new Error('arrangement:export not registered');
    const r = await h({}, { path: path.join(pkg, 'exports') });
    expect(r).toMatchObject({ success: false, error: 'write_inside_core_package' });
    expect(fake.methods()).toEqual([]);
  });

  it('S-2: a failed stem fails the export, names the layer, writes no folder', async () => {
    fake.failRenderOf = IDS.bass;
    const r = await H.arrangement_export({ path: outDir, stems: true });
    expect(r.success).toBe(true);
    const j = await job((r as { jobId?: string }).jobId ?? (r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/^STEMS_FAILED: 1 layer stem\(s\) could not be rendered/);
    expect(j.error).toContain(IDS.bass);
    expect(fake.methods()).not.toContain('arrangement.renderStart');
    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  it('a layer with a treatment is exported once, and still fails the export when its own stem cannot be rendered', async () => {
    fake.treated.add(IDS.bass);
    const exported = async (): ReturnType<typeof job> => {
      const r = await H.arrangement_export({ path: outDir, stems: true, editableStems: true });
      return job((r as { jobId?: string }).jobId ?? (r.changes as { jobId?: string }).jobId);
    };
    fake.failRenderOf = IDS.bass;
    const refused = await exported();
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatch(/^STEMS_FAILED: 1 layer stem/);
    expect(refused.error).toContain(IDS.bass);
    expect(fake.methods()).not.toContain('arrangement.renderStart');

    fake.failRenderOf = null;
    fake.onOutputWritten = (file) => writeFloatWavSync(file, new Float32Array(2), 2, 48_000);
    const done = await exported();
    expect(done.error).toBeUndefined();
    const outputs = fake.calls.filter((c) => c.method === 'arrangement.renderStart').flatMap((c) => c.params.outputs as { trackKeys?: string[] }[]);
    const layers = outputs.flatMap((o) => o.trackKeys ?? []);
    expect(layers.filter((k) => k.includes(IDS.bass))).toHaveLength(1);
    expect(layers.join()).not.toContain('#treatments');
  });

  it('S-6: a render that fails leaves no partial folder', async () => {
    fake.renderStatusFails = true;
    const r = await H.arrangement_export({ path: outDir });
    const j = await job((r as { jobId?: string }).jobId ?? (r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('failed');
    expect(fs.readdirSync(outDir)).toEqual([]);
  });
});

// S-844: real async-job helper -> JobManager -> wait_for_job, with a mocked core only.
describe('S844 completed output retention', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 's844-partial-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const advisory = { slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'inputsRefused', reason: 'prepared without routed inputs' };
  const receipt = (outputPath: string): Record<string, unknown> => ({ outputPath, durationSeconds: 1, sampleRate: 48000, bitDepth: 32, peakDb: -6 });

  it.each(['failed', 'cancelled'])('%s keeps completed files and notices through the headless job result, removes only uncompleted owned artifacts', async (status) => {
    let paths: string[] = [];
    const start = fake.arrangementRenderStart.bind(fake);
    jest.spyOn(fake, 'arrangementRenderStart').mockImplementation(async (params) => {
      paths = (params.outputs ?? []).map((o) => o.path);
      expect(paths.length).toBeGreaterThan(1);
      fs.writeFileSync(paths[0], 'completed output fixture');
      fs.writeFileSync(paths[1], 'incomplete output fixture');
      fs.writeFileSync(`${paths[1]}.tmp.123.456`, 'incomplete temporary fixture');
      fs.writeFileSync(path.join(path.dirname(paths[0]), 'unrelated.txt'), 'do not delete');
      return start(params);
    });
    jest.spyOn(fake, 'arrangementRenderStatus').mockImplementation(async (jobId) => ({ ok: true, data: {
      jobId, status, results: [receipt(paths[0])], pluginNotices: [advisory],
      errorCode: status === 'cancelled' ? 'JOB_CANCELLED' : 'WRITE_FAILED', error: status,
    } }));
    const queued = await H.arrangement_export({ path: dir, name: 'Partial', stems: true });
    const jobId = String(queued.changes?.jobId);
    const terminal = await job(jobId);
    expect(terminal.status).toBe('failed');
    const waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    // wait_for_job succeeds as an observation; the export itself explicitly failed.
    expect(waited.success).toBe(true);
    expect(waited.changes).toMatchObject({ status: 'failed', result: {
      success: false,
      changes: { partial: true, status, files: [{ path: paths[0] }], pluginNotices: [advisory], warnings: expect.arrayContaining([expect.stringMatching(/plays, but does not accept/)]) },
    } });
    expect(fs.readFileSync(paths[0], 'utf8')).toBe('completed output fixture');
    expect(fs.existsSync(paths[1])).toBe(false);
    expect(fs.existsSync(`${paths[1]}.tmp.123.456`)).toBe(false);
    expect(fs.readFileSync(path.join(path.dirname(paths[0]), 'unrelated.txt'), 'utf8')).toBe('do not delete');
  });

  it('the actual export-cancel handler preserves completed receipts through wait_for_job', async () => {
    let paths: string[] = [];
    let polled = (): void => undefined;
    const firstPoll = new Promise<void>((resolve) => { polled = resolve; });
    const start = fake.arrangementRenderStart.bind(fake);
    jest.spyOn(fake, 'arrangementRenderStart').mockImplementation(async (params) => {
      paths = (params.outputs ?? []).map((o) => o.path);
      fs.writeFileSync(paths[0], 'completed before cancel');
      return start(params);
    });
    let cancelled = false;
    jest.spyOn(fake, 'arrangementRenderCancel').mockImplementation(async () => { cancelled = true; return { ok: true, data: { cancelling: true } }; });
    jest.spyOn(fake, 'arrangementRenderStatus').mockImplementation(async (jobId) => {
      polled();
      return { ok: true, data: cancelled
        ? { jobId, status: 'cancelled', results: [receipt(paths[0])], pluginNotices: [advisory], errorCode: 'JOB_CANCELLED', error: 'cancelled' }
        : { jobId, status: 'running', progress: 0.5 } };
    });
    const queued = await H.arrangement_export({ path: dir, name: 'Cancel', stems: true });
    const jobId = String(queued.changes?.jobId);
    await firstPoll;
    expect(await H.arrangement_export_cancel({ jobId })).toMatchObject({ success: true, changes: { cancelled: true } });
    await job(jobId);
    const waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    expect(waited.changes).toMatchObject({ status: 'failed', result: { success: false, changes: { partial: true, status: 'cancelled', files: [{ path: paths[0] }], pluginNotices: [advisory] } } });
    expect(fs.readFileSync(paths[0], 'utf8')).toBe('completed before cancel');
    expect(fake.arrangementRenderCancel).toHaveBeenCalledTimes(1);
  });

  it('a cancel that comes as the last file is finished holds: the job ends cancelled and its folder goes', async () => {
    let folder = '';
    jest.spyOn(fake, 'arrangementRenderStatus').mockImplementation(async (jobId) => {
      const paths = fake.calls.filter((c) => c.method === 'arrangement.renderStart').flatMap((c) => ((c.params as { outputs: { path: string }[] }).outputs ?? []).map((o) => o.path));
      for (const p of paths) writeFloatWavSync(p, new Float32Array(2), 2, 48_000);
      folder = path.dirname(paths[0]);
      expect(await H.arrangement_export_cancel({})).toMatchObject({ success: true, changes: { cancelled: true } });
      return { ok: true, data: { jobId, status: 'done', results: paths.map((p) => receipt(p)), pluginNotices: [] } };
    });
    const jobId = String((await H.arrangement_export({ path: dir, name: 'Late', outputs: ['mix'] })).changes?.jobId);
    expect(await job(jobId)).toMatchObject({ status: 'failed', error: expect.stringContaining('CANCELLED') });
    expect(folder).not.toBe('');
    expect(fs.existsSync(folder)).toBe(false);
  });

  it.each(['failed', 'cancelled'])('%s with no completed receipt publishes no notices or partial output', async (status) => {
    jest.spyOn(fake, 'arrangementRenderStatus').mockImplementation(async (jobId) => ({ ok: true, data: { jobId, status, results: [], pluginNotices: [advisory], error: status } }));
    const queued = await H.arrangement_export({ path: dir, name: 'Empty' });
    const jobId = String(queued.changes?.jobId);
    expect((await job(jobId)).status).toBe('failed');
    const waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    expect(waited.changes?.result).toBeUndefined();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.each(['bad-path', 'bad-metadata'])('valid completed bytes and unrelated evidence survive a %s receipt beside them', async (bad) => {
    let paths: string[] = [];
    const start = fake.arrangementRenderStart.bind(fake);
    jest.spyOn(fake, 'arrangementRenderStart').mockImplementation(async (params) => {
      paths = (params.outputs ?? []).map((o) => o.path);
      fs.writeFileSync(paths[0], 'completed evidence');
      fs.writeFileSync(path.join(path.dirname(paths[0]), 'unrelated.txt'), 'unrelated evidence');
      return start(params);
    });
    jest.spyOn(fake, 'arrangementRenderStatus').mockImplementation(async (jobId) => ({ ok: true, data: {
      jobId, status: 'failed', results: [receipt(paths[0]), bad === 'bad-path' ? receipt(path.join(dir, 'foreign.wav')) : { ...receipt(paths[1]), sampleRate: 'invalid' }], pluginNotices: [advisory], error: 'failed',
    } }));
    const queued = await H.arrangement_export({ path: dir, name: 'Evidence', stems: true });
    const jobId = String(queued.changes?.jobId); await job(jobId);
    const waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    expect(waited.changes).toMatchObject({ status: 'failed', result: { success: false, changes: { receiptsVerified: false, recoveryFolder: path.dirname(paths[0]) } } });
    expect(waited.changes?.result).not.toHaveProperty('changes.files');
    expect(waited.changes?.result).not.toHaveProperty('changes.pluginNotices');
    expect(fs.readFileSync(paths[0], 'utf8')).toBe('completed evidence');
    expect(fs.readFileSync(path.join(path.dirname(paths[0]), 'unrelated.txt'), 'utf8')).toBe('unrelated evidence');
  });

  it.each(['zero', 'missing', 'phantom'])('done with %s receipts is not a successful export', async (bad) => {
    let paths: string[] = [];
    const start = fake.arrangementRenderStart.bind(fake);
    jest.spyOn(fake, 'arrangementRenderStart').mockImplementation(async (params) => {
      paths = (params.outputs ?? []).map((o) => o.path);
      expect(paths.length).toBeGreaterThan(1);
      fs.writeFileSync(paths[0], 'completed evidence');
      return start(params);
    });
    jest.spyOn(fake, 'arrangementRenderStatus').mockImplementation(async (jobId) => ({ ok: true, data: {
      jobId, status: 'done', results: bad === 'zero' ? [] : bad === 'missing' ? [receipt(paths[0])] : paths.map(receipt), pluginNotices: [advisory],
    } }));
    const queued = await H.arrangement_export({ path: dir, name: 'Incomplete', stems: true });
    const jobId = String(queued.changes?.jobId); await job(jobId);
    const waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    expect(waited.changes).toMatchObject({ status: 'failed', result: { success: false, changes: { receiptsVerified: false, recoveryFolder: path.dirname(paths[0]) } } });
    expect(waited.changes?.result).not.toHaveProperty('changes.files');
    expect(fs.readFileSync(paths[0], 'utf8')).toBe('completed evidence');
  });

  it.each(['outside', 'unplanned', 'duplicate', 'temporary', 'symlink', 'invalid-fields'])('rejects %s receipts rather than reporting arbitrary files as completed', async (bad) => {
    const outside = path.join(dir, 'outside.wav'); fs.writeFileSync(outside, 'outside unchanged');
    let paths: string[] = [];
    const start = fake.arrangementRenderStart.bind(fake);
    jest.spyOn(fake, 'arrangementRenderStart').mockImplementation(async (params) => {
      paths = (params.outputs ?? []).map((o) => o.path);
      if (bad === 'symlink') fs.symlinkSync(outside, paths[0]);
      else fs.writeFileSync(paths[0], 'fixture');
      return start(params);
    });
    jest.spyOn(fake, 'arrangementRenderStatus').mockImplementation(async (jobId) => {
      const name = bad === 'outside' ? outside : bad === 'unplanned' ? path.join(path.dirname(paths[0]), 'unplanned.wav') : bad === 'temporary' ? `${paths[0]}.tmp.123.456` : paths[0];
      const first = receipt(name);
      if (bad === 'invalid-fields') first.sampleRate = 'invalid';
      return { ok: true, data: { jobId, status: 'failed', results: bad === 'duplicate' ? [first, first] : [first], pluginNotices: [advisory], error: 'failed' } };
    });
    const queued = await H.arrangement_export({ path: dir, name: 'Invalid', stems: true });
    const jobId = String(queued.changes?.jobId);
    expect((await job(jobId)).status).toBe('failed');
    const waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    expect(waited.changes).toMatchObject({ status: 'failed' });
    expect(waited.changes?.result).toMatchObject({ success: false, changes: { recoveryFolder: path.dirname(paths[0]), receiptsVerified: false } });
    expect(waited.changes?.result).not.toHaveProperty('changes.files');
    expect(fs.readFileSync(outside, 'utf8')).toBe('outside unchanged');
  });
});
