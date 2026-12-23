/**
 * A frozen stem is marked stale after a change that invalidates it, and only then. The freeze state is derived from
 * the document: the record keeps a hash of what the stem was rendered from, and the state compares it with the same
 * hash of the document as it is now.
 *
 * Invalidating: the notes, the chain (a plugin added, removed, swapped, a parameter or its stored state), the role,
 * the project tempo, the scene's length in bars, its meter, and the engine's sample rate.
 * The last four are one part of the hash. A freeze that carries the four values it was made at names the one that
 * moved (`tempo`, `length`, `meter`, `rate`); a freeze without them (every older one) says `timing`.
 * Not invalidating: the mix (fader, pan, mute, solo, bus), names, and a slot's on/off (the freeze's own switch).
 */

import * as path from 'path';
import { describe, expect, it, beforeEach, afterEach, jest } from '@jest/globals';
import type { CoreDocument, CoreScene, CoreTrack } from '../core-document';

type Note = { start: number; dur: number; pitch: number; vel: number };
let mockDoc: CoreDocument | null = null;
let mockNotes: Note[] | null = [];
let mockRate: number | null = 48000;
/** The clip ids of every read of notes, one entry per read. */
let mockClipReads: string[][] = [];
let mockRateReads = 0;

jest.mock('../core-document-runtime', () => ({
  activeCoreDocument: () => (mockDoc ? { state: { id: 'core:/m/Song.sasproject' }, doc: mockDoc, store: {} } : null),
  peekCoreDocumentStore: () => ({
    basePoint: () => null,
    getClips: async (ids: string[]) => {
      mockClipReads.push([...ids]);
      return mockNotes === null ? { ok: false, errorCode: 'X', error: 'x' } : { ok: true, data: ids.map((id) => ({ id, notes: mockNotes })) };
    },
    getDocument: () => mockDoc,
    getSeenSeq: () => mockDoc?.seq ?? 0,
    getOpenEpoch: () => null,
    resync: async () => undefined,
  }),
}));
// No engine: a call that is not one of the seams fails here, never on a port.
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: async () => { throw new Error('no engine in this test'); } }));
jest.mock('../engine-sample-rate', () => ({ getEngineSampleRate: async () => { mockRateReads += 1; return mockRate; } }));

import {
  CORE_FREEZE_META_KEY, _resetCoreFreezeForTests, _setCoreFreezeDepsForTests, coreFreezeMarks, coreFreezeRecordOf, coreFreezeRecordValue,
  coreFreezeTrack, coreTrackFreezeState, freezeHashOf, type CoreFreezeRecord, type CoreFreezeTempo,
} from '../core-track-freeze';
import { V1_FREEZE_HASH } from '../convert/freeze-carry';
import { setCurrentCoreProject, type CoreProjectState } from '../core-project-state';
import { metaValueBytes, META_VALUE_MAX_BYTES } from '../core-meta';

const NOTES: Note[] = [60, 64, 67, 72].map((pitch, i) => ({ start: i, dur: 1, pitch, vel: 100 }));

function track(): CoreTrack {
  return {
    id: 't1', name: 'Lead', role: 'keys', busId: null, levelDb: 0, pan: 0, muted: false, soloed: false, clipId: 'c1',
    chain: [
      { type: 'instrument', id: 's1', enabled: true, fields: { identifier: 'builtin-synth', preset: 'warm-keys', stateRef: 'aaaa' } },
      { type: 'fx', id: 's2', enabled: true, fields: { identifier: 'builtin-reverb', mix: 0.2 } },
    ],
    audioClips: [], meta: {}, data: {},
  };
}

function scene(t: CoreTrack): CoreScene {
  return {
    id: 'sc1', name: 'Verse', lengthBars: 4, meter: { num: 4, den: 4 }, levelDb: 0, muted: false, buses: [], tracks: [t],
    meta: {}, chords: [] as unknown as CoreScene['chords'], key: null, kind: { type: 'scene' }, data: {},
  };
}

const TIMING: CoreFreezeTempo = { bpm: 120, bars: 4, num: 4, den: 4, sampleRate: 48000 };

/**
 * A document with one frozen track: the record is written as a freeze writes it, from the state at that moment.
 * `carriesTiming` false: as a freeze made before 2026-12-22 wrote it (the same hash, no values beside it).
 */
function frozenDocument(carriesTiming = true): { doc: CoreDocument; track: CoreTrack; scene: CoreScene } {
  const t = track();
  const s = scene(t);
  const doc = {
    seq: 1, committed: { generation: 1, lastSeq: 1 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 },
    project: { id: 'u1', name: 'Song', tempo: 120, meter: { num: 4, den: 4 }, decks: [{ id: 'loop-a', vcaDb: 0, scenes: [s] }], meta: {}, data: {} },
  } as unknown as CoreDocument;
  t.meta[CORE_FREEZE_META_KEY] = {
    freezeHash: freezeHashOf(t, NOTES, TIMING),
    wavSha: 'f'.repeat(64), clipGainDb: -0.3, snapshot: { disabled: ['s1', 's2'] }, frozenAt: '2026-12-22T20:00:00.000Z',
    ...(carriesTiming ? { timing: { ...TIMING } } : {}),
  };
  // As the freeze leaves the chain: every slot it turned off.
  for (const slot of t.chain) slot.enabled = false;
  return { doc, track: t, scene: s };
}

type Change = (d: { doc: CoreDocument; track: CoreTrack; scene: CoreScene }) => void;

/** `freezeHashOf(track(), NOTES, TIMING)` as the app before this change answered it (run against f33804e3). */
const PINNED_HASH = 'c1-b69087a9-65b42809-b5647e72-7b252c90';

describe('a frozen stem and the changes that invalidate it', () => {
  beforeEach(() => {
    mockNotes = NOTES.map((n) => ({ ...n }));
    mockRate = 48000;
    mockClipReads = [];
    mockRateReads = 0;
  });

  it('reads frozen and current when nothing it was rendered from has changed', async () => {
    mockDoc = frozenDocument().doc;
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: false, staleReasons: [] });
  });

  const invalidating: Array<[string, string[], Change]> = [
    ['a note moved', ['midi'], () => { mockNotes![1]!.start = 1.5; }],
    ['a note added', ['midi'], () => { mockNotes!.push({ start: 8, dur: 1, pitch: 76, vel: 90 }); }],
    ['a note removed', ['midi'], () => { mockNotes!.pop(); }],
    ['a velocity', ['midi'], () => { mockNotes![0]!.vel = 64; }],
    ['a note length', ['midi'], () => { mockNotes![0]!.dur = 0.5; }],
    ['the clip unreadable (never assumed unchanged)', ['midi'], () => { mockNotes = null; }],
    ['the instrument preset', ['chain'], (d) => { d.track.chain[0]!.fields.preset = 'glass-keys'; }],
    ["the instrument's stored state", ['chain'], (d) => { d.track.chain[0]!.fields.stateRef = 'bbbb'; }],
    ['an effect parameter', ['chain'], (d) => { d.track.chain[1]!.fields.mix = 0.5; }],
    ['an effect added', ['chain'], (d) => { d.track.chain.push({ type: 'fx', id: 's3', enabled: false, fields: { identifier: 'builtin-delay' } }); }],
    ['an effect removed', ['chain'], (d) => { d.track.chain.pop(); }],
    ['the effects reordered', ['chain'], (d) => { d.track.chain.reverse(); }],
    ['the instrument swapped', ['chain'], (d) => { d.track.chain[0] = { type: 'instrument', id: 's9', enabled: false, fields: { identifier: 'builtin-sampler' } }; }],
    ['the role', ['role'], (d) => { d.track.meta['app.role'] = 'bass'; d.track.role = 'bass'; }],
    ['tempo and notes together', ['midi', 'tempo'], (d) => { d.doc.project.tempo = 90; mockNotes![0]!.pitch = 61; }],
    ['tempo and length together', ['tempo', 'length'], (d) => { d.doc.project.tempo = 90; d.scene.lengthBars = 8; }],
    ['all four timing values and the role', ['role', 'tempo', 'length', 'meter', 'rate'], (d) => { d.track.role = 'bass'; d.track.meta['app.role'] = 'bass'; d.doc.project.tempo = 90; d.scene.lengthBars = 8; d.scene.meter = { num: 6, den: 8 }; mockRate = 96000; }],
  ];

  /** The four values of the hash's timing part: what moved, and the name a freeze that carries its values gives it. */
  const timing: Array<[string, string, Change]> = [
    ['the project tempo', 'tempo', (d) => { d.doc.project.tempo = 121; }],
    ['a tempo change of a hundredth of a beat per minute', 'tempo', (d) => { d.doc.project.tempo = 120.01; }],
    ['the scene made longer', 'length', (d) => { d.scene.lengthBars = 8; }],
    ['the scene made shorter', 'length', (d) => { d.scene.lengthBars = 2; }],
    ['the beats in a bar', 'meter', (d) => { d.scene.meter = { num: 3, den: 4 }; }],
    ['the beat unit', 'meter', (d) => { d.scene.meter = { num: 4, den: 8 }; }],
    ['the engine sample rate', 'rate', () => { mockRate = 44100; }],
    ['the engine sample rate no longer known', 'rate', () => { mockRate = null; }],
  ];

  it.each(timing)('stale after %s: a freeze that carries its timing values says "%s"', async (_name, reason, change) => {
    const d = frozenDocument();
    mockDoc = d.doc;
    change(d);
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: true, staleReasons: [reason] });
  });

  it.each(timing)('stale after %s: a freeze without them says "timing" (not "%s")', async (_name, _reason, change) => {
    const d = frozenDocument(false);
    mockDoc = d.doc;
    change(d);
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: true, staleReasons: ['timing'] });
  });

  it('a freeze without timing values is current while nothing moved: the hash is the same hash', async () => {
    mockDoc = frozenDocument(false).doc;
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: false, staleReasons: [] });
  });

  it('the hash itself is unchanged: version c1, the same four parts, the timing values in the same order', () => {
    expect(freezeHashOf(track(), NOTES, TIMING)).toBe(PINNED_HASH);
  });

  it.each<[string, (rec: { timing?: unknown }) => void]>([
    ['say another tempo than the hash was made of', (rec) => { rec.timing = { ...TIMING, bpm: 90 }; }],
    ['lack a value', (rec) => { rec.timing = { bpm: 120, bars: 4, num: 4, sampleRate: 48000 }; }],
    ['hold a value that is not a number', (rec) => { rec.timing = { ...TIMING, bars: '4' }; }],
    ['are not an object', (rec) => { rec.timing = 'fast'; }],
  ])('stored timing values that %s name nothing: the reason is "timing", and the freeze is current until something moves', async (_name, spoil) => {
    const d = frozenDocument();
    mockDoc = d.doc;
    spoil(d.track.meta[CORE_FREEZE_META_KEY] as { timing?: unknown });
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: false, staleReasons: [] });
    // The length moves, the tempo does not: values that are not the hash's own would name the tempo too.
    d.scene.lengthBars = 8;
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: true, staleReasons: ['timing'] });
  });

  it.each(invalidating)('stale after %s', async (_name, reasons, change) => {
    const d = frozenDocument();
    mockDoc = d.doc;
    change(d);
    const state = await coreTrackFreezeState('t1');
    expect(state).toMatchObject({ frozen: true, stale: true });
    expect(state.staleReasons).toEqual(reasons);
  });

  const harmless: Array<[string, Change]> = [
    ['the fader', (d) => { d.track.levelDb = -6; }],
    ['the pan', (d) => { d.track.pan = -0.5; }],
    ['mute and solo', (d) => { d.track.muted = true; d.track.soloed = true; }],
    ['the bus', (d) => { d.track.busId = 'b1'; }],
    ['the track name', (d) => { d.track.name = 'Lead 2'; }],
    ['the scene name and level', (d) => { d.scene.name = 'Chorus'; d.scene.levelDb = -3; }],
    ['the project name', (d) => { d.doc.project.name = 'Song 2'; }],
    ["a slot switched on or off (the freeze's own switch)", (d) => { d.track.chain[1]!.enabled = true; }],
    ['the notes read in another order', () => { mockNotes!.reverse(); }],
    ['another track in the scene', (d) => { d.scene.tracks.push({ ...track(), id: 't2', clipId: 'c2' }); }],
  ];

  it.each(harmless)('still current after %s', async (_name, change) => {
    const d = frozenDocument();
    mockDoc = d.doc;
    change(d);
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: false, staleReasons: [] });
  });

  it('a change undone reads current again: nothing is remembered but the record', async () => {
    const d = frozenDocument();
    mockDoc = d.doc;
    d.doc.project.tempo = 100;
    expect((await coreTrackFreezeState('t1')).stale).toBe(true);
    d.doc.project.tempo = 120;
    expect((await coreTrackFreezeState('t1')).stale).toBe(false);
  });

  it('a record written by another version of the hash reads stale in every part, never current', async () => {
    const d = frozenDocument();
    mockDoc = d.doc;
    const rec = d.track.meta[CORE_FREEZE_META_KEY] as { freezeHash: string };
    rec.freezeHash = rec.freezeHash.replace(/^c1-/, 'c0-');
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: true, staleReasons: ['role', 'chain', 'midi', 'timing'] });
  });

  it('a record made while the clip could not be read never reads current, even while it still cannot be read', async () => {
    const d = frozenDocument();
    mockDoc = d.doc;
    const rec = d.track.meta[CORE_FREEZE_META_KEY] as { freezeHash: string };
    for (const slot of d.track.chain) slot.enabled = true;
    rec.freezeHash = freezeHashOf(d.track, null, TIMING);
    mockNotes = null;
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: true, staleReasons: ['midi'] });
  });

  it('a stem carried in from a converted project is current as it is, whatever the document says now', async () => {
    const d = frozenDocument();
    mockDoc = d.doc;
    (d.track.meta[CORE_FREEZE_META_KEY] as { freezeHash: string }).freezeHash = V1_FREEZE_HASH;
    d.doc.project.tempo = 90;
    mockNotes!.pop();
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: false, staleReasons: [] });
  });

  it('a track that is not frozen is never stale', async () => {
    const d = frozenDocument();
    mockDoc = d.doc;
    delete d.track.meta[CORE_FREEZE_META_KEY];
    d.doc.project.tempo = 100;
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: false, stale: false, staleReasons: [] });
  });
});

describe('the freeze mark of every track, as a track list carries it', () => {
  beforeEach(() => {
    mockNotes = NOTES.map((n) => ({ ...n }));
    mockRate = 48000;
    mockClipReads = [];
    mockRateReads = 0;
  });

  /** Verse with a current freeze (t1), a live track (t2), a stale freeze (t3), a carried stem (t4), an older freeze (t5). */
  function five(): CoreDocument {
    const d = frozenDocument();
    const live = { ...track(), id: 't2', clipId: 'c2' };
    const stale = { ...track(), id: 't3', clipId: 'c3', meta: { [CORE_FREEZE_META_KEY]: { ...(d.track.meta[CORE_FREEZE_META_KEY] as object), timing: { ...TIMING, bars: 2 }, freezeHash: freezeHashOf(track(), NOTES, { ...TIMING, bars: 2 }) } } };
    const carried = { ...track(), id: 't4', clipId: 'c4', meta: { [CORE_FREEZE_META_KEY]: { ...(d.track.meta[CORE_FREEZE_META_KEY] as object), freezeHash: V1_FREEZE_HASH, timing: undefined } } };
    const older = { ...track(), id: 't5', clipId: 'c5', meta: { [CORE_FREEZE_META_KEY]: { ...(frozenDocument(false).track.meta[CORE_FREEZE_META_KEY] as object), freezeHash: freezeHashOf(track(), NOTES, { ...TIMING, sampleRate: 44100 }) } } };
    d.scene.tracks.push(live, stale, carried, older);
    return d.doc;
  }

  it('answers frozen, stale and the reasons for every track, the same as the single read', async () => {
    mockDoc = five();
    const marks = await coreFreezeMarks(mockDoc);
    expect(Object.fromEntries(marks)).toEqual({
      t1: { frozen: true, stale: false, staleReasons: [] },
      t2: { frozen: false, stale: false, staleReasons: [] },
      t3: { frozen: true, stale: true, staleReasons: ['length'] },
      t4: { frozen: true, stale: false, staleReasons: [] },
      t5: { frozen: true, stale: true, staleReasons: ['timing'] },
    });
    for (const [id, mark] of marks) {
      const one = await coreTrackFreezeState(id);
      expect({ frozen: one.frozen, stale: one.stale, staleReasons: one.staleReasons }).toEqual(mark);
    }
  });

  it('reads the notes of the judged tracks in one read and the rate once, however many are frozen', async () => {
    mockDoc = five();
    await coreFreezeMarks(mockDoc);
    expect(mockClipReads).toEqual([['c1', 'c3', 'c5']]);
    expect(mockRateReads).toBe(1);
  });

  it('reads nothing at all when no track needs judging', async () => {
    const d = frozenDocument();
    delete d.track.meta[CORE_FREEZE_META_KEY];
    mockDoc = d.doc;
    expect(Object.fromEntries(await coreFreezeMarks(d.doc))).toEqual({ t1: { frozen: false, stale: false, staleReasons: [] } });
    expect(mockClipReads).toEqual([]);
    expect(mockRateReads).toBe(0);
  });

  it('a clip that cannot be read marks its track stale, never current', async () => {
    mockDoc = five();
    mockNotes = null;
    const marks = await coreFreezeMarks(mockDoc);
    expect(marks.get('t1')).toEqual({ frozen: true, stale: true, staleReasons: ['midi'] });
    expect(marks.get('t3')).toEqual({ frozen: true, stale: true, staleReasons: ['midi', 'length'] });
  });
});

describe('a new freeze writes the timing values beside its hash', () => {
  const swaps: Array<{ method: string; params: Record<string, unknown> }> = [];

  beforeEach(() => {
    mockNotes = NOTES.map((n) => ({ ...n }));
    mockRate = 48000;
    swaps.length = 0;
    _resetCoreFreezeForTests();
    setCurrentCoreProject({ id: 'core:/m/Song.sasproject', path: '/m/Song.sasproject', openedAt: 1, readOnly: false, mode: 'readWrite' } as unknown as CoreProjectState);
    _setCoreFreezeDepsForTests({
      engine: async () => ({
        sceneRenderOnly: async () => ({ ok: true, data: { success: true, peakDb: -6, appliedTrimDb: 0, outputPath: '/m/Song.sasproject/stems/new.wav', pluginNotices: [] } }),
        sceneRenderCancel: async () => ({ ok: true, data: {} }),
        // The Core's swap: the record lands in the track's meta and the document moves on by one.
        coreHostingCall: async (method: string, params: Record<string, unknown>) => {
          swaps.push({ method, params });
          const set = (params.meta as { set?: Record<string, unknown> } | undefined)?.set ?? {};
          const t = mockDoc!.project.decks[0]!.scenes[0]!.tracks[0]!;
          if (method === 'track.freezeSwap') Object.assign(t.meta, JSON.parse(JSON.stringify(set)));
          mockDoc!.seq += 1;
          return { ok: true, data: { success: true } };
        },
      }),
      stopPlayback: async () => undefined,
      withRenderLock: (fn) => fn(),
      notify: async () => undefined,
      sha256: async () => 'a'.repeat(64),
      fileExists: () => false,
      now: () => new Date('2026-12-22T21:00:00.000Z'),
    });
  });

  afterEach(() => {
    _resetCoreFreezeForTests();
    setCurrentCoreProject(null);
  });

  function liveDocument(): { doc: CoreDocument; track: CoreTrack; scene: CoreScene } {
    const d = frozenDocument();
    delete d.track.meta[CORE_FREEZE_META_KEY];
    for (const slot of d.track.chain) slot.enabled = true;
    d.doc.project.tempo = 97;
    d.scene.lengthBars = 8;
    d.scene.meter = { num: 6, den: 8 };
    mockRate = 44100;
    return d;
  }

  it('the record sent with the swap carries tempo, length, meter and rate as they were hashed, and the hash covers them', async () => {
    const d = liveDocument();
    mockDoc = d.doc;
    const done = await coreFreezeTrack('t1');
    expect(done.rendered).toBe(true);
    const swap = swaps.find((s) => s.method === 'track.freezeSwap');
    const rec = (swap?.params.meta as { set: Record<string, CoreFreezeRecord> }).set[CORE_FREEZE_META_KEY]!;
    const made: CoreFreezeTempo = { bpm: 97, bars: 8, num: 6, den: 8, sampleRate: 44100 };
    expect(rec.timing).toEqual(made);
    expect(rec.freezeHash).toBe(freezeHashOf(track(), NOTES, made));
    expect(coreFreezeRecordOf(d.track)?.timing).toEqual(made);
    expect(done.state).toMatchObject({ frozen: true, stale: false, staleReasons: [] });
    // And so the freeze names what moves next.
    d.scene.lengthBars = 4;
    expect(await coreTrackFreezeState('t1')).toMatchObject({ stale: true, staleReasons: ['length'] });
    d.scene.lengthBars = 8;
    d.doc.project.tempo = 98;
    expect(await coreTrackFreezeState('t1')).toMatchObject({ stale: true, staleReasons: ['tempo'] });
  });

  it('a re-freeze whose render fails puts the old stem back with the timing values it was made at', async () => {
    const d = frozenDocument();
    mockDoc = d.doc;
    d.track.audioClips = [{ id: 'a1', source: `audio/${'f'.repeat(64)}.wav` }] as unknown as CoreTrack['audioClips'];
    d.doc.project.tempo = 90; // stale: the re-freeze renders
    _setCoreFreezeDepsForTests({
      engine: async () => ({
        sceneRenderOnly: async () => ({ ok: false, error: 'the render failed' }),
        sceneRenderCancel: async () => ({ ok: true, data: {} }),
        coreHostingCall: async (method: string, params: Record<string, unknown>) => {
          swaps.push({ method, params });
          mockDoc!.seq += 1;
          return { ok: true, data: { success: true } };
        },
      }),
      stopPlayback: async () => undefined,
      withRenderLock: (fn) => fn(),
      notify: async () => undefined,
      sha256: async () => 'a'.repeat(64),
      fileExists: () => true,
      now: () => new Date('2026-12-22T21:00:00.000Z'),
    });
    await expect(coreFreezeTrack('t1')).rejects.toThrow(/render failed/);
    const back = swaps.filter((s) => s.method === 'track.freezeSwap');
    expect(back).toHaveLength(1);
    expect(back[0]!.params.filePath).toBe(path.join(`/m/Song.sasproject/audio/${'f'.repeat(64)}.wav`));
    const rec = (back[0]!.params.meta as { set: Record<string, CoreFreezeRecord> }).set[CORE_FREEZE_META_KEY]!;
    expect(rec.timing).toEqual(TIMING);
    expect(rec.freezeHash).toBe(freezeHashOf(track(), NOTES, TIMING));
  });

  it('a record too long to carry them is written without them, whole otherwise, and says "timing"', () => {
    const base = { freezeHash: freezeHashOf(track(), NOTES, TIMING), wavSha: 'a'.repeat(64), clipGainDb: 0, frozenAt: '2026-12-22T21:00:00.000Z' };
    // A list of bypassed slots that fills the record's room to within the timing values' own length.
    const bare = (n: number): CoreFreezeRecord => ({ ...base, snapshot: { bypassed: Array.from({ length: n }, (_v, i) => `slot-${String(i).padStart(4, '0')}`) } });
    let n = 0;
    while (metaValueBytes(bare(n + 1)) <= META_VALUE_MAX_BYTES) n += 1;
    const slots = bare(n).snapshot;
    const bypassed = 'bypassed' in slots ? slots.bypassed : [];
    expect(metaValueBytes({ ...bare(n), timing: TIMING })).toBeGreaterThan(META_VALUE_MAX_BYTES);
    const tight = coreFreezeRecordValue({ ...base, timing: TIMING }, null, bypassed);
    expect(tight).toEqual(bare(n));
    expect(tight.timing).toBeUndefined();
    // With room, the same call keeps them.
    expect(coreFreezeRecordValue({ ...base, timing: TIMING }, null, bypassed.slice(0, 4)).timing).toEqual(TIMING);
    // And a record that fits neither way is still refused.
    expect(() => coreFreezeRecordValue({ ...base, timing: TIMING }, null, [...bypassed, 'slot-more-0001', 'slot-more-0002'])).toThrow(/would not fit/);
  });
});
