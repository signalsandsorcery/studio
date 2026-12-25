import { writeFileSync } from 'node:fs';
import { project, SYNTH } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { master, panel, tone, tool, type Studio } from './tones';

/** Play right after a song is opened, while its sounds are still being read: the refusal says that, and a moment later it plays. */

/** How many long sounds a scene has, and how long each is, in seconds: enough that reading them takes longer than asking for Play. */
const SOUNDS = 5, SECONDS = 80;

test.describe('Play while the sounds of a song are still loading, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('the refusal names the sounds and nothing else, and then the song plays', async ({ page }, info) => {
    const file = (name: string) => info.outputPath(name);
    await arrangeSong(page, file, ['A', 'B'], 'page', async (name, sceneId) => {
      for (let i = 0; i < SOUNDS; i++) {
        const path = file(`${name}-${i}.wav`);
        writeFileSync(path, tone(200 + 40 * i + (name === 'A' ? 0 : 20), 0.01, SECONDS));
        const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: `${name}${i}`, role: 'pads' }) as { id: string };
        await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name: `${name}${i}`, zones: [{ samplePath: path, rootKey: 60, minKey: 0, maxKey: 127 }] });
        await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }] });
      }
    });
    // Its layers are rendered once, so the only thing a later Play can wait for is the sounds.
    await tool(page, 'arrangement_play', {});
    await expect.poll(() => master(page), { message: 'the song is heard', timeout: 20_000 }).toBeGreaterThan(-50);
    await tool(page, 'arrangement_stop', {});
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_save', {});
    await tool(page, 'project_close', {});

    const said = await page.evaluate(async (folder) => {
      const { tools } = (window as unknown as Studio).electronAPI;
      const from = performance.now(), answers: { at: number; ok: boolean; words: string }[] = [];
      const opened = tools.execute('project_open', { path: folder });
      while (performance.now() - from < 30_000) {
        const reply = await tools.execute('arrangement_play', { nonce: Math.random() }) as { result?: { success: boolean; error?: string; message?: string }; error?: string };
        const ok = reply.result?.success === true, words = ok ? '' : JSON.stringify(reply.result ?? reply.error);
        if (answers.at(-1)?.words !== words) answers.push({ at: Math.round(performance.now() - from), ok, words });
        if (ok) break;
        await new Promise((next) => setTimeout(next, 5));
      }
      await opened;
      return answers;
    }, path);
    console.log('MEASURED loading', JSON.stringify(said));
    expect(said.at(-1), 'it plays in the end').toMatchObject({ ok: true });
    const refused = said.filter(({ ok }) => !ok).map(({ words }) => words);
    expect(refused.filter((words) => /still loading/.test(words)), 'the sounds are named').not.toEqual([]);
    expect(refused.filter((words) => /handed between|handoff/.test(words)), 'nothing is handed over here').toEqual([]);
    await expect.poll(() => master(page), { message: 'the song is heard after that', timeout: 10_000 }).toBeGreaterThan(-50);
  });
});
