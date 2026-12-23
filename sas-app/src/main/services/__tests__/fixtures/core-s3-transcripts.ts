// Generated examples for public Studio tests. No recorded messages or external dependencies.
type Json = Record<string, unknown>;
const key = (n: number) => '56200000-0000-4000-8000-' + String(n).padStart(12, '0');
export const IDS = Object.freeze({
  // The public S7 fixture addresses the verse and drum bus by literal ID.
  project: key(1), verse: '11111111-1111-4111-8111-111111111111', chorus: key(3), transition: key(4),
  bass: key(5), drums: key(6), lead: key(7), lead2: key(8), chorusPad: key(9),
  drumBus: '44444444-4444-4444-8444-444444444444', slotBassSynth: key(11), slotLeadSynth: key(12),
  slotReverb: key(13), slotSampler: key(14), clipBass: key(15), clipDrums: key(16), clipLead: key(17),
});
export const PACKAGE_PATH = '/synthetic/fixture.sasproject';
export const PROJECT_REF_ID = 'core:' + PACKAGE_PATH;

function model() {
  const strip = () => ({ levelDb: 0, muted: false, soloed: false });
  const slot = (id: string, type: string) => ({ id, type, enabled: true });
  const track = (id: string, name: string, role: string, clipId: string, chain: Json[] = []) => ({
    id, name, role, clipId, chain, ...strip(), kind: 'midi', pan: 0, busId: null,
    audioClips: [], meta: {}, data: {},
  });
  const scene = (id: string, name: string, lengthBars: number, num = 4) => ({
    id, name, lengthBars, meter: { num, den: 4 }, levelDb: 0, muted: false,
    tracks: [], buses: [], meta: {}, data: {}, kind: { type: 'scene' },
    chords: { locked: false, seed: null, segments: [] },
  });
  // Identifiers are strings for document lookups only. No plug-in is loaded.
  const instrument = (id: string, identifier: string) => ({
    ...slot(id, 'external'), identifier, format: 'vst3', stateRef: null,
  });
  const effect = (id: string, builtin: string) => ({
    ...slot(id, 'tracktion'), builtin, params: {}, settings: {},
  });
  const bass = track(IDS.bass, 'Bass', 'bass', IDS.clipBass,
    [instrument(IDS.slotBassSynth, 'VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b')]);
  bass.levelDb = -6;
  const lead = track(IDS.lead, 'Synth Lead', 'synth', IDS.clipLead,
    [instrument(IDS.slotLeadSynth, 'VST3-Surge XT-9f8e7d6c-1a2b3c4d'),
      effect(IDS.slotReverb, 'reverb'), effect(key(20), 'delay'), { ...effect(key(21), 'reverb'), enabled: false }]);
  const drums = {
    ...track(IDS.drums, 'Drums', 'drums', IDS.clipDrums, [{ ...slot(IDS.slotSampler, 'sampler'), zones: [] }]),
    busId: IDS.drumBus,
    data: { 'sas:drum/pattern': { ref: 'plugin-data/abc.json', blobs: [], ids: [], undo: true } },
  };
  const verse = {
    ...scene(IDS.verse, 'Verse', 4),
    key: { tonic: 'C', mode: 'major' },
    chords: { locked: true, seed: 7, segments: [
      { start: 0, end: 192000, root: 'C', quality: 'maj' },
      { start: 192000, end: 384000, root: 'F', quality: 'maj' },
      { start: 384000, end: 768000, root: 'G', quality: 'maj' },
    ] },
    buses: [{ ...strip(), id: IDS.drumBus, generatorType: 'drum', chain: [] }],
    tracks: [bass, drums, lead, { ...track(IDS.lead2, 'Synth Lead 2', 'synth', key(18)), muted: true }],
  };
  const chorus = {
    ...scene(IDS.chorus, 'Chorus', 8, 3), key: { tonic: 'A', mode: 'minor' },
    tracks: [track(IDS.chorusPad, 'Pad', 'pads', key(19))],
  };
  const transition = {
    ...scene(IDS.transition, 'Verse to Chorus', 2),
    kind: { type: 'transition', from: IDS.verse, to: IDS.chorus },
  };
  const project = {
    id: IDS.project, name: 'Song', tempo: 120, meter: { num: 4, den: 4 }, meta: {}, data: {},
    decks: [{ id: 'loop-a', vcaDb: 0, scenes: [verse, chorus, transition] },
      { id: 'loop-b', vcaDb: 0, scenes: [] }],
  };
  return { project, bass, lead };
}
export function songProject(): Json { return model().project; }
export function withName(name: string): Json { return { ...songProject(), name }; }
export function withTrackLevel(levelDb: number): Json {
  const { project, bass } = model();
  bass.levelDb = levelDb;
  return project;
}
export function preC8aProject(): Json {
  const omit = new Set(['meta', 'chords', 'key', 'kind', 'data']);
  return JSON.parse(JSON.stringify(songProject(), (k, v) => omit.has(k) ? undefined : v));
}

type Options = {
  seq: number; project?: Json; generation?: number; lastSeq?: number;
  mode?: string; readOnly?: string | null; activeA?: string | null;
  loopRange?: { startSec: number; endSec: number } | null;
};
export function snapshot({ seq, project = songProject(), generation = 1, lastSeq = seq,
  mode = 'readWrite', readOnly = null, activeA = IDS.verse, loopRange = null }: Options): Json {
  return {
    seq, committed: { generation, lastSeq }, mode, readOnly,
    // Round-trip a JSON message in both Node and the browser test environment.
    project: JSON.parse(JSON.stringify(project)) as Json,
    session: {
      decks: { 'loop-a': { activeSceneId: activeA, muted: false }, 'loop-b': { activeSceneId: null, muted: false } },
      transport: { loopRange: loopRange && { ...loopRange } },
    },
  };
}
export function clipsReply(rows: readonly { id: string; notes: readonly [number, number, number, number][] }[]): Json {
  return { clips: rows.map(({ id, notes }) => ({
    id, notes: notes.map(([start, dur, pitch, vel]) => ({ start, dur, pitch, vel })),
  })) };
}
export const SCOPE = Object.freeze({
  trackLevel: (id: string) => 'track:' + id + ':levelDb',
  trackName: (id: string) => 'track:' + id + ':name',
  clipNotes: (id: string) => 'clip:' + id + ':notes',
  tempo: () => 'project:tempo',
});
export function intentApplied(seq: number, scope: readonly string[], actor = 'app', command = 'mix.setLevel'): Json {
  return { seq, scope: [...scope], actor, command };
}
type Reply = { dir: 'reply'; method: 'project.snapshot' | 'project.clips' };
export type TranscriptLine =
  | { dir: 'event'; method: string; params: Json }
  | (Reply & { result: Json })
  | (Reply & { error: { errorCode: string; error: string } });

function burst(): TranscriptLine[] {
  const { project, lead, bass } = model();
  bass.levelDb = -3;
  lead.name = 'Lead B';
  const method = 'event.intentApplied';
  return [
    { dir: 'event', method, params: intentApplied(4, [SCOPE.trackLevel(IDS.bass)]) },
    { dir: 'event', method, params: intentApplied(5, [SCOPE.clipNotes(IDS.clipLead)], 'agent:run-1', 'clip.editNotes') },
    { dir: 'event', method, params: intentApplied(6, [SCOPE.trackName(IDS.lead)], 'cli', 'track.rename') },
    { dir: 'reply', method: 'project.snapshot', result: snapshot({ seq: 6, project }) },
    { dir: 'event', method: 'event.sceneActivated', params: { deckId: 'loop-a', sceneId: IDS.chorus } },
    { dir: 'reply', method: 'project.snapshot', result: snapshot({ seq: 6, project, activeA: IDS.chorus }) },
  ];
}
function freezeTree<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
  return value;
}
export const TRANSCRIPT_THREE_ACTORS: readonly TranscriptLine[] = freezeTree(burst());
