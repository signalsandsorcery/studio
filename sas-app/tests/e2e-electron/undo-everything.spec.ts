import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project, SYNTH } from '../flows/studio-page';
import { arrangement, arrangeSong } from './arranged';
import { isolated } from './isolated-profile';
import { allow, panel, readWav, tool } from './tones';

/**
 * Thirty edits through every panel. Each press of Undo takes back exactly one of them, down to the song as it was; each
 * press of Redo brings one back, up to the song as it had become; and the exported song sounds the same as before.
 * The Arranger has a history and an Undo of its own: its six edits are taken back there, in their turn.
 */

type Api = { electronAPI: { undo: { undo(): Promise<{ ok: boolean; label?: string; error?: string }>; redo(): Promise<{ ok: boolean; label?: string; error?: string }> } } };

const ARRANGERS: readonly string[] = ['a section more', 'a layer later', 'a section moved', 'section name', 'pickup', 'row moved'];

/** What changes by itself: clocks, meters and counters. */
const PASSING = /(At|Ms|Seq|seq|Db|dirty|time|timestamp|revision|isPlaying|undo|redo|nextSteps)$/;
const still = (value: unknown): unknown => Array.isArray(value) ? value.map(still)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => key === 'levelDb' || key === 'volumeDb' || !PASSING.test(key)).sort(([a], [b]) => a < b ? -1 : 1).map(([key, v]) => [key, still(v)]))
  : typeof value === 'number' ? Math.round(value * 1e6) / 1e6 : value;

/** The song as the project has it: scenes, tracks, notes, words, animations, the synths' bus and the arrangement. */
async function songNow(page: Page): Promise<string> {
  const scenes = (await project(page)).scenes.map(({ id }) => id);
  const { tracks } = await tool(page, 'dsl_list_tracks', { nonce: Math.random() }) as { tracks: { id: string }[] };
  const inside = await Promise.all(scenes.map(sceneId => tool(page, 'sas_inspect_scene', { sceneId, nonce: Math.random() })));
  const words = await Promise.all(tracks.map(track => tool(page, 'panel_settings_get', { track: String((track as { trackId?: string }).trackId ?? track.id), nonce: Math.random() })));
  const { animations } = await tool(page, 'dsl_animate_list', { nonce: Math.random() });
  const bus = await tool(page, 'dsl_bus_inspect', { panel: 'synths', nonce: Math.random() });
  const notes = await page.evaluate(async ([plugin, all]) => Promise.all(all.map(([scene, id]) =>
    (window as unknown as { electronAPI: { pluginHost: { invoke(p: string, m: string, a: unknown[], s: string): Promise<unknown> } } }).electronAPI.pluginHost.invoke(plugin, 'readMidiNotes', [id], scene).catch(() => null))),
  [SYNTH, tracks.map(track => [String((track as { sceneId?: string }).sceneId ?? scenes[0]), String((track as { trackId?: string }).trackId ?? track.id)])] as const);
  return JSON.stringify(still({ scenes: inside, tracks, words, animations, bus, notes, arrangement: await arrangement(page) }), null, 1);
}

async function exported(page: Page, folder: string, name: string): Promise<Float64Array> {
  const { jobId } = await tool(page, 'arrangement_export', { outputs: ['mix'], path: folder, name, tail: '0' });
  let job: { status?: string; error?: string; result?: { changes?: { files?: { kind: string; path: string }[] } } } = {};
  await expect.poll(async () => { job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
  return readWav(job.result!.changes!.files!.find(({ kind }) => kind === 'mix')!.path).left;
}
/** How far two songs part at their worst sample. */
const apart = (a: Float64Array, b: Float64Array): number => {
  expect(a.length).toBe(b.length);
  return a.reduce((most, v, i) => Math.max(most, Math.abs(v - b[i]!)), 0);
};

test.describe('Undo and Redo through every panel in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(290_000);

  test('thirty mixed edits, all taken back and all brought back, one press each: the same song, and the same sound', async ({ page, electronApp }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await allow(electronApp);
    await tool(page, 'plugin_enable', { pluginId: '@signalsandsorcery/animate' });
    const A = song.scenes.A!, B = song.scenes.B!, a = song.tracks.A!, b = song.tracks.B!;
    await tool(page, 'scene_activate', { sceneId: A });
    const press = async (way: 'undo' | 'redo', what: string) => {
      if (ARRANGERS.includes(what)) { await tool(page, `arrangement_${way}`, { nonce: Math.random() }); return what; }
      const answer = await page.evaluate(w => (window as unknown as Api).electronAPI.undo[w](), way);
      expect(answer, JSON.stringify(answer)).toMatchObject({ ok: true });
      return answer.label ?? '';
    };
    const run = (name: string, params: Record<string, unknown>) => () => tool(page, name, params);
    const later: { animation?: string; made?: string } = {};
    const EDITS: readonly (readonly [string, () => Promise<unknown>])[] = [
      ['level', run('dsl_track_volume', { trackId: a, volume: 0.4 })],
      ['pan', run('dsl_track_pan', { trackId: a, pan: -0.5 })],
      ['track name', run('dsl_track_rename', { trackId: a, name: 'Air' })],
      ['role', run('dsl_track_set_role', { track: a, role: 'lead' })],
      ['notes', () => panel(page, SYNTH, A, 'writeMidiClip', a, { notes: [{ pitch: 67, startBeat: 0, durationBeats: 2, velocity: 90 }] })],
      ['repeated', run('dsl_midi_stutter', { track: a, windowBeats: 8, repeats: 2 })],
      ['turned round', run('dsl_midi_reverse', { track: a, windowBeats: 8 })],
      ['mute', run('dsl_track_mute', { trackId: b, mute: true })],
      ['mute off', run('dsl_track_mute', { trackId: b, mute: false })],
      ['words and rate', run('panel_settings_set', { track: a, prompt: 'thin and high' })],
      ['bus level', run('dsl_bus_volume', { panel: 'synths', volumeDb: -6 })],
      ['bus movement', run('dsl_bus_motion', { panel: 'synths', preset: 'pan-1/2' })],
      ['animation', async () => { later.animation = String((await tool(page, 'dsl_animate_add', { type: 'autopan', targets: a, amount: 1, rate: '1/2' })).id); }],
      ['animation amount', () => tool(page, 'dsl_animate_update', { id: later.animation, amount: 0.3 })],
      ['a track more', async () => { later.made = String((await tool(page, 'panel_create_track', { panel: 'synths', name: 'Made', loadSynth: false })).trackId); }],
      ['a copy', run('panel_duplicate_track', { track: a })],
      ['scene name', run('scene_rename', { sceneId: B, newName: 'Night' })],
      ['scene level', run('scene_set_level', { scene: B, levelDb: -6 })],
      ['scene mute', run('scene_set_mute', { sceneId: B, mute: true })],
      ['scene mute off', run('scene_set_mute', { sceneId: B, mute: false })],
      ['chords and tempo', run('set_musical_context', { bpm: 128, key: 'D major', chords: 'D - G', genre: 'techno' })],
      ['a section more', run('arrangement_duplicate_instance', { index: 1, linked: false })],
      ['a layer later', run('arrangement_set_layer', { index: 1, track: 'B', fromBar: 2 })],
      ['a section moved', run('arrangement_move_instance', { index: 2, toIndex: 0 })],
      ['section name', run('arrangement_set_instance', { index: 0, label: 'Opening' })],
      ['pickup', run('arrangement_set_pickup', { bars: 1 })],
      ['row level', run('arrangement_set_scene_gain', { scene: A, gainDb: -3 })],
      ['row moved', run('arrangement_move_row', { scene: 'Night', toIndex: 0 })],
      ['a track gone', () => tool(page, 'dsl_track_delete', { trackId: later.made })],
      ['a scene more', run('scene_duplicate', { sceneId: A })],
    ];
    expect(EDITS).toHaveLength(30);

    const folder = info.outputPath('songs');
    const before = await exported(page, folder, 'Before');
    const at = [await songNow(page)];
    const unseen: string[] = [];
    for (const [what, edit] of EDITS) {
      await edit();
      at.push(await songNow(page));
      if (at.at(-1) === at.at(-2)) unseen.push(what);
    }
    expect(unseen, 'every edit is seen in the song').toEqual([]);
    const after = await exported(page, folder, 'After');
    expect(apart(before.subarray(0, 48_000), after.subarray(0, 48_000)), 'it does sound otherwise').toBeGreaterThan(0.01);

    const labels: string[] = [];
    for (let i = EDITS.length; i > 0; i--) {
      labels.push(await press('undo', EDITS[i - 1]![0]));
      await expect.poll(() => songNow(page), `Undo of "${EDITS[i - 1]![0]}"`).toBe(at[i - 1]!);
    }
    console.log('MEASURED', JSON.stringify(labels.reverse()));
    expect(labels.filter(label => /^(change )?\d+( changes?)?$/.test(label)), 'every Undo says what it took back').toEqual([]);
    expect(apart(before, await exported(page, folder, 'Undone')), 'the song as it was').toBeLessThan(1e-4);
    for (let i = 1; i <= EDITS.length; i++) {
      await press('redo', EDITS[i - 1]![0]);
      await expect.poll(() => songNow(page), `Redo of "${EDITS[i - 1]![0]}"`).toBe(at[i]!);
    }
    expect(apart(after, await exported(page, folder, 'Redone')), 'the song as it had become').toBeLessThan(1e-4);
  });
});
