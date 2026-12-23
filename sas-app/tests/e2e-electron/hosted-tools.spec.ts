import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { SYNTH } from '../flows/studio-page';
import { engine } from './engine-call';
import { isolatedWithPlugins } from './isolated-profile';
import { compose, heard, panel, play, reopen, tool } from './tones';

/** Tools that need an installed plug-in instrument (Surge XT), on Desktop: STUDIO_PLUGIN_FLOWS=1. */

async function done(page: Page, jobId: unknown): Promise<void> {
  if (!jobId) return;
  await expect.poll(async () => { const job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
}

test.describe('Tools for a plug-in instrument in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(170_000);

  test('a sound chosen by name is the plug-in\'s own, comes back when it is chosen again, and a shuffle takes another; heard and saved', async ({ page }) => {
    const { sceneId } = await compose(page, name => name, []);
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'lead' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 16 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.9, velocity: 100 })) });
    const { presets } = await tool(page, 'dsl_list_presets', { category: 'Keys-Low' }) as { presets: ({ name: string } | string)[] };
    const names = presets.map(preset => typeof preset === 'string' ? preset : preset.name);
    expect(names.length, 'the presets that come with Studio').toBeGreaterThan(1);
    const label = async () => await panel(page, SYNTH, sceneId, 'getSceneData', sceneId, `track:${id}:presetName`);
    const state = async () => JSON.stringify(await panel(page, SYNTH, sceneId, 'getPluginState', id, 0));
    const choose = async (preset: string, nonce: number) => { await done(page, (await tool(page, 'dsl_set_preset', { track: 'Lead', preset, category: 'Keys-Low', nonce })).jobId); expect(await label()).toBe(preset); return state(); };

    const first = await choose(names[0]!, 1);
    expect(await choose(names[1]!, 2), 'another sound').not.toBe(first);
    await play(page);
    expect((await heard(page)).level, 'it is heard').toBeGreaterThan(-60);
    expect(await choose(names[0]!, 3), 'and the first one again').toBe(first);

    await done(page, (await tool(page, 'dsl_shuffle_preset', { track: 'Lead' })).jobId);
    const shuffled = await label();
    expect(shuffled).not.toBe(names[0]);
    expect(await state()).not.toBe(first);
    await play(page);
    await reopen(page, sceneId);
    expect(await label(), 'after a reopen').toBe(shuffled);
    await play(page);
    expect((await heard(page)).level).toBeGreaterThan(-60);
  });

  test('the restarted plug-in host is another one, and the plug-in\'s track is heard again', async ({ page }) => {
    const { sceneId } = await compose(page, name => name, []);
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Hosted', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 16 }, (_, startBeat) => ({ pitch: 72, startBeat, durationBeats: 0.9, velocity: 100 })) });
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
    await play(page);
    await expect.poll(async () => (await heard(page, 0.5)).level, { timeout: 30_000 }).toBeGreaterThan(-60);
    const { pid } = await engine('plugin.getHostState');
    expect(pid).toBeTruthy();
    await tool(page, 'plugin_host_restart', { force: true });
    await expect.poll(async () => { const now = await engine('plugin.getHostState'); return now.state === 'up' && now.pid !== pid; }, { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await heard(page, 0.5)).level, { timeout: 30_000 }).toBeGreaterThan(-60);
  });
});
