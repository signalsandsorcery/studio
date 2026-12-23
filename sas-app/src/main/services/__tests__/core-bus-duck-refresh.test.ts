/**
 * @jest-environment node
 *
 * A panel bus's Duck follows the scene's kicks (core-bus-duck-refresh.ts): which buses are listed, what is sent, and
 * what a refusal does. The sound of it is tests/e2e-electron/duck-follows-kicks.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const TICKS = 48_000;
const BASS = '@test/bass';
type Reply = { ok: boolean; data?: unknown; errorCode?: string; error?: string };

let scene: Record<string, unknown>;
let stackSeq: number | undefined;
let clips: { ok: boolean; data: Array<{ id: string; notes: Array<{ start: number; pitch: number; vel: number }> }> };
let answers: Reply[];
let held: Record<string, unknown>;
const sent: Array<Record<string, unknown>> = [];
const resync = jest.fn(async () => { stackSeq = (stackSeq ?? 0) + 1; });

jest.mock('../core-document-runtime', () => {
  const real = jest.requireActual('../core-document-runtime') as Record<string, unknown>;
  const doc = () => ({ project: { id: 'p', tempo: 120, decks: [{ id: 'd', scenes: [scene] }] }, undo: { stackSeq }, seq: 5 });
  return { ...real,
    activeCoreDocument: () => ({ doc: doc() }),
    peekCoreDocumentStore: () => ({ getClips: async () => clips, resync, getDocument: doc, getSeenSeq: () => 5 }) };
});
jest.mock('../core-document', () => {
  const real = jest.requireActual('../core-document') as Record<string, unknown>;
  return { ...real,
    coreScenes: () => [{ scene }],
    findCoreScene: (_p: unknown, id: string) => (id === scene.id ? { scene } : null) };
});

import { CORE_BUS_DUCK_HANDLERS, coreBusDuckRefreshRows } from '../core-bus-duck-refresh';
import { coreHostingKit } from '../core-plugin-hosting';

const track = (id: string, owner: string, role: string, busId: string | null) =>
  ({ id, name: id, clipId: `clip-${id}`, busId, role, meta: { 'app.owner': owner, 'app.role': role }, chain: [] });
const bus = (id: string, type = 'ducker') => ({ id, chain: [{ id: `${id}-slot`, type, enabled: true, fields: {} }] });
const kicksAt = (...beats: number[]) => { clips = { ok: true, data: [{ id: 'clip-kick', notes: beats.map((b) => ({ start: b * TICKS, pitch: 36, vel: 100 })) }] }; };
const knobs = (k: Record<string, unknown>) => { (scene.meta as Record<string, unknown>)['app.busDuck'] = { b1: k }; };
const refresh = (sceneId = 's1', pluginId = BASS) => CORE_BUS_DUCK_HANDLERS.refreshPanelBusSidechain({ pluginId, activeSceneId: null, projectRef: 'core:x' } as never, [sceneId]);

beforeEach(() => {
  scene = { id: 's1', name: 'Verse', lengthBars: 2, meter: { num: 4, den: 4 }, meta: {}, data: {},
    buses: [bus('b1')], tracks: [track('bass', BASS, 'bass', 'b1'), track('kick', '@test/drums', 'kick', null)] };
  knobs({ source: 'kicks', length: '1/4' });
  stackSeq = 7;
  answers = [];
  held = { present: true, amount: 0.6, presetId: 'hard' };
  sent.length = 0;
  resync.mockClear();
  kicksAt(1, 3);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(coreHostingKit, 'facadeRead').mockImplementation((async () => ({ ok: true, data: held })) as never);
  jest.spyOn(coreHostingKit, 'hostingWrite').mockImplementation((async (_c: unknown, _m: unknown, _a: unknown, fn: () => Promise<unknown>) => fn()) as never);
  jest.spyOn(coreHostingKit, 'facade').mockImplementation((async (_c: unknown, method: string, params: Record<string, unknown>) => {
    sent.push({ method, ...params });
    return answers.shift() ?? { ok: true, data: { success: true } };
  }) as never);
});
afterEach(() => { jest.restoreAllMocks(); });

describe('the list of Ducks that follow the scene', () => {
  it('names the panel and scene of a Duck made here', () => {
    expect(coreBusDuckRefreshRows()).toEqual([{ pluginId: BASS, sceneId: 's1', sidechain: true }]);
  });

  it.each<[string, () => void]>([
    ['a converted Duck keeps the times it came with', () => knobs({ source: 'kicks', literalOnsets: true })],
    ['a Duck with no record of its settings', () => { scene.meta = {}; }],
    ['a Duck whose record does not name its source', () => knobs({ length: '1/4' })],
    ['a bus with no Duck', () => { scene.buses = [bus('b1', 'motion')]; }],
    ['a bus two panels share', () => { (scene.tracks as unknown[]).push(track('x', '@test/other', 'bass', 'b1')); }],
    ['a bus no track is on', () => { scene.tracks = []; }],
  ])('leaves out: %s', async (_name, arrange) => {
    arrange();
    expect(coreBusDuckRefreshRows()).toEqual([]);
    await refresh();
    expect(sent).toEqual([]);
  });
});

describe('one refresh', () => {
  it('sends the kicks as they are now, off the undo stack, with the Duck\'s own amount and preset', async () => {
    kicksAt(0, 2.5);
    await refresh();
    expect(sent).toEqual([{ method: 'panelBus.setSidechain', panelBusId: 'b1', amount: 0.6, presetId: 'hard',
      onsetsQn: [0, 2.5], onsetVels: [1, 1], duckLengthQn: 1, loopLengthQn: 8, derived: true, derivedBasis: 7 }]);
  });

  it('a grid follows the scene\'s length, and a bar-long dip its meter', async () => {
    knobs({ source: 'four-floor', length: 'bar' });
    scene.lengthBars = 1;
    scene.meter = { num: 3, den: 4 };
    await refresh();
    expect(sent).toEqual([expect.objectContaining({ onsetsQn: [0, 1, 2], duckLengthQn: 3, loopLengthQn: 3 })]);
  });

  it('the last kick is gone: the Duck has nothing to follow', async () => {
    kicksAt();
    await refresh();
    expect(sent).toEqual([expect.objectContaining({ onsetsQn: [] })]);
  });

  it('notes that cannot be read leave the Duck as it is', async () => {
    clips = { ok: false, data: [] };
    await refresh();
    expect(sent).toEqual([]);
  });

  it('writes nothing on another panel\'s bus, an unknown scene, a Duck taken out, or a core with no basis', async () => {
    await refresh('s1', '@test/drums');
    await refresh('gone');
    held = { present: false };
    await refresh();
    held = { present: true, amount: 0.6, presetId: 'hard' };
    stackSeq = undefined;
    await refresh();
    expect(sent).toEqual([]);
  });

  it('a document that moved under it is read and derived once more, then dropped', async () => {
    const stale: Reply = { ok: false, errorCode: 'DERIVED_STALE', error: 'stale' };
    answers = [stale];
    await refresh();
    expect(sent.map((s) => s.derivedBasis)).toEqual([7, 8]);
    expect(resync).toHaveBeenCalledTimes(1);
    sent.length = 0;
    answers = [stale, stale, stale];
    await refresh();
    expect(sent).toHaveLength(2);
  });
});
