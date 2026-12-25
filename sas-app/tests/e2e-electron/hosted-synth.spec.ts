import { expect, test } from './fixtures/electron-fixture';
import { SYNTH } from '../flows/studio-page';
import { isolatedWithPlugins } from './isolated-profile';
import { allow, compose, heard, panel, play, readWav, reopen, silent, tool } from './tones';

/**
 * One plug-in instrument from the scan to the exported file: the one that STUDIO_SYNTH names, or Surge XT. It must be
 * installed: the engine looks for plug-ins in the folders of the computer and of the real user, whatever HOME says.
 */
const wanted = process.env.STUDIO_SYNTH ?? 'Surge XT';

test.describe('A plug-in instrument in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(170_000);

  test('it is found, heard, silent after Stop, heard after reopening, and in the exported song', async ({ page, electronApp }, info) => {
    const { sceneId } = await compose(page, (file) => info.outputPath(file), []);
    let name: string | undefined;
    await expect.poll(async () => {
      const found = (await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[];
      return name = found.map((one) => one.name).find((one) => one === wanted);
    }, { timeout: 90_000, message: `${wanted} is found` }).toBeTruthy();
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Hosted', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 16 }, (_, startBeat) => ({ pitch: 69, startBeat, durationBeats: 0.9, velocity: 100 })) });
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, name!);
    await play(page);
    const { level } = await heard(page);
    expect(level, 'the plug-in is heard').toBeGreaterThan(-40);
    await play(page);
    await silent(page, 'and stops');
    await reopen(page, sceneId);
    await play(page);
    expect(Math.abs((await heard(page)).level - level), 'as loud after reopening').toBeLessThan(1);
    await play(page);
    await silent(page);

    await allow(electronApp);
    await tool(page, 'arrangement_start', {});
    const { jobId } = await tool(page, 'arrangement_export', { outputs: ['mix'], path: info.outputPath('songs'), name: 'Hosted', tail: '0' });
    let job: { status?: string; error?: string; result?: { changes?: { files?: { kind: string; path: string }[] } } } = {};
    await expect.poll(async () => (job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 })).status, { timeout: 60_000 }).not.toMatch(/running|pending|queued/);
    expect(job.error ?? job.status).toBe('completed');
    const { left } = readWav(job.result!.changes!.files!.find(({ kind }) => kind === 'mix')!.path);
    const peak = 20 * Math.log10(Math.max(1e-6, left.reduce((most, v) => Math.max(most, Math.abs(v)), 0)));
    console.log('MEASURED hosted', JSON.stringify({ name, level, peak }));
    expect(Math.abs(peak - level), 'and the same in the file').toBeLessThan(3);
  });
});
