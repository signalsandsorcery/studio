import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { isolated, isolatedWithPlugins } from './isolated-profile';
import CliHttpHelper from './fixtures/http-helper';
import { allow, readWav, tone, tool as fromPage } from './tones';

/** A whole song the way an agent makes it: every step a tool, not one press in the window, and the file as the judge. */

/** The page's own door, or without a page the one that `sas` and other agents use. */
type Door = Page | CliHttpHelper;
async function tool(door: Door, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!(door instanceof CliHttpHelper)) return fromPage(door, method, params);
  const { success, changes, error } = await door.execute(method, params);
  expect(success, `${method}: ${error ?? 'refused'}`).toBe(true);
  return changes ?? {};
}

const BARS = 2;
const BAR_FRAMES = 48_000 * 2; // 120 BPM

async function finished(page: Door, jobId: unknown): Promise<Record<string, unknown>> {
  let job: { status?: string; error?: string; result?: { changes?: Record<string, unknown> } } = {};
  await expect.poll(async () => { job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5, nonce: Math.random() }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
  return job.result?.changes ?? {};
}
async function mix(page: Door, path: string, name: string): Promise<Float64Array> {
  const { files } = await finished(page, (await tool(page, 'arrangement_export', { outputs: ['mix'], path, name, tail: '0' })).jobId) as { files: { kind: string; path: string }[] };
  return readWav(files.find(({ kind }) => kind === 'mix')!.path).left;
}
/** How much of one tone a stretch holds: its amplitude. */
function amount(sound: Float64Array, hertz: number, from: number, to: number): number {
  let sin = 0, cos = 0;
  for (let i = from; i < to; i++) { const w = 2 * Math.PI * hertz * i / 48_000; sin += sound[i]! * Math.sin(w); cos += sound[i]! * Math.cos(w); }
  return 2 * Math.hypot(sin, cos) / (to - from);
}

test.describe('A song made by tools alone, in a disposable desktop profile', () => {
  test.skip(!isolated && !isolatedWithPlugins, 'Dedicated isolated native runner required');
  test.setTimeout(isolatedWithPlugins ? 240_000 : 170_000);

  // The model is a stand-in: whatever it is asked for, it answers one long note a bar.
  const answers = join(tmpdir(), 'song-answers.json');
  test.beforeAll(() => {
    process.env.MOCK_LLM_BACKEND = '1'; process.env.MOCK_LLM_FIXTURE_FILE = answers;
    writeFileSync(answers, JSON.stringify({ answers: [{ when: '', content: JSON.stringify({ meta: { role: 'pads', key: 'C', mode: 'major', bars: BARS, time_signature: '4/4', swing: 0 },
      notes: Array.from({ length: BARS }, (_, bar) => ({ pitch: 60, start_qn: bar * 4, dur_qn: 4, vel: 100, startBeat: bar * 4, durationBeats: 4, velocity: 100 })) }) }] }));
  });
  test.afterAll(() => { delete process.env.MOCK_LLM_BACKEND; delete process.env.MOCK_LLM_FIXTURE_FILE; });

  for (const without of ['', ', with no page in the window'] as const) test(`project, scenes, tracks, sounds, notes, mixer, movement, a transition and an arrangement: exported, opened again, exported the same${without}`, async ({ page: window, electronApp }, info) => {
    test.skip(isolatedWithPlugins && !!without, 'The plug-in is judged once');
    await allow(electronApp);
    let page: Door = window;
    if (without) {
      page = new CliHttpHelper();
      await page.waitForReady();
      await window.goto('about:blank');
    }
    const folder = info.outputPath('songs');
    mkdirSync(folder);
    await finished(page, (await tool(page, 'create_project', { name: 'By tools' })).jobId);
    const { path } = await tool(page, 'project_get_status', {}) as { path?: string };
    const blank = (await tool(page, 'scene_get_all', {})).scenes as { id?: string; sceneId?: string }[];

    const made: Record<string, { sceneId: string; track: string; hertz: number }> = {};
    for (const [name, hertz] of [['Night', 480], ['Day', 720]] as const) {
      const sceneId = String((await tool(page, 'scene_create', { name })).sceneId);
      await tool(page, 'scene_activate', { sceneId });
      await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F', genre: 'house' });
      await tool(page, 'scene_set_bars', { sceneId, barLength: BARS });
      const { trackId } = await tool(page, 'panel_create_track', { panel: 'synths', name: `${name} pad`, loadSynth: false });
      const samplePath = info.outputPath(`${name}.wav`);
      writeFileSync(samplePath, tone(hertz, 0.2));
      await tool(page, 'dsl_set_instrument_sampler', { track: trackId, name: `${name} tone`, zones: [{ samplePath, rootKey: 60, minKey: 0, maxKey: 127 }] });
      if (name === 'Night') await tool(page, 'midi_write_notes', { track: trackId, notes: [{ pitch: 60, startBeat: 0, durationBeats: BARS * 4, velocity: 100 }] });
      else await finished(page, (await tool(page, 'dsl_generate_midi', { track: trackId, description: 'one long note a bar', bars: BARS })).jobId);
      made[name] = { sceneId, track: String(trackId), hertz };
    }
    const { Night, Day } = made as { Night: typeof made[string]; Day: typeof made[string] };
    for (const scene of blank) await tool(page, 'scene_delete', { sceneId: scene.sceneId ?? scene.id });

    await tool(page, 'dsl_track_volume', { trackId: Night.track, volume: 0.5 });
    await tool(page, 'scene_set_level', { scene: Day.sceneId, levelDb: -6 });
    await tool(page, 'scene_activate', { sceneId: Day.sceneId });
    await tool(page, 'plugin_enable', { pluginId: '@signalsandsorcery/animate' });
    await tool(page, 'dsl_animate_add', { type: 'tremolo', targets: 'Day pad', amount: 0.5, rate: '1/4' });

    const bridge = String((await tool(page, 'create_transition_scene', { fromScene: 'Night', toScene: 'Day', barLength: BARS })).sceneId);
    await finished(page, (await tool(page, 'transition_add_fade', { track: 'Night pad', direction: 'out', gesture: 'volume', transitionScene: bridge })).jobId);
    await finished(page, (await tool(page, 'transition_add_fade', { track: 'Day pad', direction: 'in', gesture: 'volume', transitionScene: bridge })).jobId);

    await tool(page, 'arrangement_start', {});
    const sections = async () => ((await tool(page, 'arrangement_get', { nonce: Math.random() })).instances as { sceneId: string }[]).map(({ sceneId }) => sceneId);
    const at = (await sections()).indexOf(bridge);
    if (at !== 1) await tool(page, 'arrangement_move_instance', { index: at, toIndex: 1 });
    const order = [Night.sceneId, bridge, Day.sceneId];
    expect(await sections()).toEqual(order);
    await tool(page, 'arrangement_place_treatment', { index: 0, track: 'Night pad', type: 'gap', bar: 2 });

    const quarter = BAR_FRAMES / 4;
    // Where the plug-ins are scanned (STUDIO_PLUGIN_FLOWS=1), one of them is part of the song: half its wet level, on Night's track.
    let effect = false;
    if (isolatedWithPlugins) {
      let found: { pluginId: string; name: string } | undefined;
      await expect.poll(async () => (found = ((await tool(page, 'list_effects', { nonce: Math.random() })).effects as { pluginId: string; name: string }[]).find(({ name }) => name === 'Surge XT Effects'))?.name, { timeout: 60_000 }).toBe('Surge XT Effects');
      const dry = amount(await mix(page, folder, 'Without'), Night.hertz, quarter, 2 * quarter);
      await tool(page, 'fx_add_plugin', { track: Night.track, pluginId: found!.pluginId });
      effect = true;
      await tool(page, 'dsl_fx_set_param', { track: Night.track, fx: 'Surge', paramName: 'Wet Level', value: 0.5 });
      const through = amount(await mix(page, folder, 'Through'), Night.hertz, quarter, 2 * quarter);
      expect(through, 'the effect is in the file').toBeLessThan(dry * 0.9);
      expect(through).toBeGreaterThan(dry * 0.05);
    }

    const first = await mix(page, folder, 'First');
    expect(first.length).toBe(3 * BARS * BAR_FRAMES);
    const loud = (hertz: number) => Array.from({ length: 24 }, (_, i) => amount(first, hertz, i * quarter, (i + 1) * quarter));
    const night = loud(Night.hertz), day = loud(Day.hertz);
    const silent = (part: number[]) => expect(Math.max(...part)).toBeLessThan(0.001);
    const steady = (part: number[]) => { expect(Math.min(...part)).toBeGreaterThan(effect ? 0.02 : 0.03); expect(Math.max(...part) / Math.min(...part)).toBeLessThan(1.1); };
    const rising = (part: number[]) => expect([...part].sort((a, b) => a - b)).toEqual(part);
    steady(night.slice(0, 6)); silent(night.slice(6, 8)); silent(day.slice(0, 8)); // Night, and its gap
    rising(night.slice(8, 16).reverse()); rising(day.slice(8, 16)); // the bridge: one goes, the other comes
    expect(Math.min(night[8]!, day[15]!)).toBeGreaterThan(5 * Math.max(night[15]!, day[8]!));
    silent(night.slice(16)); steady(day.slice(16)); // Day

    await tool(page, 'project_save', {});
    await tool(page, 'project_close', {});
    await tool(page, 'project_open', { path });
    await expect.poll(sections).toEqual(order);
    const again = await mix(page, folder, 'Again');
    expect(again.length).toBe(first.length);
    expect(again.reduce((most, v, i) => Math.max(most, Math.abs(v - first[i]!)), 0), 'the song as it was before it was closed').toBeLessThan(1e-4);
    if (without) expect(window.url(), 'no step brought the page back').toBe('about:blank');
    if (effect) expect((await tool(page, 'fx_list_plugins', { track: Night.track })).plugins).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Surge XT Effects', enabled: true })]));
  });
});
