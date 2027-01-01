/**
 * @jest-environment node
 *
 * S-487 (L5 S4, doc 12 §5.2 S4 row): one core-mode test per ported family, against the fake core
 * (services/__tests__/fixtures/core-s4-fake-core.ts: the core's wire shapes over the S3 fixture project "Song").
 * Every handler is run through the real registry gate (ToolRegistry.execute with the real tool definitions'
 * names), so the legacy handler, the legacy engine and the music DB are proven untouched: they throw if reached.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { peekCoreDocumentStore } from '../../../services/core-document-runtime';
import { CORE_ROUTED_TOOLS } from '../../tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { undo as uiUndo, canUndo, canRedo, captureBefore } from '../../../services/undo-service';
import { coreScenes } from '../../../services/core-document';
import { sas_inspect_project } from '../../inspect-tools';

let fake: FakeCore;
const registry = ToolRegistry.getInstance();

/** Every core-routed tool, registered with a legacy handler that must never run. */
function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const doc = () => peekCoreDocumentStore()?.getDocument();
const verse = () => doc()?.project.decks[0]?.scenes.find((s) => s.id === IDS.verse);

beforeEach(() => {
  jest.spyOn(Math, 'random').mockReturnValue(0.99);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  fake = installFakeCore();
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  jest.restoreAllMocks();
});

describe('mix (mix.setLevel / setPan / setMute / setSolo)', () => {
  it('volume, pan, mute and solo are intents; the reply and the next read agree', async () => {
    const v = await run('dsl_track_volume', { trackId: 'Bass', volume: 0.5 });
    expect(v.success).toBe(true);
    const sent = fake.submits()[0] as { command: string; params: { strip: string; levelDb: number } };
    expect(sent.command).toBe('mix.setLevel');
    expect(sent.params.strip).toBe(IDS.bass);
    expect(sent.params.levelDb).toBeGreaterThanOrEqual(-60);
    expect(sent.params.levelDb).toBeLessThan(0);
    expect(verse()?.tracks.find((t) => t.id === IDS.bass)?.levelDb).toBeCloseTo(sent.params.levelDb, 6);
    expect((await run('dsl_track_volume', { trackId: 'Bass', volume: 0 })).success).toBe(true);
    expect((fake.submits()[1] as { params: { levelDb: number } }).params.levelDb).toBe(-60);
    expect((await run('dsl_track_pan', { trackId: 'Bass', pan: 0.5 })).success).toBe(true);
    expect((await run('dsl_track_mute', { trackId: 'Drums', mute: true })).success).toBe(true);
    expect((await run('dsl_track_solo', { trackId: 'Drums', solo: true })).success).toBe(true);
    const drums = verse()?.tracks.find((t) => t.id === IDS.drums);
    expect([drums?.muted, drums?.soloed]).toEqual([true, true]);
    expect(fake.submits().map((s) => s.command)).toEqual(['mix.setLevel', 'mix.setLevel', 'mix.setPan', 'mix.setMute', 'mix.setSolo']);
  });

  it('validates before it sends; an ambiguous selector is a clarification, never first-match', async () => {
    expect((await run('dsl_track_volume', { trackId: 'Bass', volume: 2 })).success).toBe(false);
    expect((await run('dsl_track_pan', { trackId: 'Bass', pan: -3 })).success).toBe(false);
    const amb = await run('dsl_track_mute', { trackId: 'synth', mute: true });
    expect(amb.success).toBe(false);
    expect(amb.remediation?.category).toBe('clarification_needed');
    expect(fake.submits()).toEqual([]);
  });
});

describe('tracks (track.rename / remove / move)', () => {
  it('rename and delete', async () => {
    expect((await run('dsl_track_rename', { trackId: 'Bass', name: 'Sub' })).success).toBe(true);
    expect(verse()?.tracks.find((t) => t.id === IDS.bass)?.name).toBe('Sub');
    const del = await run('dsl_track_delete', { trackId: 'Sub' });
    expect(del.events?.[0]).toEqual(expect.objectContaining({ type: 'track:deleted', payload: { trackId: IDS.bass, sceneId: IDS.verse } }));
    expect(verse()?.tracks.map((t) => t.id)).not.toContain(IDS.bass);
  });

  it('reorder: the legacy rule (named first, in order; the rest keep their order below), ONE batch with baseSeq', async () => {
    const r = await run('track_reorder', { tracks: [IDS.lead2, 'Bass'] });
    expect(r.success).toBe(true);
    expect(r.changes).toEqual(expect.objectContaining({ sceneId: IDS.verse, panels: [] }));
    const [batch] = fake.submits();
    expect(batch?.command).toBe('intent.batch');
    expect(batch?.baseSeq).toBe(3);
    const moves = (batch?.params as { intents: Array<{ params: Record<string, unknown> }> }).intents;
    expect(moves.find((m) => m.params.trackId === IDS.drums)?.params.busId).toBe(IDS.drumBus);
    expect(verse()?.tracks.map((t) => t.id)).toEqual([IDS.lead2, IDS.bass, IDS.drums, IDS.lead]);
    expect(doc()?.seq).toBe(4);
    expect((await run('track_reorder', { tracks: ['Bass', IDS.chorusPad] })).success).toBe(false); // two scenes
    expect((await run('track_reorder', { tracks: ['Bass'] })).error).toBe('too few tracks');
  });
});

describe('scenes (scene.insert / remove / rename / setLength / setMeter, mix.setMute on a scene)', () => {
  it('create sends the app-minted uuid; rename, bars, meter, mute', async () => {
    const c = await run('scene_create', { name: 'Bridge', barLength: 8 });
    const sceneId = String(c.changes?.sceneId);
    expect(sceneId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const insert = fake.submits()[0] as { params: { deckId: string; index: number; scene: Record<string, unknown> } };
    expect(insert.params).toEqual(expect.objectContaining({ deckId: 'loop-a', index: 3 }));
    // S3: the app mints the id, so a replay is recognisable.
    expect(insert.params.scene).toEqual({ id: sceneId, name: 'Bridge', lengthBars: 8, meter: { num: 4, den: 4 }, levelDb: 0, muted: false, buses: [], tracks: [] });
    expect((await run('scene_rename', { sceneId: 'Bridge', newName: 'Middle 8' })).success).toBe(true);
    expect((await run('scene_set_bars', { sceneId, barLength: 16 })).success).toBe(true);
    expect((await run('scene_set_time_signature', { sceneId, timeSignature: '6/8' })).success).toBe(true);
    expect((await run('scene_set_mute', { sceneId, mute: true })).success).toBe(true);
    const s = (await run('scene_get_all')).changes?.scenes as Array<Record<string, unknown>>;
    expect(s.find((x) => x.id === sceneId)).toEqual(expect.objectContaining({ name: 'Middle 8', bars: 16, timeSignature: '6/8', muted: true }));
  });

  it('asks which scene is meant by their names, not by their ids', async () => {
    const [one, two] = coreScenes(doc()!.project).map(({ scene }) => scene.id);
    for (const [sceneId, newName] of [[one, 'Chorus one'], [two, 'Chorus two']]) expect((await run('scene_rename', { sceneId, newName })).success).toBe(true);
    const asked = (await run('scene_rename', { sceneId: 'chorus', newName: 'X' })).clarification;
    expect(asked?.options.map((o) => o.label).sort()).toEqual(['Chorus one', 'Chorus two', 'Verse to Chorus']);
  });

  it('a scene with tracks keeps its meter (the legacy lock); delete maps SCENE_IN_USE to a clarification', async () => {
    expect((await run('scene_set_time_signature', { sceneId: 'Verse', timeSignature: '3/4' })).success).toBe(false);
    fake.scenesInUse.add(IDS.verse);
    const r = await run('scene_delete', { sceneId: 'Verse' });
    expect(r).toEqual(expect.objectContaining({ success: false, error: 'scene_in_use' }));
    expect(r.remediation?.category).toBe('clarification_needed');
    fake.scenesInUse.clear();
    expect((await run('scene_delete', { sceneId: 'Verse' })).success).toBe(true);
    expect(doc()?.project.decks[0]?.scenes.map((x) => x.id)).not.toContain(IDS.verse);
  });

  it('reads come from the document', async () => {
    expect((await run('scene_get_bars', { sceneId: 'Chorus' })).changes).toEqual(expect.objectContaining({ bars: 8, timeSignature: '3/4' }));
    expect(((await run('scene_get_tracks', {})).changes?.tracks as unknown[]).length).toBe(4);
    expect((await run('scene_find_by_name', { name: 'Chorus' })).changes?.scene).toEqual(expect.objectContaining({ id: IDS.chorus }));
    const insp = await run('sas_inspect_scene', { sceneId: 'Verse' });
    expect(insp.changes?.musical_context).toEqual(expect.objectContaining({ key: 'C major', chords: ['C:maj', 'F:maj', 'G:maj'] }));
    const it2 = await run('sas_inspect_track', { trackId: IDS.lead2 });
    expect(it2.changes?.track).toEqual(expect.objectContaining({ id: IDS.lead2, muted: true }));
    expect((await sas_inspect_project.handler({})).changes?.scenes).toEqual([
      { id: IDS.verse, name: 'Verse' }, { id: IDS.chorus, name: 'Chorus' }, { id: IDS.transition, name: 'Verse to Chorus' },
    ]);
    expect(((await run('sas_inspect_project_summary')).changes?.scenes as unknown[]).length).toBe(3);
    expect(((await run('dsl_list_tracks')).changes?.count)).toBe(5);
    expect(fake.submits()).toEqual([]);
  });
});

describe('tempo (project.setTempo)', () => {
  it('sets and reads the tempo with the legacy reply keys; the core range is 20–300', async () => {
    const r = await run('dsl_set_tempo', { bpm: 92 });
    expect(r.events?.[0]).toEqual(expect.objectContaining({ type: 'bpm:changed', payload: { bpm: 92 } }));
    expect(r.changes).toEqual(expect.objectContaining({ old_tempo: 120, new_tempo: 92 }));
    expect(r.action).toBe('transport_set_tempo');
    const fast = await run('dsl_set_tempo', { bpm: 400 });
    expect(fast).toEqual(expect.objectContaining({ success: false, error: 'BPM out of range', errorDetails: expect.objectContaining({ code: 'TEMPO_OUT_OF_RANGE', pointer: '/bpm', bpm: 400 }) }));
    expect(fast.message).toBe('Tempo must be between 20 and 300 BPM (got 400)');
    expect((await run('dsl_set_tempo', { bpm: 1000 })).message).toBe('Tempo must be between 20 and 300 BPM (got 1000)');
    expect((await run('dsl_set_tempo', { bpm: 19.9 })).message).toBe('Tempo must be between 20 and 300 BPM (got 19.9)');
    // deck_set_bpm sets the same tempo: the same one range (it was 40-220).
    const deck = await run('deck_set_bpm', { deck: 'loop-a', bpm: 301 });
    expect(deck).toEqual(expect.objectContaining({ success: false, errorDetails: expect.objectContaining({ code: 'TEMPO_OUT_OF_RANGE', bpm: 301 }) }));
    expect(deck.remediation?.reason).toBe('Tempo must be between 20 and 300 BPM (got 301)');
    expect(fake.submits().length).toBe(1);
    expect((await run('dsl_get_tempo_info')).changes).toEqual(expect.objectContaining({ bpm: 92, timeSignature: '4/4' }));
  });
});

describe('MIDI (clip.editNotes)', () => {
  it('reads in beats and writes a full replace as ONE clip.editNotes', async () => {
    const read = await run('midi_read_notes', { track: 'Bass' });
    expect(read.changes?.noteCount).toBe(2);
    const notes = (read.changes?.clips as Array<{ notes: Array<Record<string, number>> }>)[0]?.notes;
    expect(notes?.[1]).toEqual({ pitch: 43, startBeat: 2, durationBeats: 1, velocity: 90, channel: 0 });
    const w = await run('midi_write_notes', {
      track: 'Bass',
      notes: [
        { pitch: 40, startBeat: 1, durationBeats: 0.5 },
        { pitch: 36, startBeat: 0, durationBeats: 1, velocity: 110 },
      ],
      bars: 2,
    });
    expect(w.changes).toEqual(expect.objectContaining({ notesWritten: 2, cleared: false, barsIgnored: 2 }));
    const [edit] = fake.submits();
    expect(edit).toEqual(
      expect.objectContaining({
        command: 'clip.editNotes',
        params: {
          clipId: IDS.clipBass,
          remove: [
            { start: 0, dur: 48_000, pitch: 36, vel: 100 },
            { start: 96_000, dur: 48_000, pitch: 43, vel: 90 },
          ],
          add: [
            { start: 0, dur: 48_000, pitch: 36, vel: 110 },
            { start: 48_000, dur: 24_000, pitch: 40, vel: 96 },
          ],
        },
        baseSeq: 3,
      })
    );
    // The write evicted the clip (clip:<id> scope): the next read is fresh.
    const again = await run('midi_read_notes', { track: 'Bass' });
    expect(((again.changes?.clips as Array<{ notes: unknown[] }>)[0]?.notes ?? []).length).toBe(2);
    expect(((again.changes?.clips as Array<{ notes: Array<{ pitch: number }> }>)[0]?.notes ?? []).map((n) => n.pitch)).toEqual([36, 40]);
  });

  it('NS2: another actor\'s note landing mid-call is never overwritten: refused with the change described', async () => {
    fake.onNextSubmit = (): void => {
      // lands after the handler read the clip, before its write is checked
      void fake.coreIntentSubmit({ command: 'clip.editNotes', params: { clipId: IDS.clipBass, remove: [], add: [{ start: 144_000, dur: 1000, pitch: 50, vel: 70 }] }, actor: 'agent:other' });
    };
    const w = await run('midi_write_notes', { track: 'Bass', notes: [{ pitch: 60, startBeat: 0, durationBeats: 1 }] });
    expect(w).toEqual(expect.objectContaining({ success: false, error: 'concurrent_mutation_rejected' }));
    expect(w.message).toMatch(/notes on 'Bass' changed \(2 → 3 notes\)/);
    expect((fake.clips.get(IDS.clipBass) ?? []).map((n) => n.pitch).sort()).toEqual([36, 43, 50]); // nothing lost
  });

  it('S4: a conflict elsewhere in the document re-reads once and writes (the notes it replaces are unchanged)', async () => {
    fake.onNextSubmit = (): void => {
      void fake.coreIntentSubmit({ command: 'project.setTempo', params: { bpm: 99 }, actor: 'agent:other' });
    };
    const w = await run('midi_write_notes', { track: 'Bass', notes: [{ pitch: 60, startBeat: 0, durationBeats: 1 }] });
    expect(w.success).toBe(true);
    expect(fake.clips.get(IDS.clipBass)).toEqual([{ start: 0, dur: 48_000, pitch: 60, vel: 96 }]);
    expect(fake.submits().filter((x) => x.command === 'clip.editNotes').map((x) => x.baseSeq)).toEqual([3, 4]);
  });

  it('several writes in a row elsewhere in the song do not keep the notes out; without an end they do', async () => {
    let left = 3;
    const other = (): void => {
      left -= 1;
      void fake.coreIntentSubmit({ command: 'project.setTempo', params: { bpm: 90 + left }, actor: 'agent:other' });
      if (left > 0) fake.onNextSubmit = other;
    };
    const write = () => run('midi_write_notes', { track: 'Bass', notes: [{ pitch: 60, startBeat: 0, durationBeats: 1 }] });
    fake.onNextSubmit = other;
    expect((await write()).success).toBe(true);
    expect(fake.clips.get(IDS.clipBass)).toEqual([{ start: 0, dur: 48_000, pitch: 60, vel: 96 }]);
    left = 100;
    fake.onNextSubmit = other;
    expect(await write()).toEqual(expect.objectContaining({ success: false, error: 'concurrent_mutation_rejected' }));
    expect(left).toBe(95);
  });

  it('a stale remove list (NOT_FOUND {kind:note}) re-reads once before it reports', async () => {
    fake.failNext = { errorCode: 'NOT_FOUND', error: 'note 0/48000/36/100 is not in the clip', details: { kind: 'note', value: '0/48000/36/100' } };
    const w = await run('midi_write_notes', { track: 'Bass', notes: [{ pitch: 60, startBeat: 0, durationBeats: 1 }] });
    expect(w.success).toBe(true);
    expect(fake.submits().filter((x) => x.command === 'clip.editNotes').length).toBe(2);
  });

  it('an agent\'s own baseSeq (from midi_read_notes) is sent as is; its conflict is reported, never rebuilt', async () => {
    const read = await run('midi_read_notes', { track: 'Bass' });
    expect(read.changes?.seq).toBe(3);
    await run('dsl_set_tempo', { bpm: 100 }); // seq 4: the agent's read is now stale
    const w = await run('midi_write_notes', { track: 'Bass', notes: [{ pitch: 60, startBeat: 0, durationBeats: 1 }], baseSeq: 3 });
    expect(w).toEqual(expect.objectContaining({ success: false, error: 'concurrent_mutation_rejected' }));
    expect(fake.submits().filter((x) => x.command === 'clip.editNotes').map((x) => x.baseSeq)).toEqual([3]);
  });

  it('N1: the note-end bound follows the scene meter, and bars past the scene are refused', async () => {
    // Chorus is 8 bars of 3/4 = 24 beats; Pad is its track.
    expect((await run('midi_write_notes', { track: IDS.chorusPad, notes: [{ pitch: 60, startBeat: 23, durationBeats: 2 }] })).success).toBe(true);
    const late = await run('midi_write_notes', { track: IDS.chorusPad, notes: [{ pitch: 60, startBeat: 24, durationBeats: 2 }] });
    expect(late.remediation?.reason).toMatch(/24 beats in 3\/4/);
    const long = await run('midi_write_notes', { track: 'Bass', notes: [], bars: 8 });
    expect(long.remediation?.reason).toMatch(/exceeds the scene's 4 bars/);
    // S-560: a new length clears the scene's chords, so the hint never sends the agent to scene_set_bars.
    expect(long.remediation?.reason).toMatch(/write within the scene's 4 bars/);
    expect(long.remediation?.reason).not.toMatch(/scene_set_bars/);
    expect(long.suggestion).toBeTruthy();
    const notArray = await run('midi_write_notes', { track: 'Bass', notes: 'x' });
    expect(notArray.remediation?.reason).toBe('`notes` must be an array of note objects ([] clears the track).');
  });

  it('clears with notes: [] (cleared: true); enforces the 4,000 cap and the note-end check like legacy', async () => {
    const c = await run('midi_write_notes', { track: 'Bass', notes: [] });
    expect(c.changes).toEqual(expect.objectContaining({ notesWritten: 0, cleared: true }));
    const many = Array.from({ length: 4001 }, (_, i) => ({ pitch: 60, startBeat: i * 0.001, durationBeats: 0.001 }));
    expect((await run('midi_write_notes', { track: 'Bass', notes: many })).error).toBe('Invalid MIDI notes');
    const late = await run('midi_write_notes', { track: 'Bass', notes: [{ pitch: 60, startBeat: 16, durationBeats: 2 }] }); // 4 bars = 16 beats (+1)
    expect(late.error).toBe('Invalid MIDI notes');
    expect(late.remediation?.reason).toMatch(/exceeds the clip capacity of 4 bars/);
    expect((await run('midi_write_notes', { track: 'Bass', notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, channel: 16 }] })).success).toBe(false);
  });

  it('lists every invalid note and sends nothing', async () => {
    const r = await run('midi_write_notes', { track: 'Bass', notes: [{ pitch: 200, startBeat: 0, durationBeats: 1 }, { pitch: 60, startBeat: -1, durationBeats: 1 }] });
    expect(r.success).toBe(false);
    expect((r.changes?.violations as string[]).length).toBe(2);
    expect(fake.submits()).toEqual([]);
  });
});

describe('undo (intent.undo / intent.redo; the app stacks are off)', () => {
  it('user_undo reverts the last call as one step; user_redo re-applies it', async () => {
    await run('track_reorder', { tracks: [IDS.lead2, 'Bass'] });
    const u = await run('user_undo');
    expect(u.success).toBe(true);
    expect(verse()?.tracks.map((t) => t.id)).toEqual([IDS.bass, IDS.drums, IDS.lead, IDS.lead2]);
    expect(u.changes).toEqual(expect.objectContaining({ canRedo: true }));
    const r = await run('user_redo');
    expect(r.success).toBe(true);
    expect(verse()?.tracks.map((t) => t.id)).toEqual([IDS.lead2, IDS.bass, IDS.drums, IDS.lead]);
  });

  it('nothing to undo maps to the legacy error', async () => {
    const r = await run('user_undo');
    expect(r).toEqual(expect.objectContaining({ success: false, error: 'nothing_to_undo' }));
  });

  it('the page is told why the older steps are gone, and nothing when there never were any', async () => {
    expect(await uiUndo()).toEqual({ ok: false, canUndo: false, canRedo: false, error: 'nothing_to_undo' });
    fake.nothingToUndo = 'Nothing to undo; the older steps are no longer kept: the plug-in sounds they held took too much room';
    expect(await uiUndo()).toMatchObject({ ok: false, error: 'nothing_to_undo', notice: 'The older steps are no longer kept: the plug-in sounds they held took too much room.' });
  });

  it('the UI\'s Cmd-Z (undo-service) is intent.undo too; captureBefore is off', async () => {
    expect(captureBefore('track.remove', { trackId: IDS.bass })).toBeNull();
    await run('dsl_set_tempo', { bpm: 80 });
    expect(canUndo()).toBe(true);
    const res = await uiUndo();
    expect(res.ok).toBe(true);
    expect(doc()?.project.tempo).toBe(120);
    expect(canRedo()).toBe(true);
    expect(fake.calls.filter((c) => c.method === 'intent.undo').map((c) => c.params)).toEqual([{ actor: 'app' }]);
  });
});

describe('red team rework (S3, N9)', () => {
  it('S3: a create whose reply was lost after the core applied it is recognised by its minted id (no second scene)', async () => {
    fake.dropAfterSend = true;
    const r = await run('scene_create', { name: 'Outro' });
    expect(r.success).toBe(true);
    expect(r.changes).toEqual(expect.objectContaining({ alreadyApplied: true, name: 'Outro' }));
    expect(doc()?.project.decks[0]?.scenes.filter((x) => x.name === 'Outro').length).toBe(1);
  });

  it('S3: a write that dropped after send is an uncertain fate, never "check the values"', async () => {
    fake.dropAfterSend = true;
    const r = await run('dsl_track_mute', { trackId: 'Bass', mute: true });
    expect(r).toEqual(expect.objectContaining({ success: false, error: 'write_fate_unknown' }));
    expect(r.remediation?.retryable).toBe(false);
  });

  it('N9: project_document_read returns a summary unless full is asked for', async () => {
    const sum = await run('project_document_read');
    expect(sum.changes?.scenes).toBeDefined();
    expect((sum.changes?.project as Record<string, unknown>).decks).toBeUndefined();
    const full = await run('project_document_read', { full: true });
    expect((full.changes?.project as Record<string, unknown>).decks).toBeDefined();
  });

  it('S3: ID_IN_USE on a replayed create, and an RPC_TIMEOUT that applied, both report the scene once', async () => {
    // A replay whose first attempt applied: the core answers ID_IN_USE for the app's own minted id.
    const orig0 = fake.coreIntentSubmit.bind(fake);
    jest.spyOn(fake, 'coreIntentSubmit').mockImplementationOnce(async (p) => {
      await orig0(p);
      return { ok: false, errorCode: 'ID_IN_USE', error: 'in use', details: { id: 'x' } };
    });
    const again = await run('scene_create', { name: 'Coda' });
    expect(again.changes).toEqual(expect.objectContaining({ name: 'Coda', alreadyApplied: true }));
    expect(again.changes?.coreSeq).toBeUndefined();
    expect(doc()?.project.decks[0]?.scenes.filter((x) => x.name === 'Coda').length).toBe(1);
    jest.restoreAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    fake.dropAfterSend = false;
    // RPC_TIMEOUT after the core applied it.
    const before = fake.calls.length;
    fake.onNextSubmit = null;
    const orig = fake.coreIntentSubmit.bind(fake);
    jest.spyOn(fake, 'coreIntentSubmit').mockImplementationOnce(async (p) => {
      await orig(p);
      return { ok: false, errorCode: 'RPC_TIMEOUT', error: 'timed out' };
    });
    const timed = await run('scene_create', { name: 'Tag' });
    expect(timed.changes).toEqual(expect.objectContaining({ name: 'Tag', alreadyApplied: true }));
    expect(fake.calls.length).toBeGreaterThan(before);
    expect(doc()?.project.decks[0]?.scenes.filter((x) => x.name === 'Tag').length).toBe(1);
  });

  it('NS1: a strip gone from the document is the track\'s not-found, never a retry', async () => {
    fake.publishEvents = false; // the store lags: it still holds Bass
    await fake.coreIntentSubmit({ command: 'track.remove', params: { trackId: IDS.bass }, actor: 'app' });
    fake.publishEvents = true;
    const r = await run('dsl_track_volume', { trackId: IDS.bass, volume: 0.5 });
    expect(r).toEqual(expect.objectContaining({ success: false, error: 'track_not_found' }));
    expect(r.remediation?.category).toBe('track_not_found');
    expect(r.remediation?.retryable).toBe(false);
  });
});

describe('Trial 1 r2 (red team AMEND): scene:setBars / scene:setTimeSignature forks run the REAL core handlers', () => {
  it('coreSetSceneBars: scene.setLength reaches the core for an empty scene (the core-routed mark lets the resolver read)', async () => {
    const { coreSetSceneBars } = await import('../../../services/core-scene-ipc');
    const c = await run('scene_create', { name: 'Bridge', barLength: 4 });
    const sceneId = String(c.changes?.sceneId);
    expect(await coreSetSceneBars(sceneId, 8)).toEqual({ success: true, bars: 8, chordProgressionCleared: false });
    expect(fake.submits().map((s) => s.command)).toEqual(['scene.insert', 'scene.setLength']);
    expect((fake.submits()[1] as { params: Record<string, unknown> }).params).toEqual({ sceneId, bars: 8 });
    expect(doc()?.project.decks[0]?.scenes.find((s) => s.id === sceneId)?.lengthBars).toBe(8);
  });

  it('control: the same handler WITHOUT the core-routed mark is refused by the resolver gate (the bug the mark fixes)', async () => {
    const { CORE_TOOL_HANDLERS } = await import('../core-tool-handlers');
    const r = await CORE_TOOL_HANDLERS.scene_set_bars!({ sceneId: IDS.transition, barLength: 4 });
    expect(r.success).toBe(false);
    expect(fake.submits()).toEqual([]);
  });

  it('a scene with tracks takes a new length: its tracks stay, its chords go, and the reply says so', async () => {
    const { coreSetSceneBars } = await import('../../../services/core-scene-ipc');
    const tracks = JSON.stringify(verse()?.tracks);
    expect(verse()?.tracks.length).toBeGreaterThan(0);
    expect(verse()?.chords.segments.length).toBeGreaterThan(0);
    // the same length changes nothing and clears nothing
    expect(await coreSetSceneBars(IDS.verse, 4)).toMatchObject({ success: true, chordProgressionCleared: false });
    expect(verse()?.chords.segments.length).toBeGreaterThan(0);

    const first = await run('scene_set_bars', { sceneId: IDS.verse, barLength: 8 });
    expect(first).toMatchObject({ success: true, changes: { barLength: 8, previous: 4, chordProgressionCleared: true } });
    expect(first.message).toMatch(/chords were cleared.*undo brings them back/);
    expect(first.events?.[0]).toMatchObject({ type: 'scene:bars-changed', payload: { bars: 8, chordsCleared: true } });
    expect(verse()?.chords.segments).toEqual([]);
    // nothing left to clear: nothing is said about chords
    const second = await run('scene_set_bars', { sceneId: IDS.verse, barLength: 2 });
    expect(second.changes?.chordProgressionCleared).toBe(false);
    expect(second.message).not.toMatch(/chords/);
    expect(verse()?.lengthBars).toBe(2);
    expect(JSON.stringify(verse()?.tracks)).toBe(tracks);
  });

  it('a 2-bar empty transition with no chords: setLength sent, chordProgressionCleared false (no chords existed)', async () => {
    const { coreSetSceneBars } = await import('../../../services/core-scene-ipc');
    expect(await coreSetSceneBars(IDS.transition, 4)).toEqual({ success: true, bars: 4, chordProgressionCleared: false });
    expect(fake.submits().map((s) => s.command)).toEqual(['scene.setLength']);
  });

  it('coreSetSceneTimeSignature: scene.setMeter for an empty scene; the legacy allowed list refuses before sending', async () => {
    const { coreSetSceneTimeSignature } = await import('../../../services/core-scene-ipc');
    expect(await coreSetSceneTimeSignature(IDS.transition, '7/9')).toMatchObject({ success: false, reason: 'unsupported_time_signature' });
    expect(fake.submits()).toEqual([]);
    expect(await coreSetSceneTimeSignature(IDS.transition, '3/4')).toEqual({ success: true, timeSignature: '3/4', chordProgressionCleared: false });
    expect(fake.submits().map((s) => s.command)).toEqual(['scene.setMeter']);
    expect((fake.submits()[0] as { params: Record<string, unknown> }).params).toEqual({ sceneId: IDS.transition, num: 3, den: 4 });
  });
});

describe('Trial 1 r4: the contract apply on the REAL core handlers (tempo, scene name, extraction audit)', () => {
  it('BPM lock (the legacy rule on the document): the fixture holds 3 scenes incl. a transition, so a tempo is refused', async () => {
    const { coreSaveTempo, coreBpmLockStatus } = await import('../../../services/core-scene-ipc');
    expect(coreBpmLockStatus()).toMatchObject({ isLocked: true, sceneCount: 3, transitionCount: 1, currentBpm: 120 });
    expect(await coreSaveTempo(118)).toMatchObject({ success: false, bpmLocked: true, error: 'BPM is locked with 3 scenes and 1 transition' });
    expect(fake.submits()).toEqual([]);
  });

  it('coreSaveTempo with one scene: project.setTempo; out of the core range is the handler refusal', async () => {
    const { coreSaveTempo, coreBpmLockStatus } = await import('../../../services/core-scene-ipc');
    const one = doc();
    if (!one) throw new Error('no doc');
    const single = { ...one, project: { ...one.project, decks: one.project.decks.map((d, i) => ({ ...d, scenes: i === 0 ? d.scenes.slice(0, 1) : [] })) } };
    expect(coreBpmLockStatus(single)).toMatchObject({ isLocked: false, sceneCount: 1, transitionCount: 0 });
    expect(await coreSaveTempo(118, undefined, single)).toEqual({ success: true, tempo: 118 });
    expect(fake.submits().map((s) => s.command)).toEqual(['project.setTempo']);
    expect((fake.submits()[0] as { params: Record<string, unknown> }).params).toEqual({ bpm: 118 });
    expect((await coreSaveTempo(9999, undefined, single)).success).toBe(false);
    expect(fake.submits()).toHaveLength(1);
  });

  it('coreRenameScene: scene.rename; the same name sends nothing; null puts the default name', async () => {
    const { coreRenameScene } = await import('../../../services/core-scene-ipc');
    expect(await coreRenameScene(IDS.verse, 'Funky b')).toEqual({ success: true, displayName: 'Funky b' });
    expect(fake.submits().map((s) => s.command)).toEqual(['scene.rename']);
    expect(verse()?.name).toBe('Funky b');
    expect(await coreRenameScene(IDS.verse, 'Funky b')).toEqual({ success: true, displayName: 'Funky b' });
    expect(fake.submits()).toHaveLength(1);
    expect(await coreRenameScene(IDS.verse, null)).toEqual({ success: true, displayName: expect.stringMatching(/^Scene \d+$/) });
    expect(verse()?.name).toBe('Scene 1');
    expect((await coreRenameScene('99999999-9999-4999-8999-999999999999', 'x')).success).toBe(false);
  });

  it('coreSaveSceneExtractionAudit: one meta.patch of app.extracted on the scene (the fake serves no meta.patch: its refusal is passed on)', async () => {
    const { coreSaveSceneExtractionAudit } = await import('../../../services/core-scene-ipc');
    const extracted = { key: 'E minor', progression: 'im9 ivm9', bpm: '118', genre: 'Funky Breaks' };
    const res = await coreSaveSceneExtractionAudit(IDS.verse, extracted);
    const sent = fake.submits()[0] as { command: string; params: Record<string, unknown> };
    expect(sent.command).toBe('meta.patch');
    expect(JSON.stringify(sent.params)).toContain('app.extracted');
    expect(JSON.stringify(sent.params)).toContain('Funky Breaks');
    expect(res).toMatchObject({ success: false, errorCode: 'INVALID_PARAMS' });
  });
});
