/**
 * @jest-environment node
 *
 * S-661 (D-499; Steve's main composition surface): the arrangement pane's doors on a project of the engine core,
 * through the REAL write gate (installed on a fake `ipcMain` as main's index.ts installs it) and the real handlers of
 * ipc-handlers/arrangement.ts, against the S7 fake core (the contract's own applyOps over the core's catalog rule, D12
 * batch ids, the baseSeq CAS):
 *   - getView answers the core's arrangement (doc, catalog, undo top) for the core project's ref id, not NO_PROJECT;
 *   - an editor gesture's Op[] is ONE arrangement.applyOps {source: 'edit', label} pinned to the head (one undo step),
 *     and the pane hears a doc-changed push; undo / redo / "Undo these N" step the core;
 *   - Arrange and "Render stale" run arrangement_start's core handler; leaving stops the transport; the ruler loop is
 *     arrangement_set_loop's; a scene's level is the scene strip (mix.setLevel);
 *   - the session clipboard works (keyed by the core project); a read-only document refuses the edits, not the reads.
 * S-593: "Hear without" (arrangement:setSceneGainsBypassed) is the core's arrangement.setHearWithout session switch,
 * the same handler as the agent tool arrangement_set_hear_without (same answer, same state), on a read-only document too.
 * The music DB, the legacy engine and the legacy arrangement runtime are never touched.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>): void => {
      mockHandlers.set(channel, fn);
    },
    removeHandler: jest.fn(),
  },
  app: { getPath: jest.fn().mockReturnValue('/mock/path'), getVersion: (): string => '0.0.0-test', getName: (): string => 'sas-test' },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
  dialog: { showMessageBox: jest.fn(), showSaveDialog: jest.fn(), showOpenDialog: jest.fn() },
  shell: { openExternal: jest.fn() },
}));
jest.mock('electron-store', () =>
  jest.fn().mockImplementation(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn(), has: jest.fn(() => false) }))
);
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), resolveBoundProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
const mockDeckStops: number[] = [];
jest.mock('../../services/core-deck-play', () => {
  const actual = jest.requireActual('../../services/core-deck-play') as Record<string, unknown>;
  return {
    ...actual,
    coreDeckStopAll: async () => {
      mockDeckStops.push(1);
      return { success: true };
    },
  };
});

const mockJobWaits: Array<() => void> = [];
jest.mock('../../services/job-manager', () => ({
  JobManager: {
    getInstance: () => ({
      waitForCompletion: (): Promise<unknown> => new Promise((resolve) => mockJobWaits.push(() => resolve({ status: 'completed' }))),
    }),
  },
}));

import { ipcMain } from 'electron';
import { orderedInstances, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { installIpcProjectWriteGate, CORE_AWARE_IPC_CHANNELS, type IpcHandleRegistrar } from '../../services/project-write-gate';
import { registerArrangementHandlers } from '../arrangement';
import { ArrangementDocClient, noteArrangementSessionChanged } from '../../../audio-engine/arrangement-doc-client';
import { BatchIdMinter } from '../../../audio-engine/arrangement-batch-ids';
import { ARRANGEMENT_ID, FakeCoreS7, labelOp, listingWith } from '../../services/__tests__/fixtures/core-s7-fake-core';
import { installFakeCoreS6, uninstallFakeCoreS6 } from '../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS, PROJECT_REF_ID } from '../../services/__tests__/fixtures/core-s3-transcripts';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests } from '../../services/core-arrangement-doc';
import { _setCoreEditFollowForTests } from '../../services/core-arrangement-store';
import { _setCoreTransportEngineForTests, type CoreTransportEngine } from '../../services/core-arrangement-transport';
import { _resetCorePaneForTests, _setCorePaneBroadcastForTests, _setCorePanePlaybackOwnerForTests, _setCorePaneToolRunnerForTests, noteCorePaneSessionChanged } from '../../services/core-arrangement-pane';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { setCurrentCoreProject } from '../../services/core-project-state';
import { coreState } from '../../services/__tests__/fixtures/core-s4-fake-core';
import { HeardDelay } from '../../services/heard-delay';
import type { EnginePerformanceMetrics } from '../../../audio-engine/engine-client';
import type { ArrangementEditResult, ArrangementIpcReply, ArrangementViewState } from '../../../shared/types/arrangement-editor.types';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

installIpcProjectWriteGate(ipcMain as unknown as IpcHandleRegistrar);
registerArrangementHandlers();

let fake: FakeCoreS7;
let client: ArrangementDocClient;
const pushes: Array<{ channel: string; payload: Record<string, unknown> }> = [];
const transportCalls: string[] = [];
let transportState: Record<string, unknown> = {};
/** S-593: the core's session switch as the fake core holds it; null: never set. A string: the next call's refusal code. */
let hearWithout: boolean | null = null;
let hearWithoutRefusal: string | null = null;
/** S-912: what a cue (setLoopRange naming the arrangement) makes the core report, as the real core does; null: nothing. */
let cueTo: Record<string, unknown> | null = null;
const noSleep = async (): Promise<void> => undefined;
const applies = (): Array<Record<string, unknown>> => fake.arrCalls.filter((c) => c.method === 'arrangement.applyOps').map((c) => c.params);
const docNow = (): ArrangementDoc => fake.arrDoc as ArrangementDoc;
const count = (d: ArrangementDoc): number => orderedInstances(d).length;
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

async function invoke<T>(channel: string, ...args: unknown[]): Promise<ArrangementIpcReply<T>> {
  const h = mockHandlers.get(channel);
  if (!h) throw new Error(`no handler for ${channel}`);
  return (await h({}, ...args)) as ArrangementIpcReply<T>;
}

function dataOf<T>(r: ArrangementIpcReply<T>): T {
  if (!r.ok) throw new Error(`refused: ${r.errorCode ?? ''} ${r.error}`);
  return r.data;
}

function transport(): CoreTransportEngine {
  const ok = async (v: unknown = {}): Promise<{ ok: true; data: unknown }> => ({ ok: true, data: v });
  return {
    arrangementGetState: async () => {
      transportCalls.push('getState');
      return ok(transportState);
    },
    arrangementStop: async () => {
      transportCalls.push('stop');
      transportState = { ...transportState, playing: false };
      return ok({ positionSeconds: 0 });
    },
    arrangementSetHearWithout: async (sceneGains: boolean) => {
      transportCalls.push(`setHearWithout:${String(sceneGains)}`);
      if (hearWithoutRefusal) return { ok: false, error: `${hearWithoutRefusal}: refused`, errorCode: hearWithoutRefusal };
      hearWithout = sceneGains;
      return ok({ sceneGains });
    },
    arrangementSetLoopRange: async (range: unknown, id?: string) => {
      transportCalls.push(`setLoopRange:${id ?? ''}:${JSON.stringify(range)}`);
      transportState = { ...transportState, loopRange: range, ...(cueTo ?? {}) };
      return ok({ looping: range !== null });
    },
  } as unknown as CoreTransportEngine;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  _resetCorePaneForTests();
  fake = installFakeCoreS6(new FakeCoreS7()) as FakeCoreS7;
  client = new ArrangementDocClient(() => fake, { batchIds: new BatchIdMinter('abcdefghijklmnopqrst'), sleep: noSleep, log: () => undefined });
  _setCoreArrangementClientForTests(async () => client);
  _setCoreArrangementListingForTests(() => listingWith([ARRANGEMENT_ID]));
  noteArrangementSessionChanged();
  _setCoreEditFollowForTests(async () => 'not-playing');
  transportState = { built: true, arrangementId: ARRANGEMENT_ID, playing: false, owner: 'composition', sampleRate: 48_000, lengthFrames: 48_000 * 64, positionSeconds: 3, tracks: [], missingStems: [] };
  cueTo = null;
  hearWithout = null;
  hearWithoutRefusal = null;
  transportCalls.length = 0;
  _setCoreTransportEngineForTests(transport());
  pushes.length = 0;
  _setCorePaneBroadcastForTests((channel: string, payload: unknown) => pushes.push({ channel, payload: payload as Record<string, unknown> }));
  mockDeckStops.length = 0;
});

afterEach(() => {
  _resetCorePaneForTests();
  _setCoreEditFollowForTests(null);
  _setCoreTransportEngineForTests(null);
  _setCoreArrangementClientForTests(null);
  _setCoreArrangementListingForTests(null);
  uninstallFakeCoreS6();
  jest.restoreAllMocks();
});

describe('S-661: the pane\'s view on a core project', () => {
  it('getView answers the core arrangement for the core project (not NO_PROJECT): doc, catalog, undo, transport', async () => {
    const v = dataOf(await invoke<ArrangementViewState>('arrangement:getView', PROJECT_REF_ID));
    expect(v.projectId).toBe(PROJECT_REF_ID);
    expect(v.selectedId).toBe(ARRANGEMENT_ID);
    expect(count(v.doc as ArrangementDoc)).toBe(count(docNow()));
    expect(v.catalog.scenes.map((s) => s.name)).toEqual(expect.arrayContaining(['Verse', 'Chorus']));
    expect(v.undo).toEqual({ canUndo: false, canRedo: false, undoLabel: null, redoLabel: null });
    expect(v).toMatchObject({ built: true, playing: false, positionSeconds: 3, arrangeMode: false, sampleRate: 48_000 });
    expect(applies()).toHaveLength(0);
  });

  it('another project in the window is a retryable mismatch; no arrangement yet is an empty view (Start arrangement)', async () => {
    expect(await invoke('arrangement:getView', 'core:/elsewhere')).toMatchObject({ ok: false, errorCode: 'PROJECT_MISMATCH' });
    _setCoreArrangementListingForTests(() => listingWith([]));
    const v = dataOf(await invoke<ArrangementViewState>('arrangement:getView', PROJECT_REF_ID));
    expect(v).toMatchObject({ selectedId: null, doc: null, arrangements: [] });
  });
});

describe('S-912: a just-opened core project (nothing cued) shows its stems and a Render button', () => {
  // The real core at rest (sas-engine-core 0a4d26b7 on a copy of an album song, 2026-11-25): before any cue
  // `built: false`, no arrangementId, no stems listed; owner 'composition' though nothing plays. After the cue
  // (setLoopRange naming the arrangement) every layer of a migrated song is in missingStems.
  const missing = { role: 'loop', stemPath: null, trackKey: `${IDS.verse}|${IDS.bass}` };
  beforeEach(() => {
    transportState = { built: false, playing: false, owner: 'composition', sampleRate: 0, lengthFrames: 0, positionSeconds: 0, tracks: [], missingStems: [] };
    cueTo = { built: true, arrangementId: ARRANGEMENT_ID, sampleRate: 48_000, lengthFrames: 48_000 * 64, missingStems: [missing] };
    _setCorePanePlaybackOwnerForTests(async () => null);
  });

  it('while nothing plays the view cues the arrangement and reports its missing stems; owner null (the button shows)', async () => {
    const v = dataOf(await invoke<ArrangementViewState>('arrangement:getView', PROJECT_REF_ID));
    expect(transportCalls.filter((c) => c.startsWith('setLoopRange:'))).toEqual([`setLoopRange:${ARRANGEMENT_ID}:{"clear":true}`]);
    expect(v.built).toBe(true);
    expect(v.stemCounts).toMatchObject({ total: 1, stale: 1, upToDate: false });
    expect(v.stems).toEqual({ [IDS.bass]: 'missing' });
    // The core's owner 'composition' at rest is not "the composition plays": the pane offers Render stale, not "when stopped".
    expect(v.owner).toBeNull();
  });

  it('a view of an arrangement already cued does not cue again', async () => {
    transportState = { ...transportState, ...cueTo };
    dataOf(await invoke<ArrangementViewState>('arrangement:getView', PROJECT_REF_ID));
    expect(transportCalls.filter((c) => c.startsWith('setLoopRange:'))).toEqual([]);
  });

  it('r2: while a deck plays the view still cues and reports the missing stems (a cue is not a play); owner composition', async () => {
    // Steve, S-912 r2: he played scenes on deck A, opened the arrangement, and the uncued view had no Render button.
    _setCorePanePlaybackOwnerForTests(async () => 'composition');
    const v = dataOf(await invoke<ArrangementViewState>('arrangement:getView', PROJECT_REF_ID));
    expect(transportCalls.filter((c) => c.startsWith('setLoopRange:'))).toEqual([`setLoopRange:${ARRANGEMENT_ID}:{"clear":true}`]);
    expect(transportCalls).not.toContain('play');
    expect(v).toMatchObject({ built: true, owner: 'composition', playing: false, stemCounts: { total: 1, stale: 1, upToDate: false } });
  });

  it('a refused cue leaves the uncued view (no stems), not an error', async () => {
    _setCoreTransportEngineForTests({
      ...transport(),
      arrangementSetLoopRange: async () => ({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY' }),
    } as unknown as CoreTransportEngine);
    const v = dataOf(await invoke<ArrangementViewState>('arrangement:getView', PROJECT_REF_ID));
    expect(v).toMatchObject({ built: false, owner: null, stemCounts: { total: 0 } });
  });

  it('the arrangement playing is owner arrangement (the core says so), whatever the rules mirror', async () => {
    transportState = { ...transportState, ...cueTo, playing: true, owner: 'arrangement' };
    const v = dataOf(await invoke<ArrangementViewState>('arrangement:getView', PROJECT_REF_ID));
    expect(v).toMatchObject({ playing: true, owner: 'arrangement' });
  });
});

describe('S-661: the pane\'s edits on a core project', () => {
  it('the view says how long after the position the sound is heard, for a line that is made while the song plays', async () => {
    const delay = new HeardDelay(() => undefined);
    expect(dataOf(await invoke<ArrangementViewState>('arrangement:getView', PROJECT_REF_ID)).latencySeconds).toBeUndefined();
    delay.read({ sampleRate: 48_000, outputLatencySamples: 1650, bufferSizeSamples: 512 } as EnginePerformanceMetrics);
    expect(dataOf(await invoke<ArrangementViewState>('arrangement:getView', PROJECT_REF_ID)).latencySeconds).toBeCloseTo(1906 / 48_000, 9);
  });

  it('applyOps: ONE arrangement.applyOps pinned to the head, the doc after it, undoable; a doc-changed push', async () => {
    const head = fake.arrHead;
    const r = dataOf(await invoke<ArrangementEditResult>('arrangement:applyOps', ARRANGEMENT_ID, [labelOp(fake, 0, 'Cold open')], 'Rename section'));
    expect(r.ok).toBe(true);
    expect(applies()).toHaveLength(1);
    expect(applies()[0]).toMatchObject({ arrangementId: ARRANGEMENT_ID, baseSeq: head, source: 'edit', label: 'Rename section' });
    expect(r.undo.canUndo).toBe(true);
    await flush();
    expect(pushes.find((p) => p.channel === 'arrangement:doc-changed')?.payload).toMatchObject({ projectId: PROJECT_REF_ID, arrangementId: ARRANGEMENT_ID });
  });

  it('edits made quickly while the disk is busy are all made, in order', async () => {
    fake.busyTimes = 3;
    const label = (at: number, text: string) => invoke<ArrangementEditResult>('arrangement:applyOps', ARRANGEMENT_ID, [labelOp(fake, at, text)], text);
    const made = await Promise.all([label(0, 'first'), label(0, 'second'), invoke<ArrangementEditResult>('arrangement:undo', ARRANGEMENT_ID)]);
    expect(made.map((r) => dataOf(r).ok)).toEqual([true, true, true]);
    expect((orderedInstances(docNow())[0] as unknown as { label?: string }).label).toBe('first');
  });

  it('an agent\'s edit and the musician\'s own, made at once while the disk is busy, are both made', async () => {
    const { CORE_TOOL_HANDLERS } = await import('../../tools/core/core-tool-handlers');
    const { runCoreRouted } = await import('../../services/core-routed-call');
    fake.busyTimes = 3;
    const agent = (name: string, params: Record<string, unknown>) => runCoreRouted(name, () => CORE_TOOL_HANDLERS[name](params)) as Promise<OperationResult>;
    const [mine, theirs] = await Promise.all([
      invoke<ArrangementEditResult>('arrangement:applyOps', ARRANGEMENT_ID, [labelOp(fake, 0, 'mine')], 'mine'),
      agent('arrangement_set_layer', { index: 0, track: 'Bass', play: 'off' }),
    ]);
    expect(dataOf(mine).ok).toBe(true);
    expect(theirs).toMatchObject({ success: true, message: 'Edit Bass.' });
    const both = JSON.stringify(docNow());
    expect((orderedInstances(docNow())[0] as unknown as { label?: string }).label).toBe('mine');
    expect((await agent('arrangement_undo', {})).success).toBe(true);
    expect(JSON.stringify(docNow())).not.toBe(both);
  });

  it('an edit the busy disk never took is said to be not made, and the next one works', async () => {
    let clock = 0;
    client = new ArrangementDocClient(() => fake, { batchIds: new BatchIdMinter('abcdefghijklmnopqrst'), sleep: async (ms) => void (clock += ms), now: () => clock, log: () => undefined });
    const before = JSON.stringify(docNow());
    fake.busyTimes = 1_000;
    const refused = await invoke<ArrangementEditResult>('arrangement:applyOps', ARRANGEMENT_ID, [labelOp(fake, 0, 'lost')], 'Rename section');
    expect(refused).toMatchObject({ ok: false, userMessage: 'Your last change to the arrangement was not made: the project is busy saving. Please make it again in a moment.' });
    expect(await invoke<ArrangementEditResult>('arrangement:undo', ARRANGEMENT_ID)).toMatchObject({ ok: false, userMessage: expect.stringContaining('was not made') });
    expect(JSON.stringify(docNow())).toBe(before);
    expect(fake.busyTimes).toBeLessThan(990);
    expect(clock).toBeLessThan(40_000);
    fake.busyTimes = 0;
    expect(dataOf(await invoke<ArrangementEditResult>('arrangement:applyOps', ARRANGEMENT_ID, [labelOp(fake, 0, 'kept')], 'Rename section')).ok).toBe(true);
  });

  it('undo then redo step the core; redo is offered after an undo and not after a new edit', async () => {
    const labelOf = (): string | undefined => {
      const inst = orderedInstances(docNow())[0] as unknown as { label?: string };
      return inst.label;
    };
    dataOf(await invoke('arrangement:applyOps', ARRANGEMENT_ID, [labelOp(fake, 0, 'A')], 'Label A'));
    const u = dataOf(await invoke<ArrangementEditResult>('arrangement:undo', ARRANGEMENT_ID));
    expect(u.ok).toBe(true);
    expect(labelOf()).not.toBe('A');
    expect(u.undo.canRedo).toBe(true);
    const re = dataOf(await invoke<ArrangementEditResult>('arrangement:redo', ARRANGEMENT_ID));
    expect(re.ok).toBe(true);
    expect(labelOf()).toBe('A');
    expect(re.undo.canRedo).toBe(false);
    const none = dataOf(await invoke<ArrangementEditResult>('arrangement:redo', ARRANGEMENT_ID));
    expect(none.ok).toBe(false);
  });

  it('undoRemote: the core\'s undo of the latest batch from another device', async () => {
    await client.applyRemote(ARRANGEMENT_ID, [labelOp(fake, 0, 'Phone')], { label: 'from your iPhone' });
    const r = dataOf(await invoke<ArrangementEditResult>('arrangement:undoRemote', ARRANGEMENT_ID));
    expect(r.ok).toBe(true);
    expect(r.label).toBe('Undo the changes from another device');
    expect(fake.rows.at(-1)?.label).toBe('Undo from your iPhone');
  });

  it('setSceneGain: the scene strip (mix.setLevel), true', async () => {
    expect(await invoke('arrangement:setSceneGain', IDS.chorus, -2.5)).toEqual({ ok: true, data: true });
    expect(findCoreScene(activeCoreDocument()!.doc.project, IDS.chorus)?.scene.levelDb).toBe(-2.5);
  });

  it('setLoopRange: arrangement_set_loop on the cued arrangement (frames at the plan rate); the view follows', async () => {
    const v = dataOf(await invoke<ArrangementViewState>('arrangement:setLoopRange', { startBeat: 4, endBeat: 12, enabled: true }));
    const fpb = (48_000 * 60) / activeCoreDocument()!.doc.project.tempo;
    expect(transportCalls).toContain(`setLoopRange:${ARRANGEMENT_ID}:${JSON.stringify({ startFrame: Math.round(4 * fpb), endFrame: Math.round(12 * fpb) })}`);
    expect(v.loop).toMatchObject({ enabled: true });
    expect(v.loop!.startBeat).toBeCloseTo(4, 3);
  });

  it('clipboardSet / clipboardGet: the session clipboard keyed by the core project', async () => {
    expect(await invoke('arrangement:clipboardSet', null)).toEqual({ ok: true, data: true });
    expect(await invoke('arrangement:clipboardGet')).toMatchObject({ ok: true });
  });
});

describe('S-661: arrange mode and stems on a core project run arrangement_start\'s core path', () => {
  function recordTools(): string[] {
    const ran: string[] = [];
    _setCorePaneToolRunnerForTests(async (name: string): Promise<OperationResult> => {
      ran.push(name);
      return { success: true, action: name, message: 'ok', changes: {} };
    });
    return ran;
  }

  it('enterMode: the decks stop, arrangement_start runs, arrange mode is on (pushed and in the view)', async () => {
    const ran = recordTools();
    const v = dataOf(await invoke<ArrangementViewState>('arrangement:enterMode', PROJECT_REF_ID));
    expect(mockDeckStops).toHaveLength(1);
    expect(ran).toEqual(['arrangement_start']);
    expect(v.arrangeMode).toBe(true);
    expect(pushes).toContainEqual({ channel: 'arrangement:mode-changed', payload: { projectId: PROJECT_REF_ID, arrangeMode: true } });
    const left = dataOf(await invoke<ArrangementViewState>('arrangement:leaveMode'));
    expect(left.arrangeMode).toBe(false);
  });

  it('a stem job\'s end reloads the pane (built), unless the project changed meanwhile', async () => {
    _setCorePaneToolRunnerForTests(async (name: string): Promise<OperationResult> => ({ success: true, action: name, message: 'ok', changes: { jobId: 'job-1' } }));
    mockJobWaits.length = 0;
    dataOf(await invoke('arrangement:enterMode', PROJECT_REF_ID));
    await flush();
    expect(mockJobWaits).toHaveLength(1);
    mockJobWaits[0]();
    await flush();
    expect(pushes.filter((p) => p.channel === 'arrangement:playback-event')).toEqual([{ channel: 'arrangement:playback-event', payload: { type: 'built', planId: '' } }]);
    pushes.length = 0;
    transportState = { ...transportState, tracks: [{ trackKey: `${IDS.verse}|${IDS.bass}`, missingStem: false, stemFresh: false }] };
    dataOf(await invoke('arrangement:renderStale'));
    await flush();
    expect(mockJobWaits).toHaveLength(2);
    noteCorePaneSessionChanged();
    mockJobWaits[1]();
    await flush();
    expect(pushes.filter((p) => p.channel === 'arrangement:playback-event')).toEqual([]);
  });

  it('a project that closes while it is arranged: the page is told that nothing is arranged', async () => {
    recordTools();
    dataOf(await invoke('arrangement:enterMode', PROJECT_REF_ID));
    const modes = () => pushes.filter((p) => p.channel === 'arrangement:mode-changed').map((p) => p.payload);
    pushes.length = 0;
    noteCorePaneSessionChanged();
    noteCorePaneSessionChanged();
    expect(modes()).toEqual([{ projectId: null, arrangeMode: false }]);
  });

  it('leaveMode stops a playing arrangement (arrangement_stop)', async () => {
    const ran = recordTools();
    transportState = { ...transportState, playing: true };
    dataOf(await invoke('arrangement:leaveMode'));
    expect(ran).toEqual(['arrangement_stop']);
  });

  it('renderStale: a stale layer starts arrangement_start\'s stem job; nothing stale renders nothing; playing defers', async () => {
    const ran = recordTools();
    transportState = { ...transportState, tracks: [{ trackKey: `${IDS.verse}|${IDS.bass}`, missingStem: false, stemFresh: false }] };
    expect(dataOf(await invoke('arrangement:renderStale'))).toEqual({ started: true, stale: 1 });
    expect(ran).toEqual(['arrangement_start']);
    transportState = { ...transportState, playing: true };
    expect(dataOf(await invoke('arrangement:renderStale'))).toEqual({ started: false, stale: 1, deferred: 'playing' });
    transportState = { ...transportState, playing: false, tracks: [{ trackKey: `${IDS.verse}|${IDS.bass}`, missingStem: false, stemFresh: true }] };
    expect(dataOf(await invoke('arrangement:renderStale'))).toEqual({ started: false, stale: 0 });
    expect(ran).toEqual(['arrangement_start']);
  });
});

describe('S-593: "Hear without" on a core project', () => {
  async function tool(params: Record<string, unknown>): Promise<OperationResult> {
    const { CORE_TOOL_HANDLERS } = await import('../../tools/core/core-tool-handlers');
    const { runCoreRouted } = await import('../../services/core-routed-call');
    return runCoreRouted('arrangement_set_hear_without', () => CORE_TOOL_HANDLERS.arrangement_set_hear_without(params));
  }

  it('the IPC door and the agent tool are the one core switch: same answer, same state, no document write', async () => {
    expect(await invoke('arrangement:setSceneGainsBypassed', true)).toEqual({ ok: true, data: true });
    expect(hearWithout).toBe(true);
    const off = await tool({ on: false });
    expect(off).toMatchObject({ success: true, changes: { hearWithout: false } });
    expect(hearWithout).toBe(false);
    const on = await tool({ on: true });
    expect(on).toMatchObject({ success: true, changes: { hearWithout: true } });
    expect(await invoke('arrangement:setSceneGainsBypassed', false)).toEqual({ ok: true, data: true });
    expect(transportCalls.filter((c) => c.startsWith('setHearWithout'))).toEqual(['setHearWithout:true', 'setHearWithout:false', 'setHearWithout:true', 'setHearWithout:false']);
    expect(applies()).toHaveLength(0);
  });

  it('a core refusal reaches both doors in the core\'s words; a missing switch is refused before the core', async () => {
    hearWithoutRefusal = 'ENGINE_BUSY';
    expect(await invoke('arrangement:setSceneGainsBypassed', true)).toMatchObject({ ok: false, errorCode: 'ENGINE_BUSY' });
    expect(await tool({ on: true })).toMatchObject({ success: false, error: 'ENGINE_BUSY' });
    hearWithoutRefusal = null;
    transportCalls.length = 0;
    expect(await tool({})).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(await tool({ on: 'yes' })).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(transportCalls).toEqual([]);
    expect(hearWithout).toBeNull();
  });

  it('a session switch: it runs on a read-only document too', async () => {
    setCurrentCoreProject(coreState({ readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' }));
    expect(CORE_AWARE_IPC_CHANNELS.has('arrangement:setSceneGainsBypassed')).toBe(true);
    expect(await invoke('arrangement:setSceneGainsBypassed', true)).toEqual({ ok: true, data: true });
    expect(hearWithout).toBe(true);
  });
});

describe('S-661: the gate on a core project', () => {
  const EDITS = ['arrangement:applyOps', 'arrangement:undo', 'arrangement:redo', 'arrangement:undoRemote', 'arrangement:enterMode', 'arrangement:renderStale', 'arrangement:setSceneGain', 'arrangement:assignTakes'];
  const SESSION = ['arrangement:clipboardSet', 'arrangement:leaveMode', 'arrangement:setLoopRange'];

  it('every pane door is core-aware', () => {
    for (const ch of [...EDITS, ...SESSION]) expect(CORE_AWARE_IPC_CHANNELS.has(ch)).toBe(true);
  });

  it('a read-only document: the view still reads, edits are refused before their handler, session doors run', async () => {
    setCurrentCoreProject(coreState({ readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' }));
    expect((await invoke('arrangement:getView', PROJECT_REF_ID)).ok).toBe(true);
    expect(await invoke('arrangement:applyOps', ARRANGEMENT_ID, [labelOp(fake, 0, 'X')], 'X')).toMatchObject({ ok: false, errorCode: 'read_only_project' });
    expect(await invoke('arrangement:undo', ARRANGEMENT_ID)).toMatchObject({ ok: false, errorCode: 'read_only_project' });
    expect(applies()).toHaveLength(0);
    expect(await invoke('arrangement:clipboardSet', null)).toEqual({ ok: true, data: true });
  });
});
