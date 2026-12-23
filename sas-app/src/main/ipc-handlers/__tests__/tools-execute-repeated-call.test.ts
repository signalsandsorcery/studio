/**
 * The renderer's `tools:execute` and `mcp:execute` against a small document: a repeated call is written, a read after a
 * write answers the new value, and two concurrent identical creates make one. Before 2026-12-22 a finished call's
 * answer was replayed for five seconds: tempo 127, 120, 127 left the document at 120 and reported success.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const handlers = new Map<string, (...args: unknown[]) => unknown>();

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown): void => {
      handlers.set(channel, fn);
    },
  },
}));

type Result = { success: boolean; action: string; changes?: Record<string, unknown> };
type Params = Record<string, unknown>;

/** The document the fake tools read and write, and how long a write takes. */
const doc = { tempo: 120, seq: 0, scenes: [] as string[] };
const READ_ONLY = new Set(['dsl_get_tempo_info']);
let executed: string[] = [];
let writeDelayMs = 0;
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function execute(name: string, params: Params): Promise<Result> {
  executed.push(`${name} ${JSON.stringify(params)}`);
  if (name === 'dsl_get_tempo_info') return { success: true, action: name, changes: { bpm: doc.tempo } };
  // Writes apply in the order they were sent, each after its own work, as the Core's writer does.
  const delay = writeDelayMs;
  await wait(delay);
  if (name === 'dsl_set_tempo') {
    const old = doc.tempo;
    doc.tempo = Number(params.bpm);
    doc.seq += 1;
    return { success: true, action: name, changes: { old_tempo: old, new_tempo: doc.tempo, coreSeq: doc.seq } };
  }
  if (name === 'scene_create') {
    doc.scenes.push(String(params.name));
    doc.seq += 1;
    return { success: true, action: name, changes: { sceneId: `scene-${doc.scenes.length}`, coreSeq: doc.seq } };
  }
  return { success: false, action: name };
}

jest.mock('../../services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      execute: (name: string, params: Params) => execute(name, params),
      isReadOnly: (name: string) => READ_ONLY.has(name),
      reloadsUi: () => false,
    }),
  },
}));

import { registerToolsMcpHandlers } from '../tools-mcp';

type Reply = { success: boolean; result: Result };

describe.each(['tools:execute', 'mcp:execute'])('%s: a repeated call', (channel) => {
  const send = (method: string, params: Params = {}): Promise<Reply> => {
    const handler = handlers.get(channel);
    if (!handler) throw Error(`${channel} is not registered`);
    return Promise.resolve(handler(null, method, params)).then(reply => reply as Reply);
  };

  beforeEach(() => {
    handlers.clear();
    doc.tempo = 120;
    doc.seq = 0;
    doc.scenes = [];
    executed = [];
    writeDelayMs = 0;
    registerToolsMcpHandlers();
  });

  it('tempo 127, 120, 127 one after another: the document ends at 127 and the third answer is its own', async () => {
    const first = await send('dsl_set_tempo', { bpm: 127 });
    const second = await send('dsl_set_tempo', { bpm: 120 });
    const third = await send('dsl_set_tempo', { bpm: 127 });
    expect(doc.tempo).toBe(127);
    expect(first.result.changes).toEqual({ old_tempo: 120, new_tempo: 127, coreSeq: 1 });
    expect(second.result.changes).toEqual({ old_tempo: 127, new_tempo: 120, coreSeq: 2 });
    expect(third.result.changes).toEqual({ old_tempo: 120, new_tempo: 127, coreSeq: 3 });
    expect(executed).toHaveLength(3);
  });

  it('tempo 127, 120, 127 sent while the first is still running: three writes, the last one lands', async () => {
    writeDelayMs = 20;
    const [first, second, third] = await Promise.all([
      send('dsl_set_tempo', { bpm: 127 }),
      send('dsl_set_tempo', { bpm: 120 }),
      send('dsl_set_tempo', { bpm: 127 }),
    ]);
    expect(doc.tempo).toBe(127);
    expect([first, second, third].map(r => r.result.changes?.coreSeq)).toEqual([1, 2, 3]);
    expect(executed).toHaveLength(3);
  });

  it('the same value set again after it was set: a second request, run and answered with its own seq', async () => {
    const first = await send('dsl_set_tempo', { bpm: 127 });
    const again = await send('dsl_set_tempo', { bpm: 127 });
    expect(first.result.changes?.coreSeq).toBe(1);
    expect(again.result.changes).toEqual({ old_tempo: 127, new_tempo: 127, coreSeq: 2 });
  });

  it('a read after a write answers the new value, every time', async () => {
    expect((await send('dsl_get_tempo_info')).result.changes).toEqual({ bpm: 120 });
    await send('dsl_set_tempo', { bpm: 127 });
    expect((await send('dsl_get_tempo_info')).result.changes).toEqual({ bpm: 127 });
    await send('dsl_set_tempo', { bpm: 96 });
    expect((await send('dsl_get_tempo_info')).result.changes).toEqual({ bpm: 96 });
    expect(executed.filter(e => e.startsWith('dsl_get_tempo_info'))).toHaveLength(3);
  });

  it('two concurrent identical creates make one; a create after it has finished makes a second', async () => {
    writeDelayMs = 20;
    const [a, b] = await Promise.all([
      send('scene_create', { name: 'Verse', bars: 4 }),
      send('scene_create', { name: 'Verse', bars: 8 }),
    ]);
    expect(doc.scenes).toEqual(['Verse']);
    expect(b).toBe(a);
    const later = await send('scene_create', { name: 'Verse', bars: 4 });
    expect(doc.scenes).toEqual(['Verse', 'Verse']);
    expect(later.result.changes).toEqual({ sceneId: 'scene-2', coreSeq: 2 });
  });

  it('a read between the two clicks does not split them: still one write', async () => {
    writeDelayMs = 20;
    const first = send('dsl_set_tempo', { bpm: 90 });
    const read = send('dsl_get_tempo_info');
    const second = send('dsl_set_tempo', { bpm: 90 });
    expect(await second).toBe(await first);
    await read;
    expect(executed.filter(e => e.startsWith('dsl_set_tempo'))).toHaveLength(1);
    expect(doc.seq).toBe(1);
  });

  it('a double click joins the call still running: one write, one answer for both', async () => {
    writeDelayMs = 20;
    const [a, b] = await Promise.all([send('dsl_set_tempo', { bpm: 90 }), send('dsl_set_tempo', { bpm: 90 })]);
    expect(b).toBe(a);
    expect(executed).toHaveLength(1);
    expect(doc.seq).toBe(1);
  });
});
