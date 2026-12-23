import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { allow, compose, panel, PARTS, pitchOf, readWav, reopen, tone, tool } from './tones';

/**
 * Tools that ask a model for notes, on Desktop, without a model: the app's own stand-in answers with what is in ANSWERS.
 * So this says nothing about how good a model's notes are; it says that the notes that come back are the ones heard.
 */

const ANSWERS = join(tmpdir(), 'model-answers.json');
const CHORDS = { reasoning: 'x', genre: 'techno', key: 'A minor', progression: 'i-VI-III-VII', bpm: 126 };
/** From now on the model answers with one note to each bar of four, and names these for a sound, a drum and a category. */
const answer = (pitch: number, names: Record<string, unknown> = {}) => writeFileSync(ANSWERS, JSON.stringify({ answers: [
  { when: 'music theory engine', content: JSON.stringify(CHORDS) },
  { when: 'preset category', content: 'Keys' },
  { when: 'drum-fill composition', content: JSON.stringify({ name: 'Rush', lengthBars: 1, parts: [{ role: names.role, notes: [{ pitch: 60, startBeat: 12, durationBeats: 4, velocity: 100 }] }] }) },
  { when: '', content: JSON.stringify({ ...names, meta: { role: 'lead', key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 },
    notes: Array.from({ length: 4 }, (_, bar) => ({ pitch, start_qn: bar * 4, dur_qn: 4, vel: 100, startBeat: bar * 4, durationBeats: 4, velocity: 100 })) }) },
] }));

async function run(page: Page, name: string, params: Record<string, unknown>): Promise<void> {
  const { jobId } = await tool(page, name, params);
  if (jobId) await expect.poll(async () => { const job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000, message: name }).toBe('completed');
}
const render = async (page: Page, trackId: string) => fileURLToPath(((await tool(page, 'sas_render_preview', { trackId, refresh: true, nonce: Math.random() })).audio as { url: string }).url);
const pitch = async (page: Page, trackId: string) => pitchOf(await render(page, trackId));
/** Which bars of a two-second bar have sound in their middle. */
const bars = async (page: Page, trackId: string) => {
  const { rate, left } = readWav(await render(page, trackId));
  return [0, 1, 2, 3].map(bar => left.subarray((bar * 2 + 0.5) * rate, (bar * 2 + 1.5) * rate).some(v => Math.abs(v) > 0.01));
};
type Scene = { scene: { name: string }; tracks: { id: string; name: string }[]; musical_context: { tempo: number; timeSignature: string; bars: number; key: string; chords: string[] } };
const inspect = async (page: Page, sceneId: string) => await tool(page, 'sas_inspect_scene', { sceneId, nonce: Math.random() }) as unknown as Scene;
/** A folder with one tone of 480 Hz becomes a library of its own. */
async function library(page: Page, folder: string, name: string, kind: 'drums' | 'instruments', role: string): Promise<{ packId: string; role: string }> {
  mkdirSync(join(folder, role), { recursive: true });
  writeFileSync(join(folder, role, 'Own C4.wav'), tone(480, 0.1));
  const scan = await tool(page, 'user_sample_scan', { sourcePath: folder, kind }) as { scanId: string; groups: { sourceFolder: string; suggestedRole: string }[] };
  const [group] = scan.groups;
  await tool(page, 'user_sample_import', { scanId: scan.scanId, packName: name, folderRoles: { [group!.sourceFolder]: group!.suggestedRole } });
  const { packs } = await page.evaluate(() => (window as unknown as { electronAPI: { invoke(channel: string): Promise<{ packs: { packId: string; displayName: string }[] }> } }).electronAPI.invoke('user-samples:list-packs'));
  return { packId: packs.find(({ displayName }) => displayName === name)!.packId, role: group!.suggestedRole };
}

test.describe('Generated parts in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  test.beforeAll(() => { process.env.MOCK_LLM_BACKEND = '1'; process.env.MOCK_LLM_FIXTURE_FILE = ANSWERS; answer(60); });
  test.afterAll(() => { delete process.env.MOCK_LLM_BACKEND; delete process.env.MOCK_LLM_FIXTURE_FILE; });

  test('the notes that come back are heard: written, revised, and for every empty track of the scene', async ({ page }, info) => {
    const { sceneId, ids: [synth] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const plain = await pitch(page, synth!);
    answer(72);
    await run(page, 'dsl_generate_midi', { track: 'synth', description: 'one high note', bars: 4 });
    expect(Math.abs(await pitch(page, synth!) - 2 * plain), 'an octave higher').toBeLessThanOrEqual(4);
    answer(60);
    await run(page, 'revise_track', { trackId: synth, direction: 'an octave lower' });
    expect(Math.abs(await pitch(page, synth!) - plain), 'and back').toBeLessThanOrEqual(4);

    const { id: empty } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'empty', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', empty, { name: 'empty', zones: [{ samplePath: info.outputPath('synth.wav'), rootKey: 60, minKey: 0, maxKey: 127 }] });
    answer(72);
    await run(page, 'generate_scene_midi_bulk', { sceneId, prompt: 'high' });
    expect(Math.abs(await pitch(page, empty) - 2 * plain), 'the empty one has notes now').toBeLessThanOrEqual(4);
    expect(Math.abs(await pitch(page, synth!) - plain), 'the other one keeps its own').toBeLessThanOrEqual(4);
    await reopen(page, sceneId);
    expect(Math.abs(await pitch(page, empty) - 2 * plain), 'after a reopen').toBeLessThanOrEqual(4);
  });

  test('drums and a whole scene, revised, keep their sound and get the notes', async ({ page }, info) => {
    const { sceneId, ids: [synth, bass] } = await compose(page, name => info.outputPath(name), PARTS);
    const [high, low] = [await pitch(page, synth!), await pitch(page, bass!)];
    answer(48);
    await run(page, 'dsl_generate_drums', { track: 'synth', style: 'one low drum', bars: 4 });
    expect(Math.abs(await pitch(page, synth!) - high / 2), 'an octave lower').toBeLessThanOrEqual(4);
    expect(await pitch(page, bass!), 'the other part is as it was').toBe(low);
    answer(72);
    await run(page, 'revise_scene', { sceneId, direction: 'an octave higher' });
    for (const [id, was] of [[synth!, high], [bass!, low]] as const) expect(Math.abs(await pitch(page, id) - 2 * was), 'both parts').toBeLessThanOrEqual(4);
    await tool(page, 'user_undo', {});
    expect(Math.abs(await pitch(page, bass!) - low), 'one Undo for the scene').toBeLessThanOrEqual(4);
    expect(Math.abs(await pitch(page, synth!) - high / 2)).toBeLessThanOrEqual(4);
  });

  test('a description becomes a scene\'s key, chords and tempo, for a scene there is and for a new one, and the summary tells the song', async ({ page }) => {
    await compose(page, name => name, []);
    const sceneId = String((await tool(page, 'scene_create', { name: 'Verse' })).sceneId);
    await run(page, 'scene_generate_contract', { sceneId, prompt: 'dark techno' });
    await run(page, 'compose_contract', { name: 'Bridge', description: 'dark techno', barLength: 2, timeSignature: '3/4' });
    const all = async () => {
      const { scenes } = await tool(page, 'sas_inspect_project_summary', { nonce: Math.random() }) as { scenes: { id?: string; sceneId?: string; name: string }[] };
      return Object.fromEntries(await Promise.all(scenes.map(async ({ id, sceneId: other, name }) => [name, (await inspect(page, String(id ?? other))).musical_context] as const)));
    };
    const made = await all();
    expect(made.Verse).toMatchObject({ key: 'A minor', bars: 4, timeSignature: '4/4' });
    expect(made.Bridge).toMatchObject({ key: 'A minor', bars: 2, timeSignature: '3/4' });
    const names = (chords: string[]) => [...new Set(chords)].map(chord => chord.split(':')[0]);
    expect(names(made.Verse!.chords)).toEqual(['A', 'F', 'C', 'G']);
    await expect(page.locator('[data-testid="vertical-scene-nav-scene"][title^="Bridge"]')).toBeVisible();
    await reopen(page, sceneId);
    expect(await all(), 'after a reopen').toEqual(made);
    const { summary } = await tool(page, 'summarize_project', { verbosity: 'detailed' }) as { summary: string };
    expect(summary).toContain(`has ${Object.keys(made).length} scenes`);
    expect(summary).toContain("Active scene: 'Verse'");
    expect(await all(), 'telling changes nothing').toEqual(made);
  });

  test('drums, a fill and an instrument part are written with the sounds of a library, and heard', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => name, []);
    const made: string[] = [];
    const DRUMS = '@signalsandsorcery/drum-generator', INSTRUMENTS = '@signalsandsorcery/instrument-generator';
    try {
      const drums = await library(page, info.outputPath('drums'), `Own drums ${Date.now()}`, 'drums', 'Kick');
      made.push(drums.packId);
      const bass = await library(page, info.outputPath('instruments'), `Own bass ${Date.now()}`, 'instruments', 'Bass');
      made.push(bass.packId);
      answer(40, { role: drums.role });
      const groove = String((await tool(page, `plugin:${DRUMS}:generate_drums`, { prompt: 'four on the floor', name: 'Groove' })).trackId);
      const sample = await pitch(page, groove);
      expect(sample, 'the drum at its own pitch').toBeGreaterThan(100);
      expect(await bars(page, groove)).toEqual([true, true, true, true]);
      const before = (await inspect(page, sceneId)).tracks.map(({ id }) => id);
      await tool(page, `plugin:${DRUMS}:drum_fills`, { action: 'generate', count: 1 });
      const [fill] = (await inspect(page, sceneId)).tracks.map(({ id }) => id).filter(id => !before.includes(id));
      expect(await bars(page, fill!), 'the fill is at the end').toEqual([false, false, false, true]);
      await tool(page, `plugin:${DRUMS}:drum_fills`, { action: 'remove', fill: '1' });
      expect((await inspect(page, sceneId)).tracks.map(({ id }) => id), 'and taken out').toEqual(before);

      answer(72, { category: bass.role });
      const part = String((await tool(page, `plugin:${INSTRUMENTS}:generate_instrument`, { prompt: 'high', name: 'Part' })).trackId);
      const high = await pitch(page, part);
      answer(60, { category: bass.role });
      await run(page, 'revise_track', { trackId: part, direction: 'an octave lower' });
      expect(Math.abs(2 * await pitch(page, part) - high), 'the same instrument, an octave lower').toBeLessThanOrEqual(4);
      await reopen(page, sceneId);
      expect(Math.abs(await pitch(page, groove) - sample), 'after a reopen').toBeLessThanOrEqual(2);
    } finally {
      for (const packId of made) await tool(page, 'user_sample_remove', { packId });
    }
  });
});
