/**
 * An unfreeze takes away what the freeze put there and nothing else: the clips the freeze replaced come back where they
 * were, and a clip that was added to the track while it was frozen stays behind them.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { CoreAudioClip, CoreDocument, CoreTrack } from '../core-document';

type Intent = { command: string; params: Record<string, unknown> };
let mockDoc: CoreDocument | null = null;
let mockSubmitted: Intent[][] = [];

jest.mock('../core-document-runtime', () => ({
  activeCoreDocument: () => (mockDoc ? { state: { id: 'core:/m/Song.sasproject' }, doc: mockDoc, store: {} } : null),
  peekCoreDocumentStore: () => ({
    getClips: async (ids: string[]) => ({ ok: true, data: ids.map((id) => ({ id, notes: [{ start: 0, dur: 1, pitch: 60, vel: 100 }] })) }),
    getDocument: () => mockDoc,
    getSeenSeq: () => 99,
    getOpenEpoch: () => null,
    resync: async () => undefined,
  }),
}));
// No engine: a call that is not one of the two seams fails here, never on a port.
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: async () => { throw new Error('no engine in this test'); } }));
jest.mock('../engine-sample-rate', () => ({ getEngineSampleRate: async () => 48000 }));
jest.mock('../core-write-context', () => ({
  ...(jest.requireActual('../core-write-context') as Record<string, unknown>),
  submitCoreIntents: async (intents: Intent[]) => {
    mockSubmitted.push(intents);
    return { ok: true, data: {} };
  },
}));

import { CORE_FREEZE_CLIPS_META_KEY, CORE_FREEZE_META_KEY, _resetCoreFreezeForTests, _setCoreFreezeDepsForTests, coreUnfreezeTrack } from '../core-track-freeze';
import { setCurrentCoreProject, type CoreProjectState } from '../core-project-state';

const STEM = 'e'.repeat(64);
const clip = (id: string, sha: string, startFrames: number): CoreAudioClip =>
  ({ id, source: `audio/${sha}.wav`, rate: 48000, startFrames, offsetFrames: 0, lengthFrames: 4800, gainDb: -2, meta: {} }) as CoreAudioClip;

const stem = clip('stem', STEM, 0);
const first = clip('first', 'a'.repeat(64), 100);
const second = clip('second', 'b'.repeat(64), 9000);
const added = clip('added', 'c'.repeat(64), 20000);

function frozen(audioClips: CoreAudioClip[], kept: CoreAudioClip[]): CoreTrack {
  return {
    id: 't1', name: 'Loop', role: 'keys', busId: null, levelDb: 0, pan: 0, muted: false, soloed: false, clipId: 'c1',
    chain: [{ type: 'fx', id: 's1', enabled: false, fields: { identifier: 'builtin-reverb' } }],
    audioClips, data: {},
    meta: {
      [CORE_FREEZE_META_KEY]: { freezeHash: 'c1-0-0-0-0', wavSha: STEM, clipGainDb: 0, snapshot: { disabled: ['s1'] }, frozenAt: '2026-12-23T10:00:00.000Z' },
      [CORE_FREEZE_CLIPS_META_KEY]: kept,
    },
  } as unknown as CoreTrack;
}

function open(t: CoreTrack): void {
  mockDoc = {
    seq: 5, committed: { generation: 1, lastSeq: 5 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 },
    project: {
      id: 'u1', name: 'Song', tempo: 120, meter: { num: 4, den: 4 }, meta: {}, data: {},
      decks: [{ id: 'loop-a', vcaDb: 0, scenes: [{ id: 'sc1', name: 'Verse', lengthBars: 4, meter: { num: 4, den: 4 }, levelDb: 0, muted: false, buses: [], tracks: [t], meta: {}, chords: [], key: null, kind: { type: 'scene' }, data: {} }] }],
    },
  } as unknown as CoreDocument;
}

/** The track's clips once the batch is applied, as the engine applies it. */
function after(t: CoreTrack, intents: Intent[]): unknown[] {
  const clips: Array<Record<string, unknown>> = t.audioClips.map((c) => ({ ...c }) as unknown as Record<string, unknown>);
  for (const i of intents) {
    if (i.command === 'audioClip.remove') clips.splice(clips.findIndex((c) => c.id === i.params.clipId), 1);
    if (i.command === 'audioClip.insert') clips.splice(i.params.index as number, 0, i.params.clip as Record<string, unknown>);
  }
  return clips;
}

describe('the audio clips of a track that is unfrozen', () => {
  let swaps: Array<[string, Record<string, unknown>]>;

  beforeEach(() => {
    mockSubmitted = [];
    swaps = [];
    setCurrentCoreProject({ id: 'core:/m/Song.sasproject', path: '/m/Song.sasproject' } as unknown as CoreProjectState);
    _setCoreFreezeDepsForTests({
      engine: async () => ({ coreHostingCall: async (m: string, p: Record<string, unknown>) => { swaps.push([m, p]); return { ok: true, data: { success: true } }; } }) as never,
      stopPlayback: async () => undefined,
      notify: async () => undefined,
    });
  });
  afterEach(() => {
    _resetCoreFreezeForTests();
    setCurrentCoreProject(null);
    mockDoc = null;
  });

  it.each([
    ['a clip added while it was frozen stays, behind the ones put back', [stem, added], [first, second], [first, second, added]],
    ['also where the freeze replaced no clip', [stem, added], [], [added]],
    ['the stem is found by its file where it is not first', [added, stem], [first], [first, added]],
    ['the stem was deleted by hand: no other clip is taken for it', [added], [first], [first, added]],
    ['also where the freeze replaced no clip and the stem is gone', [added], [], [added]],
  ])('%s', async (_name, clips, kept, want) => {
    const t = frozen(clips as CoreAudioClip[], kept as CoreAudioClip[]);
    open(t);
    await coreUnfreezeTrack('t1');
    expect(swaps).toEqual([]);
    expect(mockSubmitted).toHaveLength(1);
    expect(after(t, mockSubmitted[0]!)).toEqual(want);
  });

  it('a track with its stem alone is unfrozen by the engine in one call', async () => {
    open(frozen([stem], []));
    await coreUnfreezeTrack('t1');
    expect(mockSubmitted).toEqual([]);
    expect(swaps.map(([m]) => m)).toEqual(['track.unfreezeSwap']);
  });

  // A record that stays calls the track frozen, and the next unfreeze would look for a stem that is gone.
  it.each([
    ['in the one call', [stem], []],
    ['in the batch that puts clips back', [stem], [first]],
  ])('its freeze records go with the freeze: %s', async (_name, clips, kept) => {
    open(frozen(clips as CoreAudioClip[], kept as CoreAudioClip[]));
    await coreUnfreezeTrack('t1');
    const removed = [...swaps.map(([, p]) => (p.meta as { remove: string[] }).remove), ...mockSubmitted.flat().filter((i) => i.command === 'meta.patch').map((i) => i.params.remove)];
    expect(removed).toEqual([[CORE_FREEZE_META_KEY, CORE_FREEZE_CLIPS_META_KEY]]);
  });
});
