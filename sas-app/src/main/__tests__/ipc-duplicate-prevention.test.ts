/**
 * The guard on the renderer's tool calls: an identical call joins one that is still running, and nothing that has
 * finished is ever answered again (ipc-duplicate-prevention.ts).
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { IPCDuplicatePrevention } from '../ipc-duplicate-prevention';

/** A call that runs until the test settles it. */
function call<T>(): { promise: Promise<T>; finish(value: T): Promise<void>; fail(error: Error): Promise<void> } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  const settled = async (): Promise<void> => { await promise.then(() => undefined, () => undefined); };
  return {
    promise,
    finish: (value) => { resolve(value); return settled(); },
    fail: (error) => { reject(error); return settled(); },
  };
}

const READ = { readOnly: true };

describe('IPCDuplicatePrevention', () => {
  let guard: IPCDuplicatePrevention;

  beforeEach(() => {
    guard = new IPCDuplicatePrevention();
  });

  it('a first call joins nothing', () => {
    expect(guard.getDuplicatePromise('dsl_set_tempo', { bpm: 127 })).toBeNull();
    expect(guard.getStats()).toEqual({ pending: 0 });
  });

  it('an identical call joins the one still running, and only that one', () => {
    const first = call<{ seq: number }>();
    guard.trackRequest('dsl_set_tempo', { bpm: 127 }, first.promise);
    expect(guard.getDuplicatePromise('dsl_set_tempo', { bpm: 127 })).toBe(first.promise);
    expect(guard.getDuplicatePromise('dsl_set_tempo', { bpm: 120 })).toBeNull();
    expect(guard.getDuplicatePromise('dsl_set_tempo', { bpm: 127, extra: true })).toBeNull();
    expect(guard.getDuplicatePromise('dsl_get_tempo_info', { bpm: 127 })).toBeNull();
    expect(guard.getStats()).toEqual({ pending: 1 });
  });

  it.each<[string, boolean]>([['succeeded', false], ['failed', true]])('a call that has %s is never answered again: the next identical call runs', async (_label, fails) => {
    const first = call<{ seq: number }>();
    guard.trackRequest('dsl_set_tempo', { bpm: 127 }, first.promise);
    await (fails ? first.fail(new Error('refused')) : first.finish({ seq: 1 }));
    expect(guard.getDuplicatePromise('dsl_set_tempo', { bpm: 127 })).toBeNull();
    expect(guard.getStats()).toEqual({ pending: 0 });
  });

  it('tempo 127, 120, 127: the third call is a new request, also while the first 127 is still running', async () => {
    const a = call<{ seq: number }>();
    guard.trackRequest('dsl_set_tempo', { bpm: 127 }, a.promise);
    const b = call<{ seq: number }>();
    expect(guard.getDuplicatePromise('dsl_set_tempo', { bpm: 120 })).toBeNull();
    guard.trackRequest('dsl_set_tempo', { bpm: 120 }, b.promise);
    // Another write has started since the first 127: joining it would leave the document at 120.
    expect(guard.getDuplicatePromise('dsl_set_tempo', { bpm: 127 })).toBeNull();
    const c = call<{ seq: number }>();
    guard.trackRequest('dsl_set_tempo', { bpm: 127 }, c.promise);
    // The newest 127 holds the name now: the old one settling does not remove it.
    await a.finish({ seq: 1 });
    expect(guard.getDuplicatePromise('dsl_set_tempo', { bpm: 127 })).toBe(c.promise);
    await b.finish({ seq: 2 });
    await c.finish({ seq: 3 });
    expect(guard.getStats()).toEqual({ pending: 0 });
  });

  it('a read after a write runs, though an identical read from before the write is still running', () => {
    const before = call<{ bpm: number }>();
    guard.trackRequest('dsl_get_tempo_info', {}, before.promise, READ);
    // Reads between change nothing: the same read still joins.
    guard.trackRequest('track_list_unowned', {}, call<unknown>().promise, READ);
    expect(guard.getDuplicatePromise('dsl_get_tempo_info', {})).toBe(before.promise);
    guard.trackRequest('dsl_set_tempo', { bpm: 127 }, call<unknown>().promise);
    expect(guard.getDuplicatePromise('dsl_get_tempo_info', {})).toBeNull();
  });

  it('a read between two identical writes does not make the second write a new request', () => {
    const first = call<unknown>();
    guard.trackRequest('scene_duplicate', { sceneId: 's1' }, first.promise);
    guard.trackRequest('dsl_get_tempo_info', {}, call<unknown>().promise, READ);
    expect(guard.getDuplicatePromise('scene_duplicate', { sceneId: 's1' })).toBe(first.promise);
  });

  it('a tool the registry does not call read-only counts as a write', () => {
    const before = call<unknown>();
    guard.trackRequest('dsl_get_tempo_info', {}, before.promise, READ);
    guard.trackRequest('some_unknown_tool', {}, call<unknown>().promise);
    expect(guard.getDuplicatePromise('dsl_get_tempo_info', {})).toBeNull();
  });

  it.each(['dsl_track_create', 'scene_create', 'dsl_folder_create'])('%s: concurrent creates of one name are one request, whatever else they carry or has started', async (method) => {
    const first = call<{ id: string }>();
    guard.trackRequest(method, { name: 'Drums', role: 'drums' }, first.promise);
    guard.trackRequest('dsl_set_tempo', { bpm: 90 }, call<unknown>().promise);
    expect(guard.getDuplicatePromise(method, { name: 'Drums', role: 'bass' })).toBe(first.promise);
    expect(guard.getDuplicatePromise(method, { name: 'Bass', role: 'drums' })).toBeNull();
    // Finished: a second create of that name is a second request and runs.
    await first.finish({ id: 'a' });
    expect(guard.getDuplicatePromise(method, { name: 'Drums', role: 'drums' })).toBeNull();
  });

  it('a create without a name is keyed by all it carries, like any other call', () => {
    const first = call<unknown>();
    guard.trackRequest('scene_create', { bars: 4 }, first.promise);
    expect(guard.getDuplicatePromise('scene_create', { bars: 8 })).toBeNull();
    expect(guard.getDuplicatePromise('scene_create', { bars: 4 })).toBe(first.promise);
  });

  it.each([
    ['recording_sessions', {}],
    ['recording_sessions', { sessionId: 'take' }],
    ['sas_history_list', {}],
    ['sas_inspect_history', {}],
    ['midi_read_notes', { trackId: 't1' }],
    ['recording_tracks', {}],
  ] as Array<[string, Record<string, string>]>)('a read of the open document is never joined, not even while it runs: %s', async (method, params) => {
    const running = call<{ project: string }>();
    guard.trackRequest(method, params, running.promise, READ);
    expect(guard.getDuplicatePromise(method, params)).toBeNull();
    expect(guard.getStats()).toEqual({ pending: 0 });
    await running.finish({ project: 'A' });
    expect(guard.getDuplicatePromise(method, params)).toBeNull();
  });

  it.each(['rack_apply_random_fx', 'dsl_shuffle_preset', 'dsl_generate_drums', 'dsl_track_mute', 'dsl_track_solo', 'dsl_track_volume'])('%s needs no exemption: a press after the first has finished runs, a second press while it runs joins it', async (method) => {
    const first = call<unknown>();
    guard.trackRequest(method, { track: 't1' }, first.promise);
    expect(guard.getDuplicatePromise(method, { track: 't1' })).toBe(first.promise);
    await first.finish({ success: true });
    expect(guard.getDuplicatePromise(method, { track: 't1' })).toBeNull();
  });

  it('mute on, off, on in quick succession: each is its own request', () => {
    guard.trackRequest('dsl_track_mute', { track: 't1', muted: true }, call<unknown>().promise);
    guard.trackRequest('dsl_track_mute', { track: 't1', muted: false }, call<unknown>().promise);
    expect(guard.getDuplicatePromise('dsl_track_mute', { track: 't1', muted: true })).toBeNull();
  });

  it('a destructive take operation still joins its running twin', () => {
    const first = call<unknown>();
    guard.trackRequest('recording_store_resolve', { kind: 'retry' }, first.promise);
    expect(guard.getDuplicatePromise('recording_store_resolve', { kind: 'retry' })).toBe(first.promise);
  });
});
