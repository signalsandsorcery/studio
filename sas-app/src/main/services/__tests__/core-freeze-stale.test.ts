/**
 * A frozen stem is marked stale after a change that invalidates it, and only then. The freeze state is derived from
 * the document: the record keeps a hash of what the stem was rendered from, and the state compares it with the same
 * hash of the document as it is now.
 *
 * Invalidating: the notes, the chain (a plugin added, removed, swapped, a parameter or its stored state), the role,
 * the project tempo, the scene's length in bars, its meter, and the engine's sample rate.
 * Not invalidating: the mix (fader, pan, mute, solo, bus), names, and a slot's on/off (the freeze's own switch).
 */

import { describe, expect, it, beforeEach, jest } from '@jest/globals';
import type { CoreDocument, CoreScene, CoreTrack } from '../core-document';

type Note = { start: number; dur: number; pitch: number; vel: number };
let mockDoc: CoreDocument | null = null;
let mockNotes: Note[] | null = [];
let mockRate: number | null = 48000;

jest.mock('../core-document-runtime', () => ({
  activeCoreDocument: () => (mockDoc ? { state: { id: 'core:/m/Song.sasproject' }, doc: mockDoc, store: {} } : null),
  peekCoreDocumentStore: () => ({
    getClips: async (ids: string[]) => (mockNotes === null ? { ok: false, errorCode: 'X', error: 'x' } : { ok: true, data: ids.map((id) => ({ id, notes: mockNotes })) }),
  }),
}));
jest.mock('../engine-sample-rate', () => ({ getEngineSampleRate: async () => mockRate }));

import { CORE_FREEZE_META_KEY, coreTrackFreezeState, freezeHashOf } from '../core-track-freeze';
import { V1_FREEZE_HASH } from '../convert/freeze-carry';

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

/** A document with one frozen track: the record is written as a freeze writes it, from the state at that moment. */
function frozenDocument(): { doc: CoreDocument; track: CoreTrack; scene: CoreScene } {
  const t = track();
  const s = scene(t);
  const doc = {
    seq: 1, committed: { generation: 1, lastSeq: 1 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 },
    project: { id: 'u1', name: 'Song', tempo: 120, meter: { num: 4, den: 4 }, decks: [{ id: 'loop-a', vcaDb: 0, scenes: [s] }], meta: {}, data: {} },
  } as unknown as CoreDocument;
  t.meta[CORE_FREEZE_META_KEY] = {
    freezeHash: freezeHashOf(t, NOTES, { bpm: 120, bars: 4, num: 4, den: 4, sampleRate: 48000 }),
    wavSha: 'f'.repeat(64), clipGainDb: -0.3, snapshot: { disabled: ['s1', 's2'] }, frozenAt: '2026-12-22T20:00:00.000Z',
  };
  // As the freeze leaves the chain: every slot it turned off.
  for (const slot of t.chain) slot.enabled = false;
  return { doc, track: t, scene: s };
}

type Change = (d: { doc: CoreDocument; track: CoreTrack; scene: CoreScene }) => void;

describe('a frozen stem and the changes that invalidate it', () => {
  beforeEach(() => {
    mockNotes = NOTES.map((n) => ({ ...n }));
    mockRate = 48000;
  });

  it('reads frozen and current when nothing it was rendered from has changed', async () => {
    mockDoc = frozenDocument().doc;
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: false, staleReasons: [] });
  });

  const invalidating: Array<[string, string[], Change]> = [
    ['the project tempo', ['tempo'], (d) => { d.doc.project.tempo = 121; }],
    ['a tempo change of a hundredth of a beat per minute', ['tempo'], (d) => { d.doc.project.tempo = 120.01; }],
    ['the scene made longer', ['tempo'], (d) => { d.scene.lengthBars = 8; }],
    ['the scene made shorter', ['tempo'], (d) => { d.scene.lengthBars = 2; }],
    ['the meter', ['tempo'], (d) => { d.scene.meter = { num: 3, den: 4 }; }],
    ['the engine sample rate', ['tempo'], () => { mockRate = 44100; }],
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
  ];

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
    expect(await coreTrackFreezeState('t1')).toMatchObject({ frozen: true, stale: true, staleReasons: ['role', 'chain', 'midi', 'tempo'] });
  });

  it('a record made while the clip could not be read never reads current, even while it still cannot be read', async () => {
    const d = frozenDocument();
    mockDoc = d.doc;
    const rec = d.track.meta[CORE_FREEZE_META_KEY] as { freezeHash: string };
    for (const slot of d.track.chain) slot.enabled = true;
    rec.freezeHash = freezeHashOf(d.track, null, { bpm: 120, bars: 4, num: 4, den: 4, sampleRate: 48000 });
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
