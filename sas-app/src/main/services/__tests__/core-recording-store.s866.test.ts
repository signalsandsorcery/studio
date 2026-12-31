/**
 * @jest-environment node
 *
 * S-866 A1+A2 (ADR 0010 S-866 amendment section 14): the app's client of the core's recording store
 * (core-recording-store.ts), over a fake engine:
 *   - a store take is `audio.startRecording{store:true}` (no outputDir); its session id comes from the reply;
 *   - only chunk events under `<recBase>/audio/<thatSession>/` are this take's chunks;
 *   - an attach is `recStore.attach{operationId, sid, chunkIndex, clipId, target}`; a lost reply is read back with
 *     `recStore.readIntent`, never replayed;
 *   - a stopped session whose every chunk is attached is retired (nothing discarded) and its audio deleted; one with an
 *     unattached chunk is left in the store (never discarded by the app).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';

type Listener = (e: { eventName: string; params: Record<string, unknown> }) => void;
const mockEngine: {
  listeners: Set<Listener>;
  sent: Array<{ method: string; params: Record<string, unknown> }>;
  answer: (method: string, params: Record<string, unknown>) => BridgeResult<unknown>;
} = { listeners: new Set(), sent: [], answer: () => ({ ok: true, data: {} }) };

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    captureStoreRecordingPeer() { return this; },
    startStoreRecording: async (deviceId: string, opts: Record<string, unknown>) => {
      mockEngine.sent.push({ method: 'audio.startRecording', params: { deviceId, store: true, ...opts } });
      return mockEngine.answer('audio.startRecording', { deviceId, ...opts });
    },
    stopRecording: async () => {
      mockEngine.sent.push({ method: 'audio.stopRecording', params: {} });
      return mockEngine.answer('audio.stopRecording', {});
    },
    recStoreCall: async (method: string, params: Record<string, unknown>) => {
      mockEngine.sent.push({ method, params });
      return mockEngine.answer(method, params);
    },
  }),
  onSharedEngineEvent: (l: Listener) => {
    mockEngine.listeners.add(l);
    return () => mockEngine.listeners.delete(l);
  },
}));

import {
  _resetCoreRecordingStoreForTesting,
  recordingControl,
  captureStoreStop,
  attachStoreChunk,
  liveStoreSession, passesOf,
  startStoreTake,
  stopTakeOfPanel,
  stopStoreTake,
  storeChunkFor,
  storeTakeTiming,
} from '../core-recording-store';

import { runInPageUndoStep } from '../core-write-context';

const SID = '0123456789abcdef0123456789abcdef';
const BASE = '/lab/home/Library/Application Support/signals-and-sorcery/recordings/audio';
const TRACK = '0b5e0000-0000-4000-8000-00000000a001';

function chunk(sid: string, i: number): void {
  for (const l of mockEngine.listeners) {
    l({ eventName: 'recording.chunkFinalized', params: { filePath: `${BASE}/${sid}/chunk-${i}.wav`, chunkIndex: i, sampleRate: 48_000, channels: 1, durationMs: 1000 } });
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function methods(): string[] {
  return mockEngine.sent.map((s) => s.method);
}

/** The core's answers: a take, its stop, inserted attaches, a complete retire, deleteAudio. */
function happyCore(overrides: Record<string, (p: Record<string, unknown>) => BridgeResult<unknown>> = {}): void {
  mockEngine.answer = (method, params) => {
    const o = overrides[method];
    if (o) return o(params);
    switch (method) {
      case 'audio.startRecording':
        return { ok: true, data: { success: true, sessionId: SID } };
      case 'audio.stopRecording':
        return { ok: true, data: { finalChunkPath: `${BASE}/${SID}/chunk-2.wav`, chunkIndex: 2, durationMs: 1000, sampleRate: 48_000, channels: 1 } };
      case 'recStore.attach':
        return { ok: true, data: { operationId: params.operationId, outcome: { kind: 'inserted', clipId: params.clipId, projectId: 'p', durableSeq: 9, blobSha: 'ab'.repeat(32) } } };
      case 'recStore.retireSession':
        return { ok: true, data: { ok: true, sid: params.sid, complete: true, kept: 2, discarded: 0 } };
      case 'recStore.deleteAudio':
        return { ok: true, data: { ok: true } };
      default:
        return { ok: false, error: `unexpected ${method}`, errorCode: 'METHOD_NOT_FOUND' };
    }
  };
}

beforeEach(() => {
  _resetCoreRecordingStoreForTesting();
  mockEngine.listeners.clear();
  mockEngine.sent = [];
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  happyCore();
});

describe('a store take', () => {
  it('ends with the panel that records, and not with another one or for a tool', async () => {
    await startStoreTake('core:/p', '', {}, undefined, 'recorder');
    await stopTakeOfPanel('other');
    expect(methods()).not.toContain('audio.stopRecording');
    await stopTakeOfPanel('recorder');
    expect(methods().filter((m) => m === 'audio.stopRecording')).toHaveLength(1);
    await stopTakeOfPanel('recorder');
    await startStoreTake('core:/p', '', {});
    await stopTakeOfPanel('recorder');
    expect(methods().filter((m) => m === 'audio.stopRecording')).toHaveLength(1);
  });

  it('starts with store:true (no outputDir) and remembers only its own chunks', async () => {
    const r = await startStoreTake('core:/p', '', { channels: 1, bitDepth: 16, sampleRate: 48_000 });
    expect(r).toEqual({ ok: true, data: { sessionId: SID } });
    expect(mockEngine.sent[0]).toEqual({ method: 'audio.startRecording', params: { deviceId: '', store: true, channels: 1, bitDepth: 16, sampleRate: 48_000 } });
    expect(mockEngine.sent[0]!.params).not.toHaveProperty('outputDir');
    expect(liveStoreSession()).toBe(SID);
    chunk(SID, 1);
    chunk('f'.repeat(32), 1); // another session's (not this process's take)
    expect(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)).toEqual({ sessionId: SID, chunkIndex: 1, filePath: `${BASE}/${SID}/chunk-1.wav`, sampleRate: 48_000, channels: 1, durationMs: 1000 });
    expect(storeChunkFor(`${BASE}/${'f'.repeat(32)}/chunk-1.wav`)).toBeNull();
    expect(storeChunkFor('/elsewhere/take.wav')).toBeNull();
    // Where each take of a loop lies in the recording, as far as the engine says it.
    for (const l of mockEngine.listeners) l({ eventName: 'recording.chunkFinalized', params: { filePath: `${BASE}/${SID}/chunk-2.wav`, chunkIndex: 2, sampleRate: 48_000, recorderSampleStart: 48_000, recorderSampleEnd: 96_000 } });
    expect(passesOf(SID)).toEqual([{ number: 2, start: 48_000, end: 96_000 }]);
    expect(passesOf('f'.repeat(32))).toEqual([]);
  });

  it.each<[string, string, Record<string, unknown>, string, number]>([
    ['with a last file', 'recording.chunkFinalized', { filePath: `${BASE}/${SID}/chunk-1.wav`, chunkIndex: 1, interrupted: 'deviceLost' }, 'idle', 1],
    ['before its first sound', 'projectNotice', { kind: 'takeEndedEmpty', why: 'deviceLost' }, 'idle', 1],
    ['of an earlier recording', 'recording.chunkFinalized', { filePath: `${BASE}/${'f'.repeat(32)}/chunk-1.wav`, chunkIndex: 1, interrupted: 'deviceLost' }, 'live', 0],
  ])('an end by the engine itself, %s, is known with no panel open', async (_what, eventName, params, phase, stops) => {
    await startStoreTake('core:/p', '', {});
    for (const l of mockEngine.listeners) l({ eventName, params });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([recordingControl.read().phase, methods().filter((m) => m === 'audio.stopRecording').length]).toEqual([phase, stops]);
    // The next recording is not touched by it.
    if (phase === 'idle') {
      await stopStoreTake();
      await startStoreTake('core:/p', '', {});
      expect(recordingControl.read().phase).toBe('live');
    }
  });

  it('refuses a start reply with no session id', async () => {
    happyCore({ 'audio.startRecording': () => ({ ok: true, data: { success: true } }) });
    const r = await startStoreTake('core:/p', '', {});
    expect(r).toMatchObject({ ok: false, errorCode: 'INVALID_ENGINE_RESPONSE' });
    expect(liveStoreSession()).toBeNull();
  });

  it('passes the engine refusal through (its code and details)', async () => {
    happyCore({ 'audio.startRecording': () => ({ ok: false, error: 'no space', errorCode: 'RECORDING_REFUSED', retryable: true, details: { why: 'noSpace' } }) });
    const r = await startStoreTake('core:/p', '', {});
    expect(r).toMatchObject({ ok: false, errorCode: 'RECORDING_REFUSED', details: { why: 'noSpace' } });
  });

  it.each([
    ['noSpace', /^Not enough free disk space to record\. It needs about 3\.3 GB, and only 850 MB is free\./],
    ['storeFull', /^There are too many recorded takes\./],
    ['storeBlocked', /^The place for recordings could not be opened\./],
    ['another', /^words of the engine$/],
  ])('says in the musician\'s words why no take began: %s', async (why, words) => {
    happyCore({ 'audio.startRecording': () => ({ ok: false, error: 'words of the engine', errorCode: 'RECORDING_REFUSED', details: { why, need: 3.3e9, free: 8.5e8 } }),
      'recStore.status': () => ({ ok: true, data: { state: 'blocked' } }) });
    expect((await startStoreTake('core:/p', '', {})).error).toMatch(words);
  });
});

describe('attach and settle', () => {
  it('suggests a final chunk only if that exact take and file were observed before Stop', async () => {
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    const first = await stopStoreTake();
    chunk(SID, 2);
    expect(first).not.toHaveProperty('confirmedChunk');
    await startStoreTake('core:/p', '', {});
    expect(await stopStoreTake()).not.toHaveProperty('confirmedChunk');
    await startStoreTake('core:/p', '', {});
    chunk(SID, 2);
    expect(await stopStoreTake()).toMatchObject({ confirmedChunk: { projectId: 'core:/p', index: 2 } });
  });

  it('an attach is in the undo step of the call that asked for it, and names none outside of one', async () => {
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    chunk(SID, 2);
    await stopStoreTake();
    await runInPageUndoStep('plan:page-one', () => attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0));
    await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-2.wav`)!, TRACK, 0);
    expect(mockEngine.sent.filter((s) => s.method === 'recStore.attach').map((s) => s.params.group)).toEqual(['plan:page-one', undefined]);
  });

  it('attaches each chunk; once stopped and all attached, retires (nothing discarded) and deletes the audio', async () => {
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    chunk(SID, 2);
    await stopStoreTake();
    const c1 = storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!;
    const r1 = await attachStoreChunk(c1, TRACK, 0);
    expect(r1.ok).toBe(true);
    const sent = mockEngine.sent.find((s) => s.method === 'recStore.attach')!.params;
    expect(sent).toEqual({ operationId: expect.stringMatching(/^app-/), sid: SID, chunkIndex: 1, clipId: expect.any(String), target: { trackId: TRACK, startFrames: 0 } });
    // The ids the store records must fit its grammar (rec-store: 1 to 64 bytes of [A-Za-z0-9_-]), or it refuses the
    // attach (storeRefused): every attach failed while the operation id carried a colon.
    const storeId = /^[A-Za-z0-9_-]{1,64}$/;
    expect(sent.operationId).toMatch(storeId);
    expect(sent.clipId).toMatch(storeId);
    await flush();
    expect(methods()).not.toContain('recStore.retireSession'); // chunk 2 is not attached yet
    await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-2.wav`)!, TRACK, 0);
    await flush();
    expect(methods().slice(-2)).toEqual(['recStore.retireSession', 'recStore.deleteAudio']);
    expect(mockEngine.sent.find((s) => s.method === 'recStore.retireSession')!.params).toEqual({ sid: SID, discard: [] });
    expect(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)).toBeNull(); // forgotten once settled
  });

  it('never retires a session with an unattached chunk (the app never discards a take)', async () => {
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    chunk(SID, 2);
    await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0);
    await stopStoreTake();
    await flush();
    expect(methods()).not.toContain('recStore.retireSession');
    expect(methods()).not.toContain('recStore.deleteAudio');
  });

  it('keeps the audio when the retire does not complete', async () => {
    happyCore({ 'recStore.retireSession': () => ({ ok: false, error: 'busy', errorCode: 'RETIRE_BUSY', retryable: true }) });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    await stopStoreTake();
    await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0);
    await flush();
    expect(methods()).toContain('recStore.retireSession');
    expect(methods()).not.toContain('recStore.deleteAudio');
  });

  it('a refused attach is reported with the store code and settles nothing', async () => {
    happyCore({ 'recStore.attach': (p) => ({ ok: true, data: { operationId: p.operationId, outcome: { kind: 'refused', code: 'ATTACH_ALREADY_CLAIMED', retryable: false } } }) });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    await stopStoreTake();
    const r = await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0);
    expect(r).toEqual({ ok: false, error: 'This take is on a track already.', errorCode: 'ATTACH_ALREADY_CLAIMED', retryable: false, uncertain: false });
    await flush();
    expect(methods()).not.toContain('recStore.retireSession');
  });

  it.each([
    ['IMPORT_FAILED', /could not be written into the project\. It is kept under "Recorded takes"/],
    ['noSpace', /^Not enough free disk space to add the take.*It is kept under "Recorded takes"/],
    ['somethingNew', /could not be added to the track\. It is kept under "Recorded takes"/],
  ])('a take refused with %s says in words where it is, and can be added again', async (code, words) => {
    let refuse = true;
    happyCore({ 'recStore.attach': (p) => ({ ok: true, data: { operationId: p.operationId, outcome: refuse ? { kind: 'refused', code, reason: 'part: Access is denied. (os error 5)', retryable: true } : { kind: 'inserted', clipId: p.clipId } } }) });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    await stopStoreTake();
    const take = storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!;
    const r = await attachStoreChunk(take, TRACK, 0);
    expect(r).toMatchObject({ ok: false, errorCode: code, retryable: true, uncertain: false });
    const said = r.ok ? '' : r.error;
    expect(said).toMatch(words);
    expect(said).not.toMatch(/os error|IMPORT_FAILED|noSpace|somethingNew/);
    refuse = false;
    expect(await attachStoreChunk(take, TRACK, 0)).toMatchObject({ ok: true });
  });

  it.each([
    ['as the outcome', { ok: true, data: { outcome: { kind: 'refused', code: 'READ_ONLY', reason: 'rename x: Permission denied (os error 13)', retryable: true } } }],
    ['at the door', { ok: false, error: 'the package is read-only: rename x (os error 13)', errorCode: 'READ_ONLY', retryable: true }],
  ])('a project that takes no more changes, told %s: the way on is Save As, and not the same once more', async (_, answer) => {
    happyCore({ 'recStore.attach': () => answer });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    expect(await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0)).toEqual({
      ok: false, errorCode: 'READ_ONLY', retryable: false, uncertain: false,
      error: 'The take could not be added, because this project takes no more changes. It is kept under "Recorded takes". Save As… keeps everything in a copy, and the take can be added there.',
    });
  });

  it.each([
    ['as the outcome', { ok: true, data: { outcome: { kind: 'refused', code: 'IMPORT_FAILED', reason: 'audio: Permission denied (os error 13)', retryable: false, details: { cause: 'notAllowed' } } } }],
    ['at the door', { ok: false, error: 'audio: Permission denied (os error 13)', errorCode: 'IMPORT_FAILED', retryable: false, details: { cause: 'notAllowed' } }],
  ])('a folder that is closed, told %s: the take can be added again once it is open, and Save As is a way on now', async (_, answer) => {
    let closed = true;
    happyCore({ 'recStore.attach': (p) => (closed ? answer : { ok: true, data: { operationId: p.operationId, outcome: { kind: 'inserted', clipId: p.clipId } } }) });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    const take = storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!;
    expect(await attachStoreChunk(take, TRACK, 0)).toEqual({
      ok: false, errorCode: 'IMPORT_FAILED', retryable: true, uncertain: false,
      error: 'The take could not be written into the project. It is kept under "Recorded takes". Make sure that the project\'s disk is connected and may be written, then try again. Or Save As… keeps everything in another place, and the take can be added there.',
    });
    closed = false;
    expect(await attachStoreChunk(take, TRACK, 0)).toMatchObject({ ok: true });
  });

  it('a take whose project went away while it was added may be on its track: the outcome is not known', async () => {
    happyCore({ 'recStore.attach': () => ({ ok: false, error: 'append intents.jsonl: (os error 21); the next open of the project settles it', errorCode: 'ATTACH_PENDING', retryable: false }) });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    const r = await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0);
    expect(r).toMatchObject({ ok: false, errorCode: 'ATTACH_PENDING', uncertain: true });
    expect(r.ok ? '' : r.error).toMatch(/^The project's disk went away while the take was being added\./);
  });

  it('a typed engine refusal (an admission error) is not read back', async () => {
    happyCore({ 'recStore.attach': () => ({ ok: false, error: 'other project', errorCode: 'ATTACH_OTHER_PROJECT', retryable: false }) });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    const r = await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0);
    expect(r).toEqual({ ok: false, errorCode: 'ATTACH_OTHER_PROJECT', retryable: false, uncertain: false, error: 'This take was recorded in another project.' });
    expect(methods()).not.toContain('recStore.readIntent');
  });
});

describe('S-866 A3: what the takes view reads', () => {
  it('a take this process recorded keeps its start time and, once stopped, its length', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    await startStoreTake('core:/p', '', {});
    expect(storeTakeTiming(SID)).toEqual({ startedAt: 1_700_000_000_000, durationMs: null });
    chunk(SID, 1);
    await stopStoreTake();
    expect(storeTakeTiming(SID)).toEqual({ startedAt: 1_700_000_000_000, durationMs: 2000 }); // part 1, and part 2 from the reply
    expect(storeTakeTiming('f'.repeat(32))).toBeNull();
    now.mockRestore();
  });

  it('an attach refusal keeps its why (storeBlocked) for the way out', async () => {
    happyCore({ 'recStore.attach': () => ({ ok: false, error: 'the store is blocked', errorCode: 'ATTACH_DEFERRED', retryable: true, details: { why: 'storeBlocked', retryable: true } }) });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    const r = await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0);
    expect(r).toMatchObject({ ok: false, errorCode: 'ATTACH_DEFERRED', why: 'storeBlocked', uncertain: false });
  });
});

describe('a lost attach reply', () => {
  it('is read back with readIntent (never replayed): done → its outcome', async () => {
    let reads = 0;
    happyCore({
      'recStore.attach': () => ({ ok: false, error: 'timed out', errorCode: 'RPC_TIMEOUT' }),
      'recStore.readIntent': (p) => {
        reads++;
        return { ok: true, data: { operationId: p.operationId, state: 'done', outcome: { kind: 'inserted', clipId: 'c-1' } } };
      },
    });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    const r = await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0);
    expect(r).toEqual({ ok: true, clipId: 'c-1' });
    expect(reads).toBe(1);
    expect(methods().filter((m) => m === 'recStore.attach')).toHaveLength(1);
    const opAttach = mockEngine.sent.find((s) => s.method === 'recStore.attach')!.params.operationId;
    expect(mockEngine.sent.find((s) => s.method === 'recStore.readIntent')!.params).toEqual({ operationId: opAttach });
  });

  it('a dropped link (no code) is read back too; not found → uncertain, never "nothing changed"', async () => {
    happyCore({
      'recStore.attach': () => ({ ok: false, error: 'socket hang up' }),
      'recStore.readIntent': () => ({ ok: false, error: 'no such op', errorCode: 'NOT_FOUND' }),
    });
    await startStoreTake('core:/p', '', {});
    chunk(SID, 1);
    const r = await attachStoreChunk(storeChunkFor(`${BASE}/${SID}/chunk-1.wav`)!, TRACK, 0);
    expect(r).toMatchObject({ ok: false, errorCode: 'ATTACH_UNKNOWN', uncertain: true });
    expect(methods().filter((m) => m === 'recStore.attach')).toHaveLength(1);
  });
});

describe('main-only recovery control', () => {
  it('requires a confirmed live owner and joins a concurrent tool stop', async () => {
    expect(captureStoreStop()).toBeUndefined();
    const start = startStoreTake('core:/p', '', {});
    expect(captureStoreStop()).toBeUndefined();
    await start;
    const control = captureStoreStop();
    expect(control).toBeDefined();
    const action = control!();
    expect(stopStoreTake()).toBe(action);
    await expect(action).resolves.toMatchObject({ ok: true });
    expect(captureStoreStop()).toBeUndefined();
    expect(methods().filter(m => m === 'audio.stopRecording')).toHaveLength(1);
    expect(methods()).not.toContain('recStore.attach');
  });

  it('never stops a later take even when it has the same session ID', async () => {
    await startStoreTake('core:/p', '', {});
    const stale = captureStoreStop();
    await stopStoreTake();
    await startStoreTake('core:/other', '', {});
    await expect(stale!()).resolves.toMatchObject({ ok: false, errorCode: 'RECORDING_STOP_SUPERSEDED' });
    expect(liveStoreSession()).toBe(SID);
    expect(methods().filter(m => m === 'audio.stopRecording')).toHaveLength(1);
  });

  it('does not replay a lost response after rebuilding the menu', async () => {
    happyCore({ 'audio.stopRecording': () => { throw new Error('reply lost'); } });
    await startStoreTake('core:/p', '', {});
    const control = captureStoreStop();
    await expect(control!()).rejects.toThrow('reply lost');
    expect(captureStoreStop()).toBeUndefined();
    await expect(control!()).rejects.toThrow('reply lost');
    expect(methods().filter(m => m === 'audio.stopRecording')).toHaveLength(1);
  });
});

describe('trusted control state', () => {
  it('publishes the live take then stopping and idle, even if another observer throws', async () => {
    const phases: string[] = [];
    const offBad = recordingControl.watch(() => { throw new Error('gone'); });
    const off = recordingControl.watch(() => { phases.push(recordingControl.read().phase); });
    try {
      await startStoreTake('core:/p', '', {});
      const current = recordingControl.read();
      if (current.phase !== 'live') throw new Error('missing live control');
      await current.stop();
      expect(phases).toEqual(['starting', 'live', 'stopping', 'idle']);
      off();
      await startStoreTake('core:/q', '', {});
      expect(phases).toHaveLength(4);
    } finally { off(); offBad(); }
  });
  it('does not offer another Stop after a lost tool response', async () => {
    happyCore({ 'audio.stopRecording': () => { throw new Error('lost'); } });
    await startStoreTake('core:/p', '', {});
    await expect(stopStoreTake()).rejects.toThrow('lost');
    expect(recordingControl.read()).toEqual({ phase: 'unknown' });
  });
});
