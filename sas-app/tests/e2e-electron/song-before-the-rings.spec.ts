import { cpSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { project, SYNTH } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { engine } from './engine-call';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { panel, tone, tool } from './tones';

/**
 * A song whose layers were made by an engine that cut every sound at its scene's end, opened with one that lets it ring on.
 * STUDIO_SONG_BEFORE_RINGS names the song's folder. Nothing there yet: the first case makes the song, with the older
 * engine staged. The song is there: the second case opens a copy of it, with the newer engine staged.
 */

const SONG = process.env.STUDIO_SONG_BEFORE_RINGS ?? '';
const made = SONG !== '' && existsSync(SONG);
/** Each scene is two bars of one second. Its one note begins half a second before its end and sounds for a second and a half. */
const SCENE = 2, NOTE_BEAT = 6, NOTE_SECONDS = 1.5;
type Api = { electronAPI: {
  arrangement: {
    play(from?: number): Promise<{ ok: boolean; error?: string }>;
    stop(toStart: boolean): Promise<unknown>;
    getPosition(): Promise<{ data: { positionSeconds: number; playing: boolean } | null }>;
    on(channel: string, heard: (event: { type?: string; message?: string }) => void): () => void;
  };
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number }> };
} };
interface Played { /** What the engine's door told the page. */ told: string[]; /** Everything the page showed. */ shown: string[]; /** Position in the song (past its end: by the clock) and level. */ levels: [number, number][] }

/** One press on Play, the song followed to its end and a second and a half beyond. */
async function playThrough(page: Page, seconds: number): Promise<Played> {
  const button = page.getByTestId('arrangement-play');
  await expect(button).toHaveText('Play');
  await expect(button).toBeEnabled();
  const following = page.evaluate(async length => {
    const { arrangement, masterMonitor } = (window as unknown as Api).electronAPI;
    const told: string[] = [], shown: string[] = [], levels: [number, number][] = [];
    const off = arrangement.on('arrangement:playback-event', ({ type, message }) => { told.push(`${type}: ${message ?? ''}`); });
    let ended = 0, begun = 0;
    for (const start = performance.now(); performance.now() - start < 60_000; await new Promise(next => setTimeout(next, 15))) {
      for (const one of document.querySelectorAll('[role=status], [role=alert], [data-testid=arrangement-play]')) {
        const words = one.textContent!.replace(/\s+/g, ' ').trim();
        if (words && !shown.includes(words)) shown.push(words);
      }
      const [{ data }, { leftDb, rightDb }] = await Promise.all([arrangement.getPosition(), masterMonitor.getLevels()]);
      if (data?.playing) { begun = performance.now() - data.positionSeconds * 1000; levels.push([data.positionSeconds, Math.max(leftDb, rightDb)]); }
      else if (begun) {
        ended ||= performance.now();
        levels.push([Math.max(length, (performance.now() - begun) / 1000), Math.max(leftDb, rightDb)]);
        if (performance.now() - ended > 1500) break;
      }
    }
    off();
    return { told, shown, levels };
  }, seconds);
  await page.waitForTimeout(100);
  await button.click();
  return following;
}
/** The loudest reading between two moments of the song. */
const loudest = ({ levels }: Played, from: number, to: number): number =>
  Math.round(10 * Math.max(-120, ...levels.filter(([at]) => at >= from && at < to).map(([, db]) => db))) / 10;
/** What is heard of each scene's note, of what rings past its scene, and after the song. */
const heardOf = (played: Played) => ({
  first: loudest(played, 1.65, 1.95), ringsOn: loudest(played, 2.3, 2.9), transition: loudest(played, 3.55, 3.95),
  second: loudest(played, 5.65, 5.95), afterTheSong: loudest(played, 6.3, 6.9),
});
const waits = ({ told }: Played): string[] => told.filter(one => one.startsWith('play-pending'));
const files = (song: string): string[] => readdirSync(join(song, 'stems')).sort();
const state = async () => await engine('arrangement.getState') as { missingStems: unknown[]; tracks: { stemFresh?: boolean }[] };

test.describe('A song from before the last notes rang on, in a disposable desktop profile', () => {
  test.skip(!isolated || SONG === '', 'STUDIO_SONG_BEFORE_RINGS names the folder of the song');
  test.setTimeout(170_000);

  // The model that writes the transition's notes is a stand-in: the same one note.
  const answers = join(tmpdir(), 'ring-answers.json');
  test.beforeAll(() => {
    process.env.MOCK_LLM_BACKEND = '1'; process.env.MOCK_LLM_FIXTURE_FILE = answers;
    writeFileSync(answers, JSON.stringify({ answers: [{ when: '', content: JSON.stringify({ meta: { role: 'pads', key: 'C', mode: 'major', bars: SCENE, time_signature: '4/4', swing: 0 },
      notes: [{ pitch: 60, start_qn: NOTE_BEAT, dur_qn: 1, vel: 127, startBeat: NOTE_BEAT, durationBeats: 1, velocity: 127 }] }) }] }));
  });
  test.afterAll(() => { delete process.env.MOCK_LLM_BACKEND; delete process.env.MOCK_LLM_FIXTURE_FILE; });

  test('it is made and kept', async ({ page }, info) => {
    test.skip(made, 'the song is there already');
    const bridge = { id: '' };
    const { scenes } = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool', async (name, sceneId) => {
      const [{ id }] = await panel(page, SYNTH, sceneId, 'getPluginTracks') as [{ id: string }];
      const file = info.outputPath(`${name} rings.wav`);
      writeFileSync(file, tone(name === 'A' ? 480 : 720, 0.1, NOTE_SECONDS));
      await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name, zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127, openEnded: true }] });
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: NOTE_BEAT, durationBeats: 1, velocity: 127 }] });
      if (name !== 'B') return;
      bridge.id = String((await tool(page, 'create_transition_scene', { fromScene: 'A', toScene: 'B', barLength: 2 })).sceneId);
      for (const [track, direction] of [['A', 'out'], ['B', 'in']]) {
        const { jobId } = await tool(page, 'transition_add_fade', { track, direction, gesture: 'volume', transitionScene: bridge.id });
        await expect.poll(async () => { const job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5, nonce: Math.random() }); return job.error ?? job.status; }, { timeout: 30_000 }).toBe('completed');
      }
    });
    const order = async () => ((await tool(page, 'arrangement_get', { nonce: Math.random() })).instances as { sceneId: string }[]).map(one => one.sceneId);
    const at = (await order()).indexOf(bridge.id);
    if (at !== 1) await tool(page, 'arrangement_move_instance', { index: at, toIndex: 1 });
    expect(await order()).toEqual([scenes.A, bridge.id, scenes.B]);
    const heard = heardOf(await playThrough(page, 3 * SCENE));
    console.log('MEASURED made', JSON.stringify(heard));
    for (const [what, level] of Object.entries({ first: heard.first, second: heard.second })) expect(level, what).toBeGreaterThan(-30);
    expect(await state()).toMatchObject({ missingStems: [] });
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_save', {});
    await tool(page, 'project_close', {});
    expect(files(path).length, 'its layers are in the project').toBeGreaterThan(2);
    cpSync(path, SONG, { recursive: true });
  });

  test('its layers are made again at the first Play, which then plays by itself; the last notes ring on, and it is all kept', async ({ page }, info) => {
    test.skip(!made, 'the first case makes the song, with the older engine');
    const path = info.outputPath('Before.sasproject');
    cpSync(SONG, path, { recursive: true });
    const old = files(path);
    const open = async () => {
      await tool(page, 'project_open', { path, nonce: Math.random() });
      await expect.poll(async () => (await project(page).catch(() => null) as { path?: string } | null)?.path).toBe(path);
      const show = page.getByRole('button', { name: 'Show arranger' });
      await show.or(page.getByRole('button', { name: 'Hide arranger' })).first().waitFor();
      if (await show.isVisible()) await show.click();
      await expect(page.getByTestId('arrangement-play'), 'the song\'s own Play, with nothing pressed before it').toBeEnabled({ timeout: 20_000 });
    };
    await open();
    const first = await playThrough(page, 3 * SCENE), heard = heardOf(first), after = await state(), now = files(path);
    await tool(page, 'project_save', {});
    await tool(page, 'project_close', {});
    const kept = files(path);
    await open();
    const again = await playThrough(page, 3 * SCENE), heardAgain = heardOf(again);
    console.log('MEASURED opened', JSON.stringify({ heard, told: first.told, shown: first.shown, old: old.length, now: now.length, kept: kept.length, heardAgain, toldAgain: again.told, shownAgain: again.shown }));

    expect(waits(first), 'it says that it prepares').not.toHaveLength(0);
    expect(first.shown.join(' | '), 'on the page too').toMatch(/Starting|Preparing the arrangement's audio|layer stems/);
    expect(after.missingStems).toEqual([]);
    expect(after.tracks.every(one => one.stemFresh)).toBe(true);
    for (const sound of [heard, heardAgain]) {
      expect(sound.first, 'the first scene').toBeGreaterThan(-30);
      expect(sound.second, 'the second scene').toBeGreaterThan(-30);
      expect(Math.abs(sound.ringsOn - sound.first), 'the first scene\'s note rings on into the transition').toBeLessThan(1);
      expect(sound.transition, 'the transition has its own two layers').toBeGreaterThan(-40);
    }
    expect(waits(again), 'opened again, nothing is prepared').toEqual([]);
    expect(files(path), 'and nothing is made').toEqual(kept);
  });
});
