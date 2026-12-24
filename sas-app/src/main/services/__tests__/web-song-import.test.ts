/** A file the Web really writes, read by the Web's own reader, as the edits that make the same song on Desktop. */
import { describe, expect, it } from '@jest/globals';
import { asArrangementId, seedDoc, validateDoc, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { buildSasplayZip } from '../../../renderer/services/browserSasplayExport';
import { parseSasplayZip } from '../../../renderer/services/browserSasplayImport';
import { sliderToDb } from '../../../shared/utils/volume-conversion';
import { parseCoreClips, parseCoreSnapshot } from '../core-document';
import { coreAltGroupsForScene } from '../core-alt-groups';
import { legacyFromCore } from '../core-chords';
import { planWebSongImport, type WebSong, type WebSongPlan } from '../web-song-import';

const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';
const LOOPS = '@signalsandsorcery/loops';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const track = (id: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, pluginId: SYNTH, sceneId: 'verse', name: id, role: 'lead', contentType: 'midi', volume: 0.75, pan: 0, muted: false, soloed: false, ...more,
});
const note = (pitch: number, startBeat: number, more: Record<string, unknown> = {}) => ({ pitch, startBeat, durationBeats: 0.5, velocity: 90, ...more });
const verse = {
  id: 'verse', name: 'Verse', color: '#7a5cff', genre: 'lofi', contractPrompt: 'warm lofi', key: { tonic: 'A', mode: 'minor' },
  chords: ['A:min7', 'A:min7', 'F', '-', 'C:maj', 'C:maj', 'G:7', 'G:7'], bars: 2, timeSignature: '4/4', levelDb: -3,
  panelBuses: { [SYNTH]: { volumeDb: -6, muted: false, soloed: true }, [BASS]: { volumeDb: 0, muted: false, soloed: false }, unused: { volumeDb: -9, muted: false, soloed: false } },
};

/** Through a real file and the Web's own reader. */
function read(input: { scenes?: Record<string, unknown>[]; tracks?: Record<string, unknown>[]; arrangement?: ArrangementDoc; beatsPerBar?: number }): WebSong {
  const file = buildSasplayZip({ projectId: 'web-1', projectName: 'My song', bpm: 92.5, activeSceneId: 'verse', scenes: [verse], ...input });
  const parsed = parseSasplayZip(file.bytes);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.project;
}
function plan(song: WebSong): WebSongPlan {
  const r = planWebSongImport(song);
  if (!r.ok) throw new Error(r.error);
  return r.plan;
}
/** The planned scenes as the app reads them back from the core, with the core's own rules on ids checked. */
function opened(p: WebSongPlan) {
  const scenes = p.scenes.map((i) => i.params.scene as Record<string, unknown>);
  const snapshot = parseCoreSnapshot({
    seq: 1, committed: { generation: 1, lastSeq: 1 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 }, stale: false,
    session: { decks: { 'loop-a': { activeSceneId: p.activeSceneId, muted: false }, 'loop-b': { activeSceneId: null, muted: false } }, transport: { loopRange: null } },
    project: { id: 'p', name: p.name, tempo: 120, meter: { num: 4, den: 4 }, meta: {}, data: {}, decks: [{ id: 'loop-a', vcaDb: 0, scenes }, { id: 'loop-b', vcaDb: 0, scenes: [] }] },
  }, 0);
  if (!snapshot.ok) throw new Error(`${snapshot.path}: ${snapshot.why}`);
  expect(snapshot.value.warnings).toEqual([]);
  const clips = parseCoreClips({ clips: p.scenes.flatMap((i) => i.params.clips as unknown[]) });
  if (!clips.ok) throw new Error(`${clips.path}: ${clips.why}`);
  const all = snapshot.value.project.decks[0].scenes;
  const ids = all.flatMap((s) => [s.id, ...s.buses.map((b) => b.id), ...s.tracks.flatMap((t) => [t.id, t.clipId])]);
  expect(new Set(ids).size).toBe(ids.length);
  for (const id of ids) expect(id).toMatch(UUID);
  for (const s of all) for (const t of s.tracks) expect(t.busId === null || s.buses.some((b) => b.id === t.busId)).toBe(true);
  expect(clips.value.map((c) => c.id).sort()).toEqual(all.flatMap((s) => s.tracks.map((t) => t.clipId)).sort());
  return { scenes: all, notes: (clipId: string) => clips.value.find((c) => c.id === clipId)?.notes };
}

describe('a Web song as a new desktop project', () => {
  it('has the same tempo, scene, chords, levels, tracks and notes', () => {
    const p = plan(read({ tracks: [
      track('Lead', { volume: 0.5, pan: -0.25, muted: true, midiClip: { notes: [note(60, 0), note(64, 1.5, { velocity: 90.4, durationBeats: 1 / 3 })] } }),
      track('Low', { pluginId: BASS, role: 'bass', soloed: true }),
    ] }));
    expect(p.name).toBe('My song');
    expect(p.setup).toEqual([{ command: 'project.setTempo', params: { bpm: 92.5 } }]);
    expect(p.scenes.map((i) => [i.command, i.params.deckId, i.params.index])).toEqual([['scene.insert', 'loop-a', 0]]);
    const { scenes: [scene], notes } = opened(p);
    expect(p.activeSceneId).toBe(scene.id);
    expect(scene).toMatchObject({ name: 'Verse', lengthBars: 2, meter: { num: 4, den: 4 }, levelDb: -3, key: { tonic: 'A', mode: 'minor' }, meta: { 'app.color': '#7a5cff', 'app.genre': 'lofi' } });
    expect(legacyFromCore(scene)?.chords.map((c) => `${c.position} ${c.root}:${c.quality}`))
      .toEqual(['0 A:min7', '1 A:min7', '2 F:maj', '4 C:maj', '5 C:maj', '6 G:7', '7 G:7']);
    expect(p.prompts).toEqual([{ sceneId: scene.id, prompt: 'warm lofi' }]);

    const [lead, low] = scene.tracks;
    expect(lead).toMatchObject({ name: 'Lead', role: 'lead', pan: -0.25, muted: true, soloed: false, meta: { 'app.owner': SYNTH } });
    expect(lead.levelDb).toBeCloseTo(sliderToDb(0.5), 9);
    expect(low).toMatchObject({ name: 'Low', levelDb: 0, muted: false, soloed: true, busId: null, meta: { 'app.owner': BASS } });
    expect(notes(lead.clipId)).toEqual([{ start: 0, dur: 24000, pitch: 60, vel: 90 }, { start: 72000, dur: 16000, pitch: 64, vel: 90 }]);
    expect(notes(low.clipId)).toEqual([]);
    // One bus: the panel with a level of its own. An untouched one, and one without tracks, are not made.
    expect(scene.buses).toMatchObject([{ id: lead.busId, levelDb: -6, muted: false, soloed: true }]);
  });

  it('keeps alternatives, the order of the rows, voices and fades, under new ids', () => {
    const voice = (voiceIndex: number) => ({ family: 'bassVoice', groupId: 'Low', voiceIndex, label: `v${voiceIndex}`, partition: 'split' });
    const cross = (slot: string, partnerDbId: string) => ({ groupId: 'x1', slot, partnerDbId, sourceTrackDbId: 'gone', sourceSceneId: 'verse', sourceName: 'A', soundLabel: 'Bright', sliderPos: 0.75 });
    const p = plan(read({ tracks: [
      track('A', { altGroupId: 'g', altGroupOrder: 0, rowOrder: 2, crossfade: cross('origin', 'B') }),
      track('B', { altGroupId: 'g', altGroupOrder: 1, rowOrder: 0, crossfade: cross('target', 'A') }),
      track('C', { rowOrder: 1 }),
      track('Low', { pluginId: BASS, voice: voice(0) }), track('High', { pluginId: BASS, voice: voice(1) }),
    ] }));
    const { scenes: [scene] } = opened(p);
    const id = Object.fromEntries(scene.tracks.map((t) => [t.name, t.id]));
    const [group, ...others] = coreAltGroupsForScene(scene);
    expect(others).toEqual([]);
    expect(group.members.map((m) => m.dbId)).toEqual([id.A, id.B]);
    const data = (key: string) => p.panelData.find((d) => d.key === key);
    expect(data('panelTrackOrder')).toEqual({ pluginId: SYNTH, sceneId: scene.id, key: 'panelTrackOrder', value: [id.B, id.C, id.A] });
    expect(data(`track:${id.High}:bassVoice`)).toMatchObject({ pluginId: BASS, value: { groupId: id.Low, voiceIndex: 1, label: 'v1', partition: 'split' } });
    const [a, b] = ['A', 'B'].map((n) => data(`track:${id[n]}:crossfade`)?.value as Record<string, unknown>);
    expect(a).toMatchObject({ slot: 'origin', partnerDbId: id.B, sourceTrackDbId: '', sourceSceneId: scene.id, sliderPos: 0.75 });
    expect(b).toMatchObject({ slot: 'target', partnerDbId: id.A });
    expect(a.groupId).toBe(b.groupId);
  });

  it('keeps the arrangement, without what was left out, and it is a valid one', () => {
    const home = (id: string) => ({ id, name: id, role: null, homeSceneId: 'verse' });
    const names = ['Lead', 'Other', 'Loop'];
    const doc = seedDoc({ scenes: [{ id: 'verse', name: 'Verse', loopBars: 2, meter: '4/4' }], tracks: names.map(home) } as never, null,
      { arrangementId: asArrangementId('arr'), projectId: 'web-1', name: 'Arrangement' });
    const instances = Object.fromEntries(Object.entries(doc.instances).map(([id, i]) => [id, { ...i, altPicks: { g: 1 } }]));
    // Every track has a lane of its own, 3 dB down.
    const variants = Object.fromEntries(Object.entries(doc.variants).map(([id, v]) => [id, { ...v, layers: Object.fromEntries(names.map((n) => [n, { gainDb: -3 }])) }]));
    const arrangement = { ...doc, instances, variants, layout: { sceneOrder: ['verse'], trackOrder: { verse: ['Loop', 'Lead', 'Other'] } } } as unknown as ArrangementDoc;
    const p = plan(read({ tracks: [
      track('Lead', { altGroupId: 'g', altGroupOrder: 0 }), track('Other', { altGroupId: 'g', altGroupOrder: 1 }),
      track('Loop', { pluginId: LOOPS, contentType: 'sample' }),
    ], arrangement }));
    const { scenes: [scene] } = opened(p);
    const made = { ...p.arrangement, projectId: 'new' } as ArrangementDoc;
    expect(validateDoc(made)).toEqual([]);
    expect(Object.values(made.instances).map((i) => i.altPicks)).toEqual([{ [coreAltGroupsForScene(scene)[0].groupId]: 1 }]);
    expect(Object.values(made.variants).map((v) => v.sceneId)).toEqual([scene.id]);
    expect(made.layout?.trackOrder).toEqual({ [scene.id]: scene.tracks.map((t) => t.id) });
    expect(Object.values(made.variants).flatMap((v) => Object.keys(v.layers)).sort()).toEqual(scene.tracks.map((t) => t.id).sort());
    expect(Object.values(made.variants).flatMap((v) => Object.values(v.layers))).toEqual([{ gainDb: -3 }, { gainDb: -3 }]);
    expect(JSON.stringify(made)).not.toMatch(/"(Loop|Lead|Other|verse|web-1|arr)"/);
  });

  it('says what has no place on Desktop, by name, and loses nothing else', () => {
    const p = plan(read({
      scenes: [{ ...verse, frozen: true, chords: ['A:min', 'what', 'A:min', 'A:min', 'A:min', 'A:min', 'A:min', 'A:min'] }],
      tracks: [
        track('Lead', { meta: { presetId: 'web-warm-pad' }, midiClip: { notes: [note(60, 0, { channel: 3 })] } }),
        track('Loop', { pluginId: LOOPS, contentType: 'sample' }),
      ],
    }));
    const { scenes: [scene], notes } = opened(p);
    expect(scene.tracks.map((t) => t.name)).toEqual(['Lead']);
    expect(notes(scene.tracks[0].clipId)).toHaveLength(1);
    expect(p.instruments).toEqual([{ trackId: scene.tracks[0].id, sceneId: scene.id, pluginId: SYNTH, webSound: 'web-warm-pad' }]);
    expect(Object.fromEntries(p.left.map((l) => [l.kind, l.names]))).toEqual({ frozen: ['Verse'], chords: ['Verse'], audio: ['Loop'], channel: ['Lead'], sound: ['Lead'] });
    for (const l of p.left) expect(l.message).toMatch(/^[A-Z].*\.$/);
    expect(plan(read({ tracks: [] })).left).toEqual([]);
  });

  it('makes a call only for ducking, Motion and curves that are heard, and names what it cannot read', () => {
    const song = read({ scenes: [verse], tracks: [track('Lead'), track('Pad')] });
    const with_ = (bus: Record<string, unknown>, volumeLane?: unknown) => {
      const p = plan({ ...song,
        scenes: song.scenes.map((s) => ({ ...s, panelBuses: { [SYNTH]: { volumeDb: 0, muted: false, soloed: false, ...bus } } })),
        tracks: song.tracks.map((t, i) => (i === 0 && volumeLane !== undefined ? { ...t, meta: { volumeLane } } : t)) });
      return [p.panelCalls.map((c) => c.method), p.left.find((l) => l.kind === 'shape')?.names ?? []];
    };
    expect(with_({})).toEqual([[], []]);
    expect(with_({ duck: { amount: 0, presetId: 'classic' }, motion: { amount: 0 } }, [])).toEqual([[], []]);
    expect(with_({ duck: { amount: 0.5, presetId: 'classic' } }, [{ time: 0, db: -6 }])).toEqual([['setPanelBusSidechain', 'setTrackVolumeAutomation'], []]);
    expect(with_({ duck: { amount: 0.5, presetId: 'unheard of' }, motion: 'x' }, 'y')).toEqual([[], ['Verse: Synths', 'Lead']]);
  });

  it('names the tracks and the panels that had effects', () => {
    const fx = [{ pluginId: 'web-reverb', enabled: true, params: { mix: 0.5, decaySec: 3 } }];
    const bus = { volumeDb: 0, muted: false, soloed: false, fx };
    const p = plan(read({ scenes: [{ ...verse, panelBuses: { [SYNTH]: bus, [BASS]: bus } }], tracks: [track('Lead', { meta: { fx } }), track('Pad', { meta: { fx: [] } })] }));
    // The bass panel has no tracks, so its effects were heard by nobody.
    expect(p.left.find((l) => l.kind === 'effects')?.names).toEqual(['Verse: Synths', 'Lead']);
    expect(opened(p).scenes[0].buses).toEqual([]);
  });

  it('keeps the meter of the song and of each scene, and one chord a bar in the short form', () => {
    const p = plan(read({ beatsPerBar: 3, scenes: [{ ...verse, timeSignature: '6/8', chords: ['A:min', 'F:maj'] }, { ...verse, id: 'two', name: undefined, timeSignature: undefined, chords: [] }] }));
    expect(p.setup[1]).toEqual({ command: 'project.setMeter', params: { num: 3, den: 4 } });
    const { scenes: [six, plain] } = opened(p);
    expect(six.meter).toEqual({ num: 6, den: 8 });
    expect(six.chords.segments.map((s) => [s.root, s.start, s.end])).toEqual([['A', 0, 144000], ['F', 144000, 288000]]);
    expect(plain).toMatchObject({ name: 'Scene 2', meter: { num: 3, den: 4 }, chords: { segments: [] } });
  });

  it('refuses a song a project cannot hold before anything is made', () => {
    const song = read({ tracks: [track('Lead')] });
    const refused = (more: Partial<WebSong>) => { const r = planWebSongImport({ ...song, ...more }); return r.ok ? null : r.error; };
    expect(refused({ scenes: [] })).toMatch(/no scenes/);
    expect(refused({ scenes: [song.scenes[0], song.scenes[0]] })).toMatch(/share one id/);
    expect(refused({ tracks: [song.tracks[0], song.tracks[0]] })).toMatch(/share one id/);
    expect(refused({ scenes: Array.from({ length: 129 }, (_, i) => ({ id: `s${i}` })) })).toMatch(/more than 128 scenes/);
    expect(refused({ tracks: Array.from({ length: 513 }, (_, i) => ({ ...song.tracks[0], id: `t${i}` })) })).toMatch(/more than 512 tracks/);
  });

  it('cuts a long name at a whole character, within the core\'s 256 bytes', () => {
    const { scenes: [scene] } = opened(plan(read({ tracks: [track('x', { name: `\u0007${'🎹'.repeat(100)}` })] })));
    expect(scene.tracks[0].name).toBe('🎹'.repeat(64));
  });

  it('opens an arrangement whose clips have no list of layers: all of them play', () => {
    const doc = seedDoc({ scenes: [{ id: 'verse', name: 'Verse', loopBars: 2, meter: '4/4' }], tracks: [{ id: 'Lead', name: 'Lead', role: null, homeSceneId: 'verse' }] } as never, null,
      { arrangementId: asArrangementId('arr'), projectId: 'web-1', name: 'Arrangement' });
    const variants = Object.fromEntries(Object.entries(doc.variants).map(([id, { layers: _none, ...one }]) => [id, one]));
    const p = plan(read({ tracks: [track('Lead')], arrangement: { ...doc, variants } as unknown as ArrangementDoc }));
    expect(Object.values(p.arrangement?.variants ?? {}).map((v) => v.layers)).toEqual([{}]);
    expect(validateDoc({ ...p.arrangement, projectId: 'new' })).toEqual([]);
  });

  it('names 100,000 loops it leaves out without standing still', () => {
    const song = read({ tracks: [track('Lead')] });
    const from = performance.now();
    const p = plan({ ...song, tracks: Array.from({ length: 100_000 }, (_, i) => ({ ...song.tracks[0], id: `t${i}`, name: `Loop ${i}`, contentType: 'audio' as const })) });
    expect(p.left.find((l) => l.kind === 'audio')?.names).toHaveLength(100_000);
    expect(performance.now() - from).toBeLessThan(5000);
  });
});
