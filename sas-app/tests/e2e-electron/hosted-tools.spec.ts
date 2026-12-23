import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { apiReady, openPanel, SYNTH } from '../flows/studio-page';
import { engine } from './engine-call';
import { isolatedWithPlugins } from './isolated-profile';
import { compose, heard, panel, PARTS, play, reopen, tool } from './tones';

/** Tools that need an installed plug-in instrument (Surge XT), on Desktop: STUDIO_PLUGIN_FLOWS=1. */

/** How many windows on the screen belong to a process, as macOS lists them. */
const windowsOf = (pid: number): number => Number(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `
  ObjC.import('CoreGraphics');
  ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)))
    .filter(w => w.kCGWindowOwnerPID === ${pid} && w.kCGWindowBounds.Width > 100 && w.kCGWindowBounds.Height > 100).length`], { timeout: 10_000 }));

async function done(page: Page, jobId: unknown): Promise<void> {
  if (!jobId) return;
  await expect.poll(async () => { const job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
}

/** A new profile looks for plug-ins first; until then none can be loaded, and the tools say so. */
const scanned = (page: Page) => expect.poll(async () => ((await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[]).map(({ name }) => name),
  { timeout: 60_000, message: 'the instrument these tests use is found' }).toContain('Surge XT');

test.describe('Tools for a plug-in instrument in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(170_000);

  test('a sound chosen by name is the plug-in\'s own, comes back when it is chosen again, and a shuffle takes another; heard and saved', async ({ page }) => {
    await scanned(page);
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

  test('a knob that was turned and not saved is still there after the plug-in host stopped twice, and nothing is called lost', async ({ page }) => {
    await scanned(page);
    const { sceneId } = await compose(page, name => name, []);
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'lead' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
    const lost = page.locator('h4', { hasText: 'Plugin changes lost' }).locator('xpath=following-sibling::p');
    const { parameters } = await tool(page, 'fx_list_params', { track: 'Lead', pluginIndex: 0 }) as { parameters: { name: string; index: number; currentValue: number }[] };
    const knob = parameters.find(({ name }) => /cutoff/i.test(name))!;
    const turned = knob.currentValue > 0.5 ? 0.2 : 0.8;
    await tool(page, 'project_save', {});
    await tool(page, 'fx_set_param', { track: 'Lead', pluginIndex: 0, paramIndex: knob.index, value: turned });
    await page.waitForTimeout(700); // the engine stores a turned knob a moment after the last value
    // This profile's own host.
    for (let times = 0; times < 2; times++) {
      const { pid } = await engine('plugin.getHostState');
      process.kill(pid, 'SIGKILL');
      await expect.poll(async () => { const now = await engine('plugin.getHostState'); return now.state === 'up' && now.pid !== pid; }, { timeout: 15_000, intervals: [50] }).toBe(true);
      await page.waitForTimeout(700); // the plug-in is loaded again
    }
    const after = (await tool(page, 'fx_list_params', { track: 'Lead', pluginIndex: 0, nonce: 1 })).parameters as typeof parameters;
    expect(after.find(({ index }) => index === knob.index)!.currentValue).toBeCloseTo(turned, 2);
    expect((await tool(page, 'plugin_host_status', { nonce: 1 })).lostChanges ?? []).toEqual([]);
    await expect(lost).toHaveCount(0);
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

  test('the window of an instrument and of an effect is opened by tools, and the instrument\'s is closed again', async ({ page }, info) => {
    test.skip(process.platform !== 'darwin', 'the list of windows is read from macOS');
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'lead' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
    const effect = async () => ((await tool(page, 'list_effects', { nonce: Math.random() })).effects as { pluginId: string; name: string }[]).find(({ name }) => name === 'Surge XT Effects')?.pluginId;
    await expect.poll(effect, { timeout: 60_000 }).toBeTruthy();
    await tool(page, 'fx_add_plugin', { track: 'synth', pluginId: await effect() });
    const { pid } = await engine('plugin.getHostState');
    const open = () => windowsOf(pid);
    expect(open()).toBe(0);
    await tool(page, 'instrument_open_editor', { track: 'Lead' });
    await expect.poll(open, 'the instrument\'s window').toBe(1);
    await tool(page, 'instrument_close_editor', { track: 'Lead' });
    await expect.poll(open, 'closed').toBe(0);
    await tool(page, 'fx_open_editor', { track: 'synth', fx: 'Surge XT Effects' });
    await expect.poll(open, 'the effect\'s window').toBe(1);
  });

  test.describe('with a stand-in for the model', () => {
    const ANSWERS = join(tmpdir(), 'hosted-answers.json');
    test.beforeAll(() => {
      process.env.MOCK_LLM_BACKEND = '1'; process.env.MOCK_LLM_FIXTURE_FILE = ANSWERS;
      writeFileSync(ANSWERS, JSON.stringify({ answers: [
        { when: 'music theory engine', content: JSON.stringify({ reasoning: 'x', genre: 'techno', key: 'A minor', progression: 'i-VI-III-VII', bpm: 126 }) },
        { when: 'Select the best Surge XT preset category', content: 'Keys' },
        { when: '', content: JSON.stringify({ meta: { role: 'keys', key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 },
          notes: Array.from({ length: 16 }, (_, beat) => ({ pitch: 60, start_qn: beat, dur_qn: 0.9, vel: 100, startBeat: beat, durationBeats: 0.9, velocity: 100 })) }) },
      ] }));
    });
    test.afterAll(() => { delete process.env.MOCK_LLM_BACKEND; delete process.env.MOCK_LLM_FIXTURE_FILE; });
    type Track = { id: string; name: string };
    const tracks = async (page: Page, sceneId: string) => (await tool(page, 'sas_inspect_scene', { sceneId, nonce: Math.random() })).tracks as Track[];
    /** The scene, with every other track of it muted. */
    async function alone(page: Page, sceneId: string, id: string): Promise<number> {
      for (const other of await tracks(page, sceneId)) await tool(page, 'dsl_track_mute', { trackId: other.id, mute: other.id !== id, nonce: Math.random() });
      return (await heard(page)).level;
    }

    test('a part, a fill and a whole beat are made with sounds of the plug-in, and each is heard', async ({ page }) => {
      const { sceneId } = await compose(page, name => name, []);
      await done(page, (await tool(page, 'generate_track', { role: 'keys', prompt: 'steady keys', name: 'Part' })).jobId);
      await tool(page, 'dsl_generate_fill', { family: 'snare-roll', density: 'dense', bars: 4, seed: 'one' });
      const made = await tracks(page, sceneId);
      expect(made.map(({ name }) => name)).toEqual(['Part', 'Fill (snare-roll)']);
      await play(page);
      for (const { id, name } of made) expect(await alone(page, sceneId, id), name).toBeGreaterThan(-60);

      await done(page, (await tool(page, 'make_beat', { vibe: 'dark techno', sceneName: 'Beat', roles: ['bass', 'keys'], bars: 4 })).jobId);
      const { scenes } = await tool(page, 'sas_inspect_project_summary', { nonce: Math.random() }) as { scenes: { id?: string; sceneId?: string; name: string; key: string }[] };
      const beat = scenes.find(({ name }) => name === 'Beat')!;
      expect(beat.key).toBe('A minor');
      const beatId = String(beat.id ?? beat.sceneId);
      await play(page); // Stop
      await reopen(page, beatId);
      expect(await tracks(page, beatId), 'after a reopen').toHaveLength(2);
      await play(page);
      for (const { id, name } of await tracks(page, beatId)) await expect.poll(() => alone(page, beatId, id), { message: name, timeout: 20_000 }).toBeGreaterThan(-60);
    });

    test('Create in the synth panel, pressed by a tool, writes the part that is heard', async ({ page }) => {
      const { sceneId } = await compose(page, name => name, []);
      const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'lead' }) as { id: string };
      await page.reload();
      await apiReady(page);
      await openPanel(page, 'synths');
      await tool(page, 'ui_panel_prompt_type', { panelId: SYNTH, text: 'steady keys' });
      await play(page);
      expect((await heard(page)).level, 'no notes yet').toBeLessThan(-90);
      await tool(page, 'ui_panel_generate_click', { panelId: SYNTH });
      // A new part comes in muted, so that it does not burst into what plays.
      await tool(page, 'dsl_track_mute', { trackId: id, mute: false });
      expect((await heard(page)).level).toBeGreaterThan(-60);
      await play(page); // Stop
      await reopen(page, sceneId);
      expect(await panel(page, SYNTH, sceneId, 'readMidiNotes', id), 'the notes are saved').toBeTruthy();
      await play(page);
      expect((await heard(page)).level, 'after a reopen').toBeGreaterThan(-60);
    });
  });
});
