/**
 * @jest-environment node
 *
 * S-866 A1+A2: the recording-store tools' core handlers (core-recording-store-handlers.ts) and their lab routing:
 * off, they are preview recording tools (D-714's words); on a core project under the switch they route to these
 * handlers. Each tool is one `recStore.*` call with checked params; the stop points at recording_attach, never at
 * dsl_sample_add (a loose copy with no provenance).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { BridgeResult } from '../../../../audio-engine/bridge-interface';

const mockEngine: { sent: Array<{ method: string; params: Record<string, unknown> }>; answer: (m: string, p: Record<string, unknown>) => BridgeResult<unknown> } = {
  sent: [],
  answer: () => ({ ok: true, data: {} }),
};
const mockStore = { attach: [] as unknown[][], live: null as string | null };
let mockStop: { sessionId?: string; count?: number; durationMs: number; confirmedChunk?: { projectId: string; index: number }; more?: object };
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    getEngineSampleRate: async () => ({ ok: true, data: { sampleRate: 48_000 } }),
    recStoreCall: async (method: string, params: Record<string, unknown>) => {
      mockEngine.sent.push({ method, params });
      return mockEngine.answer(method, params);
    },
  }),
  onSharedEngineEvent: () => () => undefined,
}));
jest.mock('../../../services/core-recording-store', () => ({
  reserveStoreStart: () => ({ current: () => true, release: () => undefined }),
  liveStoreSession: () => mockStore.live,
  storeTakeTiming: () => null,
  startStoreTake: async () => ({ ok: true, data: { sessionId: 'a'.repeat(32) } }),
  passesOf: (id: string) => (id === mockStop.sessionId ? [1, 2].map((number) => ({ number, start: (number - 1) * 480_000, end: number * 480_000 })) : []),
  stopStoreTake: async () => ({ ok: true, sessionId: mockStop.sessionId, confirmedChunk: mockStop.confirmedChunk,
    data: { finalChunkPath: '/x/chunk-2.wav', chunkIndex: mockStop.count, durationMs: mockStop.durationMs, ...mockStop.more } }),
  attachStoreChunk: async (...a: unknown[]) => {
    mockStore.attach.push(a);
    return { ok: true, clipId: 'c-1' };
  },
}));

import { CORE_STORE_RECORDING_TOOL_HANDLERS as H } from '../core-recording-store-handlers';
import { classifyToolForCore, isPreviewRecordingTool, storeRecordingToolRouted } from '../../tool-core-classification';
import { STORE_RECORDING_ENV, STORE_RECORDING_TOOLS } from '../../../services/store-recording-lab';
import { PREVIEW_LIMITATIONS } from '../../../../shared/preview/preview-limitations';
import { recordingTools } from '../../recording-tools';
import { audioRoutingTools } from '../../audio-routing-tools';
import { setCurrentCoreProject } from '../../../services/core-project-state';
import { coreState } from '../../../services/__tests__/fixtures/core-s4-fake-core';

const SID = '0123456789abcdef0123456789abcdef';
const TRACK = '0b5e0000-0000-4000-8000-00000000a001';
const ISOLATED_AT_START = process.env.SAS_REQUIRE_ISOLATED_HOME;

beforeEach(() => {
  mockEngine.sent = [];
  mockEngine.answer = () => ({ ok: true, data: {} });
  mockStore.attach = [];
  mockStore.live = null;
  mockStop = { sessionId: 'a'.repeat(32), count: 2, durationMs: 2000, confirmedChunk: { projectId: coreState().id, index: 2 } };
});

afterEach(() => {
  process.env[STORE_RECORDING_ENV] = '0';
  if (ISOLATED_AT_START === undefined) delete process.env.SAS_REQUIRE_ISOLATED_HOME;
  else process.env.SAS_REQUIRE_ISOLATED_HOME = ISOLATED_AT_START;
  setCurrentCoreProject(null);
});

describe('the ledgers', () => {
  it('every store tool is registered, a preview recording tool, listed in the recording limitation, and has a handler', () => {
    // #575: audio_set_input_device (choosing the input) is registered with the routing tools
    const names = new Set([...recordingTools, ...audioRoutingTools].map((t) => t.name));
    const item = PREVIEW_LIMITATIONS.find((l) => l.id === 'recording')!;
    for (const t of STORE_RECORDING_TOOLS) {
      expect([t, names.has(t)]).toEqual([t, true]);
      expect([t, isPreviewRecordingTool(t)]).toEqual([t, true]);
      expect(item.tools).toContain(t);
      expect(typeof H[t]).toBe('function');
    }
    expect(Object.keys(H).sort()).toEqual([...STORE_RECORDING_TOOLS].sort());
  });

  it('off: refused on core (the recording family); on (with an isolated HOME): routed to core', () => {
    for (const t of STORE_RECORDING_TOOLS) expect(classifyToolForCore(t)).toMatchObject({ core: 'unsupported', family: 'recording' });
    process.env[STORE_RECORDING_ENV] = '1';
    process.env.SAS_REQUIRE_ISOLATED_HOME = '1';
    for (const t of STORE_RECORDING_TOOLS) {
      expect(storeRecordingToolRouted(t)).toBe(true);
      expect(classifyToolForCore(t)).toEqual({ core: 'native', route: 'core' });
    }
    // gain stays refused under the switch; choosing the input, metering and reading the meter are served
    expect(STORE_RECORDING_TOOLS).toContain('recording_get_input_level');
    for (const t of ['input_set_gain', 'audio_set_input_gain']) expect(classifyToolForCore(t).core).toBe('unsupported');
  });
});

describe('the handlers', () => {
  it('recording_start needs a core project and answers the session', async () => {
    expect(await H.recording_start!({})).toMatchObject({ success: false, error: 'NO_PROJECT' });
    setCurrentCoreProject(coreState());
    expect(await H.recording_start!({})).toMatchObject({ success: true, changes: { sessionId: 'a'.repeat(32), sampleRate: 48_000 } });
    expect(await H.recording_start!({ deviceId: 7 })).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
  });

  it('recording_stop points at recording_attach, never dsl_sample_add', async () => {
    setCurrentCoreProject(coreState());
    const r = await H.recording_stop!({});
    expect(r).toMatchObject({ success: true, changes: { sessionId: 'a'.repeat(32), chunks: 2, durationMs: 2000 } });
    expect(JSON.stringify(r.nextSteps)).toContain('recording_attach');
    expect(JSON.stringify(r)).not.toContain('dsl_sample_add');
    expect(r.nextSteps?.[1]?.mcp).toMatchObject({ tool: 'recording_attach', args: { chunkIndex: 2 } });
  });

  it.each([0, undefined, -1, 1.5])('reviews unavailable chunks without recommending an attachment for %s', async count => {
    setCurrentCoreProject(coreState());
    mockStop.count = count;
    const r = await H.recording_stop!({});
    expect(r.changes?.chunks).toBe(count === 0 ? 0 : null);
    expect(r.nextSteps?.map(s => s.mcp?.tool)).toEqual(['recording_sessions']);
  });

  it.each(['unknown', 'changed', 'late', 'different project', 'invalid ID'])('keeps %s evidence review-only', async mode => {
    setCurrentCoreProject(coreState());
    if (mode === 'unknown') mockStop.sessionId = undefined;
    if (mode === 'changed') mockStore.live = SID;
    if (mode === 'late') mockStop.confirmedChunk = undefined;
    if (mode === 'different project') mockStop.confirmedChunk = { projectId: 'other', index: 2 };
    if (mode === 'invalid ID') mockStop.sessionId = 'not a session';
    mockStop.durationMs = 1.25;
    const r = await H.recording_stop!({});
    expect(r.nextSteps?.map(s => s.mcp?.tool)).toEqual(['recording_sessions']);
    if (mode === 'unknown' || mode === 'invalid ID') expect(r.nextSteps?.[0]?.cli).toBe('sas run recording_sessions');
    expect(r.message).toContain('1.25 ms');
    expect(mockStore.attach).toHaveLength(0);
    expect(mockEngine.sent.filter(({ method }) => method !== 'recStore.readSession')).toHaveLength(0);
  });

  const taken = (state: string, more: object = {}) => ({ ok: true as const, data: { state, projectId: coreState().id, lastChunkIndex: null, timing: { frames: null }, snapshot: { rate: 48_000 }, ...more } });

  it('recording_stop answers when the take is written, with all of it', async () => {
    setCurrentCoreProject(coreState());
    mockStop = { sessionId: SID, count: 0, durationMs: 0 };
    const began = Date.now();
    mockEngine.answer = () => (Date.now() - began < 1000 ? taken('stopping') : taken('stopped', { lastChunkIndex: 3, timing: { frames: 144_000 } }));
    const r = await H.recording_stop!({});
    expect(Date.now() - began).toBeGreaterThanOrEqual(1000);
    expect(Date.now() - began).toBeLessThan(2000);
    expect(r).toMatchObject({ success: true, changes: { sessionId: SID, chunks: 3, durationMs: 3000, finished: true } });
    expect(r.nextSteps?.[1]?.mcp).toEqual({ tool: 'recording_attach', args: { sessionId: SID, chunkIndex: 3 } });
  });

  it('recording_stop says what is missing in the take, with the numbers; nothing when nothing is', async () => {
    setCurrentCoreProject(coreState());
    mockEngine.answer = () => taken('stopped', { lastChunkIndex: 1, timing: { frames: 960_000 } });
    mockStop = { sessionId: SID, count: 1, durationMs: 20_000, more: { sampleRate: 48_000 } };
    const whole = await H.recording_stop!({});
    expect([whole.message.includes('missing'), Object.keys(whole.changes ?? {}).filter(key => key.startsWith('lost'))]).toEqual([false, []]);
    mockStop.more = { sampleRate: 48_000, lostFrames: 14_400, lostAtFrame: 599_000, lostCount: 2 };
    const r = await H.recording_stop!({});
    expect(r).toMatchObject({ success: true, changes: { lostFrames: 14_400, lostAtFrame: 599_000, lostCount: 2 } });
    expect(r.message).toContain('0.3 s of this recording are missing in 2 places, the first in its take 2 at 0:02. There is silence in their place.');
  });

  it('recording_stop says so when the take is not written in time, and how to ask again', async () => {
    setCurrentCoreProject(coreState());
    mockStop = { sessionId: SID, count: 1, durationMs: 500 };
    mockEngine.answer = () => taken('stopping');
    const r = await H.recording_stop!({});
    expect(r).toMatchObject({ success: true, changes: { sessionId: SID, finished: false } });
    expect(r.message).toContain(`still being written after 5 seconds: ask recording_sessions with sessionId ${SID}`);
    expect(r.nextSteps?.map(s => s.mcp?.tool)).toEqual(['recording_sessions']);
  }, 10_000);

  it('recording_attach checks its params, then attaches the chunk', async () => {
    expect(await H.recording_attach!({ sessionId: 'nope', chunkIndex: 1, trackId: TRACK })).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(await H.recording_attach!({ sessionId: SID, chunkIndex: 0, trackId: TRACK })).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(await H.recording_attach!({ sessionId: SID, chunkIndex: 1, trackId: 'x' })).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(await H.recording_attach!({ sessionId: SID, chunkIndex: 1, trackId: TRACK, startFrames: -1 })).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(mockStore.attach).toEqual([]);
    const r = await H.recording_attach!({ sessionId: SID, chunkIndex: 2, trackId: TRACK, startFrames: 960 });
    expect(r).toMatchObject({ success: true, changes: { clipId: 'c-1' } });
    expect(mockStore.attach).toEqual([[expect.objectContaining({ sessionId: SID, chunkIndex: 2 }), TRACK, 960, false]]);
  });

  it('retire: the whole session, or a subset (retireChunks); discard is checked', async () => {
    mockEngine.answer = (m) => ({ ok: true, data: { ok: true, complete: m === 'recStore.retireSession', kept: 1, discarded: 1 } });
    expect(await H.recording_session_retire!({ sessionId: SID, discard: [0] })).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    await H.recording_session_retire!({ sessionId: SID, discard: [2] });
    await H.recording_session_retire!({ sessionId: SID, chunks: [1] });
    expect(mockEngine.sent).toEqual([
      { method: 'recStore.retireSession', params: { sid: SID, discard: [2] } },
      { method: 'recStore.retireChunks', params: { sid: SID, chunks: [1], discard: [] } },
    ]);
  });

  it('a store refusal keeps its code and why, with the way out', async () => {
    mockEngine.answer = () => ({ ok: false, error: 'the store is full', errorCode: 'RECORDING_REFUSED', retryable: false, details: { why: 'storeFull' } });
    const r = await H.recording_audio_delete!({ sessionId: SID });
    expect(r).toMatchObject({ success: false, error: 'RECORDING_REFUSED', details: { why: 'storeFull' } });
    expect(r.remediation?.fix).toContain('recording_session_retire');
  });

  it('reads and resolve are single calls with checked params', async () => {
    await H.recording_store_status!({});
    await H.recording_sessions!({});
    await H.recording_sessions!({ sessionId: SID });
    await H.recording_store_resolve!({ kind: 'acceptHashMismatch', sessionId: SID, chunkIndex: 1 });
    expect(await H.recording_store_resolve!({ kind: 'adoptOrphan' })).toMatchObject({ success: false, error: 'INVALID_PARAMS' });
    expect(mockEngine.sent.map((s) => [s.method, s.params])).toEqual([
      ['recStore.status', {}],
      ['recStore.inventory', {}],
      ['recStore.readSession', { sid: SID }],
      ['recStore.resolve', { kind: 'acceptHashMismatch', sid: SID, chunkIndex: 1 }],
    ]);
  });
});
