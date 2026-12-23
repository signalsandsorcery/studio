import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { apiReady, openPanel, project, SYNTH } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { isolated } from './isolated-profile';
import { allow, compose, heard, panel, PARTS, play, reopen, tone, tool, type Studio } from './tones';

/** What an agent does with tracks, samples, projects and the page's own buttons on Desktop: heard, or read from the page or the reopened project. */

const DRUMS = '@signalsandsorcery/drum-generator', LOOPS = '@signalsandsorcery/loops';
const level = async (page: Page): Promise<number> => (await heard(page)).level;
/** Which quarters of the loop sound. The scene is four bars at 120, so a quarter is a bar of two seconds. */
const bars = async (page: Page): Promise<boolean[]> => (await heard(page, 9)).quarters.map(value => value > -60);
const names = async (page: Page, sceneId: string, plugin = SYNTH) => (await panel(page, plugin, sceneId, 'getPluginTracks') as { name: string }[]).map(({ name }) => name).sort();
const finished = async (page: Page, jobId: unknown) => {
  await expect.poll(async () => { const job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
};

test.describe('Agent tools in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(175_000);

  test('the buttons of the page, pressed by tools, do what they do under a finger', async ({ page }, info) => {
    const { sceneId, ids: [synth, bass] } = await compose(page, name => info.outputPath(name), PARTS);
    await openPanel(page, 'synths');
    await tool(page, 'ui_panel_prompt_type', { panelId: SYNTH, text: 'glass bells' });
    const typed = await page.locator('input, textarea').evaluateAll(all => all.map(field => (field as HTMLInputElement).value));
    expect(typed, 'the words stand in the panel').toContain('glass bells');
    await tool(page, 'ui_deck_play', {});
    const both = await level(page);
    expect(both, 'it plays').toBeGreaterThan(-40);
    await tool(page, 'ui_track_mute', { trackId: synth, muted: true });
    const soft = await level(page);
    expect(both - soft, 'the bass alone').toBeGreaterThan(9);
    await tool(page, 'ui_track_mute', { trackId: synth, muted: false });
    await tool(page, 'ui_track_solo', { trackId: bass, soloed: true });
    expect(await level(page), 'the bass alone, by S').toBeCloseTo(soft, 0);
    await tool(page, 'ui_track_solo', { trackId: bass, soloed: false });
    await tool(page, 'ui_track_fader_set', { trackId: synth, value: 0.2 });
    expect(both - await level(page), 'the synth is softer').toBeGreaterThan(6);
    await tool(page, 'ui_deck_stop', {});
    expect(await level(page), 'it is silent').toBeLessThan(-90);
    await tool(page, 'ui_transport_toggle', {});
    expect(await level(page), 'the space bar').toBeGreaterThan(-45);
    await tool(page, 'ui_transport_toggle', {});
    expect(await level(page), 'and again').toBeLessThan(-90);

    // The chords, on the page's own piano: Preview reads Stop while they sound.
    const chords = page.getByTestId('chord-preview-button');
    await tool(page, 'ui_chords_preview', { playing: true });
    await expect(chords).toHaveText('Stop');
    await tool(page, 'ui_chords_preview', { playing: false });
    await expect(chords).toHaveText('Preview');
    await expect(page.getByTestId('chord-preview-error')).toHaveCount(0);

    const count = (await project(page)).scenes.length;
    await tool(page, 'ui_scene_create', {});
    await expect.poll(async () => (await project(page)).scenes.length).toBe(count + 1);
    const made = (await project(page)).active_scene_id;
    expect(made, 'the new scene is the open one').not.toBe(sceneId);
    await tool(page, 'ui_scene_select', { sceneId });
    await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
    await tool(page, 'ui_scene_play_toggle', { sceneId });
    expect(await level(page), 'the scene\'s own Play').toBeGreaterThan(-45);
    await tool(page, 'ui_scene_play_toggle', { sceneId });
    expect(await level(page)).toBeLessThan(-90);
  });

  test('the Arranger\'s Play and Stop, pressed by tools, are heard', async ({ page }, info) => {
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    // The song is four seconds long: it is listened to from the press on, and stopped as soon as it is heard. A short
    // silence is the gap between two notes, so the loudest of most of a second counts.
    const loudest = () => page.evaluate(async () => {
      let most = -120;
      for (let i = 0; i < 16; i++) {
        const { leftDb, rightDb } = await (window as unknown as Studio).electronAPI.masterMonitor.getLevels();
        most = Math.max(most, leftDb, rightDb);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return most;
    });
    const until = (sounds: boolean, by: string) =>
      expect.poll(loudest, { intervals: [50], timeout: 15_000, message: by })[sounds ? 'toBeGreaterThan' : 'toBeLessThan'](sounds ? -40 : -90);
    for (const [on, off] of [['ui_arrangement_play', 'ui_arrangement_toggle'], ['ui_arrangement_toggle', 'ui_arrangement_stop']] as const) {
      const pressed = Date.now();
      await tool(page, on, {});
      await until(true, on);
      await tool(page, off, {});
      await until(false, off);
      expect(Date.now() - pressed, `${off} ended it, not the song's own end`).toBeLessThan(4_000);
      await page.waitForTimeout(5_000); // the same tool again within five seconds gets its first answer, and nothing is pressed
    }
  });

  test('a scene set to a level, a part taken into another scene, two parts that take turns, and a thaw, are heard and kept', async ({ page }, info) => {
    const { sceneId, ids: [synth, bass] } = await compose(page, name => info.outputPath(name), PARTS);
    await play(page);
    const plain = await level(page);
    await tool(page, 'dsl_track_mute', { trackId: 'synth', mute: true });
    const low = await level(page);
    await tool(page, 'dsl_track_mute', { trackId: 'synth', mute: false });
    await tool(page, 'anchor_mix', { targetPeakDb: -14, track: 'synth' });
    await play(page); // measuring stops it
    const louder = await level(page) - plain;
    expect(louder, 'the scene is louder').toBeGreaterThan(3);
    await tool(page, 'dsl_track_mute', { trackId: 'synth', mute: true });
    expect(await level(page) - low, 'the bass by as much').toBeCloseTo(louder, 0);
    await tool(page, 'dsl_track_mute', { trackId: 'synth', mute: false });

    await finished(page, (await tool(page, 'track_freeze', { track: 'synth' })).jobId);
    const frozen = async () => (await panel(page, SYNTH, sceneId, 'getTrackFreezeState', synth) as { frozen: boolean }).frozen;
    expect(await frozen()).toBe(true);
    await finished(page, (await tool(page, 'track_unfreeze', { track: 'synth' })).jobId);
    expect(await frozen()).toBe(false);
    await play(page);

    // Two parts of one panel that take turns: loop by loop the loud one or the soft one, never both, never none.
    await tool(page, 'dsl_track_mute', { trackId: 'bass', mute: true });
    const loud = await level(page);
    writeFileSync(info.outputPath('soft.wav'), tone(480, 0.05));
    const { id: other } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'other', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', other, { name: 'other', zones: [{ samplePath: info.outputPath('soft.wav'), rootKey: 60, minKey: 0, maxKey: 127 }] });
    await panel(page, SYNTH, sceneId, 'writeMidiClip', other, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }] });
    await tool(page, 'track_alternatives', { action: 'group', tracks: [synth, other] });
    await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
    await page.waitForTimeout(8000);
    const turns: number[] = [];
    for (let i = 0; i < 10; i++) turns.push(Math.round((await heard(page, 0.3)).level - loud));
    expect(turns.filter(turn => Math.abs(turn) <= 1).length, `the loud part: ${turns}`).toBeGreaterThan(1);
    expect(turns.filter(turn => turn < -6 && turn > -40).length, `the soft part: ${turns}`).toBeGreaterThan(1);
    await tool(page, 'track_alternatives', { action: 'ungroup', track: synth });

    const two = String((await tool(page, 'scene_create', { name: 'Two' })).sceneId);
    await tool(page, 'scene_activate', { sceneId: two });
    await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
    await tool(page, 'import_track_from_scene', { sourceSceneId: sceneId, trackId: 'synth' });
    await page.waitForTimeout(3000);
    expect(await level(page), 'the part is heard in the other scene').toBeGreaterThan(-40);
    await play(page); // Stop
    await reopen(page, two);
    expect(await names(page, two)).toEqual(['synth']);
    expect(await names(page, sceneId), 'the first scene keeps its own').toEqual(['other', 'synth']);
    await tool(page, 'scene_add_track', { sceneId: two, trackId: bass });
    expect(await names(page, sceneId, '@signalsandsorcery/bass-generator'), 'moved').toEqual([]);
    expect((await names(page, two, '@signalsandsorcery/bass-generator'))).toEqual(['bass']);
  });

  test('a sample is edited, fitted, added, trimmed, put on a drum track and deleted by tools: heard so', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => info.outputPath(name), []);
    writeFileSync(info.outputPath('door 120bpm.wav'), tone(480, 0.1, 8)); // four bars
    await tool(page, 'import_samples', { paths: [info.outputPath('door 120bpm.wav')] });
    const list = async () => (await tool(page, 'sample_track_list', { sceneId })).tracks as { id: string; displayName: string }[];
    await tool(page, 'dsl_sample_add', { selector: 'door' });
    const [track] = await list();
    await play(page);
    const plain = await level(page);
    expect(plain, 'the sample is heard').toBeGreaterThan(-40);
    expect(await bars(page)).toEqual([true, true, true, true]);
    // A panel that cuts its audio notes the whole file first.
    const file = info.outputPath('door 120bpm.wav');
    await panel(page, LOOPS, sceneId, 'setRawAudioFilePath', track!.id, file);
    const cut = await tool(page, 'track_audio_cues', { track: track!.id });
    expect(readFileSync(String(cut.rawAudioFilePath)).equals(readFileSync(file)), 'it names the file it was cut from').toBe(true);
    await tool(page, 'track_audio_trim', { track: track!.id, startSample: 0, durationSamples: 48_000 * 4 });
    expect(await bars(page), 'its first two bars').toEqual([true, true, false, false]);
    await tool(page, 'sample_track_delete', { trackId: track!.id });
    expect(await list()).toEqual([]);
    expect(await level(page), 'deleted').toBeLessThan(-90);

    const soft = await tool(page, 'edit_sample', { sampleName: 'door', operations: [{ tool: 'gain', params: { db: -6 } }], newName: 'softer.wav' });
    await tool(page, 'add_sample_track', { sampleId: soft.newSampleId });
    await page.waitForTimeout(8000);
    expect(plain - await level(page), 'the edited copy is 6 dB softer').toBeCloseTo(6, 0);
    await tool(page, 'sample_track_delete', { trackId: (await list())[0]!.id });
    await tool(page, 'scene_set_bars', { sceneId, barLength: 8 });
    const fitted = await tool(page, 'fit_sample_to_scene', { sampleName: 'door', sceneId });
    await tool(page, 'add_sample_track', { sampleId: fitted.fittedSampleId });
    await page.waitForTimeout(16_000);
    expect((await heard(page, 17)).quarters.map(value => value > -60), 'fitted to twice the length').toEqual([true, true, true, true]);
    await tool(page, 'sample_track_delete', { trackId: (await list())[0]!.id });

    const { id } = await panel(page, DRUMS, sceneId, 'createTrack', { name: 'Kick', role: 'kicks', loadSynth: false }) as { id: string };
    await panel(page, DRUMS, sceneId, 'writeMidiClip', id, { notes: [0, 16].map(startBeat => ({ pitch: 36, startBeat, durationBeats: 16, velocity: 100 })) });
    await tool(page, 'dsl_set_drum_kit', { track: 'Kick', sample: info.outputPath('door 120bpm.wav') });
    await page.waitForTimeout(16_000);
    expect(await level(page), 'the drum track plays the file').toBeGreaterThan(-45);
  });

  test('projects made, saved, copied, checked and switched, notes and lyrics, by tools', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const here = await project(page) as unknown as { id: string; path: string };
    await tool(page, 'sas_project_notes_write', { body: 'the chorus is late', mode: 'append' });
    await tool(page, 'arrangement_start', {});
    await tool(page, 'lyrics_set_description', { description: 'a night train' });
    await tool(page, 'lyrics_set_section', { index: 0, lines: ['the last light goes'] });
    await tool(page, 'project_save', {});
    const copy = info.outputPath('copy.sasproject');
    await tool(page, 'project_export', { outputPath: copy });
    expect(existsSync(copy)).toBe(true);
    const check = () => page.evaluate(path => (window as unknown as { electronAPI: { tools: { execute(m: string, p: object): Promise<{ result?: { changes?: { ok?: boolean } } }> } } }).electronAPI.tools.execute('project_verify_backup', { path }), copy);
    expect((await check()).result?.changes?.ok).toBe(true);

    await finished(page, (await tool(page, 'create_project', { name: 'Sketch' })).jobId);
    await expect.poll(async () => (await project(page) as { name?: string }).name).toBe('Sketch');
    await finished(page, (await tool(page, 'project_create_new_engine', { name: 'Third' })).jobId);
    await expect.poll(async () => (await project(page) as { name?: string }).name).toBe('Third');
    for (const open of [() => tool(page, 'project_switch', { projectId: here.id }), () => tool(page, 'project_open', { path: copy })]) {
      await open();
      await apiReady(page);
      expect((await project(page)).scenes.map(({ id }) => id)).toContain(sceneId);
      expect((await tool(page, 'sas_project_notes_read', {})).body).toBe('the chorus is late');
      expect(JSON.stringify(await tool(page, 'lyrics_get', {}))).toMatch(/a night train.*the last light goes|the last light goes.*a night train/);
      expect(await names(page, sceneId)).toEqual(['synth']);
    }
  });
});
