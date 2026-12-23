import { writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { apiReady, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, heard, panel, PARTS, play, reopen, tone, tool } from './tones';

/** The agent's tools for tracks, buses, movement and placed audio on Desktop, heard at the master output or read from the reopened project. */

const LOOPS = '@signalsandsorcery/loops';
/** Which quarters of the loop sound. The scene is four bars at 120, so a quarter is a bar of two seconds. */
const bars = async (page: Page): Promise<boolean[]> => (await heard(page, 9)).quarters.map(level => level > -60);

test.describe('Track tools in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(175_000);

  test('level, pan, name, order, copy and role of a track, set by tools, are heard and kept', async ({ page }, info) => {
    const { sceneId, ids: [id] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const tracks = async () => await panel(page, SYNTH, sceneId, 'getPluginTracks') as { id: string; name: string; role?: string }[];
    await play(page);
    const plain = await heard(page);
    expect(plain.level, 'the tone is heard').toBeGreaterThan(-40);
    await tool(page, 'dsl_track_volume', { trackId: 'synth', volume: 0.2 });
    const soft = await heard(page);
    expect(plain.level - soft.level, 'the track is softer').toBeGreaterThan(6);
    await tool(page, 'dsl_track_pan', { trackId: 'synth', pan: -1 });
    const panned = await heard(page);
    expect(panned.left - panned.right, 'heard on the left only').toBeGreaterThan(40);

    // The copy starts with its note, at the top of the loop: two equal tracks are 6 dB louder than one.
    const copy = String((await tool(page, 'panel_duplicate_track', { track: 'synth' })).trackId);
    await expect.poll(async () => (await heard(page, 1)).level - panned.level, { timeout: 15_000, message: 'the copy is heard beside the track' }).toBeGreaterThan(5);
    await tool(page, 'dsl_track_rename', { trackId: id!, name: 'Air' });
    await tool(page, 'dsl_track_set_role', { track: id!, role: 'bass' });
    const made = String((await tool(page, 'panel_create_track', { panel: 'synths', name: 'Made', loadSynth: false })).trackId);
    await tool(page, 'track_reorder', { tracks: [made, copy, id!] });
    await play(page);
    await reopen(page, sceneId);
    expect((await tracks()).map(track => [track.id, track.name, track.role ?? null]), 'order, names and role are saved').toEqual([
      [made, 'Made', null], [copy, 'synth-copy', 'pads'], [id, 'Air', 'bass'],
    ]);
    await play(page);
    const again = await heard(page);
    expect(again.level - panned.level, 'both sound after the reopen').toBeGreaterThan(5);
    expect(again.left - again.right, 'on the left').toBeGreaterThan(40);
  });

  test('a part turned round and repeated by tools is heard where its notes went', async ({ page }, info) => {
    const { sceneId, ids: [id] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id!, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 }] });
    await play(page);
    expect(await bars(page), 'the first bar').toEqual([true, false, false, false]);
    await tool(page, 'dsl_midi_reverse', { track: 'synth', windowBeats: 16 });
    expect(await bars(page), 'reversed: the last bar').toEqual([false, false, false, true]);
    await tool(page, 'dsl_midi_reverse', { track: 'synth', windowBeats: 16 });
    await tool(page, 'dsl_midi_stutter', { track: 'synth', windowBeats: 16, repeats: 4 });
    expect(await bars(page), 'its first bar four times').toEqual([true, true, true, true]);
  });

  test('a bus and movement, set by tools, are heard and kept', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await play(page);
    const plain = await heard(page);
    await tool(page, 'dsl_bus_volume', { panel: 'synths', volumeDb: -12 });
    expect(plain.level - (await heard(page)).level, 'the bus 12 dB down').toBeCloseTo(12, 0);
    await tool(page, 'dsl_bus_volume', { panel: 'synths', volumeDb: 0 });
    await tool(page, 'dsl_bus_motion', { panel: 'synths', preset: 'pan-1/2' });
    expect((await heard(page, 4)).swing, 'the bus swings from side to side').toBeGreaterThan(6);
    await tool(page, 'dsl_bus_motion', { panel: 'synths', preset: 'off' });
    await tool(page, 'dsl_bus_sidechain', { panel: 'synths', amount: 1, preset: 'hard', source: 'four-floor' });
    const ducked = await heard(page, 4);
    expect(plain.low - ducked.low, 'the bus ducks').toBeGreaterThan(6);
    await play(page); await reopen(page, sceneId); await play(page);
    expect(plain.low - (await heard(page, 4)).low, 'the bus still ducks after the reopen').toBeGreaterThan(6);
    expect(await tool(page, 'dsl_bus_inspect', { panel: 'synths' })).toMatchObject({ sidechain: { engaged: true, amount: 1, preset: 'hard' } });
    await tool(page, 'dsl_bus_sidechain', { panel: 'synths', amount: 0 });

    await tool(page, 'plugin_enable', { pluginId: '@signalsandsorcery/animate' });
    const id = String((await tool(page, 'dsl_animate_add', { type: 'autopan', targets: 'synth', amount: 1, rate: '1/2' })).id);
    expect((await heard(page, 4)).swing, 'the autopan is wide').toBeGreaterThan(20);
    await tool(page, 'dsl_animate_update', { id, amount: 0.2 });
    const { swing } = await heard(page, 4);
    expect(swing, 'then narrow').toBeGreaterThan(0.5);
    expect(swing, 'then narrow').toBeLessThan(6);
    await tool(page, 'dsl_animate_remove', { id });
    expect((await heard(page, 4)).swing, 'then gone').toBeLessThan(0.1);
  });

  test('the panels stand in the order a tool gives them, also after a reload', async ({ page }) => {
    await compose(page, () => '', []);
    const order = () => page.locator('[data-testid^="accordion-header-"]').evaluateAll(all =>
      all.map(header => header.getAttribute('data-testid')!.replace('accordion-header-', '')).filter(id => id.includes('-generator')));
    const before = await order();
    expect(before.length, 'panels to move').toBeGreaterThan(2);
    const wanted = [before.at(-1)!, ...before.slice(0, -1)];
    await tool(page, 'panel_reorder', { panels: wanted });
    await expect.poll(order).toEqual(wanted);
    await page.reload(); await apiReady(page);
    await expect.poll(order).toEqual(wanted);
  });

  test('audio on a track is moved, muted, joined by a second clip and deleted by tools, and heard so', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), []);
    const file = info.outputPath('placed.wav');
    writeFileSync(file, tone(480, 0.1).subarray(0, 44 + 48_000 * 2 * 2));
    const { samples } = await panel(page, LOOPS, sceneId, 'importSamples', [file]) as { samples: { id: string }[] };
    const { id } = await panel(page, LOOPS, sceneId, 'createSampleTrack', samples[0]!.id, { name: 'Placed' }) as { id: string };
    await page.reload(); await apiReady(page);
    await play(page);
    expect(await bars(page), 'where it was placed').toEqual([true, false, false, false]);
    await tool(page, 'track_audio_offset', { track: 'Placed', offsetSamples: 48_000 * 4 });
    expect(await bars(page), 'four seconds later').toEqual([false, false, true, false]);
    await tool(page, 'track_place_audio_clip', { trackId: id, filePath: file, position: 6 });
    const placed = await bars(page);
    expect(placed[3], 'a clip at six seconds').toBe(true);
    await tool(page, 'sample_track_update', { trackId: id, muted: true, displayName: 'Hidden' });
    expect(await bars(page), 'muted').toEqual([false, false, false, false]);
    await play(page); await reopen(page, sceneId);
    const list = async () => (await tool(page, 'sample_track_list', { sceneId })).tracks as { id: string; displayName: string; muted: boolean }[];
    expect(await list()).toMatchObject([{ id, displayName: 'Hidden', muted: true }]);
    await tool(page, 'sample_track_update', { trackId: id, muted: false });
    await play(page);
    expect((await bars(page))[3], 'heard again after the reopen').toBe(true);
    await tool(page, 'sample_track_delete', { trackId: id });
    expect(await list()).toEqual([]);
    expect(await bars(page), 'deleted').toEqual([false, false, false, false]);
  });
});
