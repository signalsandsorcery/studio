import { expect, test } from './fixtures/electron-fixture';
import { arrangement, arrangeSong, listenToBars, playedBars } from './arranged';
import { isolated } from './isolated-profile';
import { master, tool } from './tones';

/*
 * The agent's arrangement tools on Desktop, judged by which track sounds in which bar when the Arranger plays, by how
 * loud it is, and by the arrangement the project holds; never by a tool's own answer.
 */

test.describe('Arrangement tools in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('the section and clip tools put each track where it is heard', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    const run = (name: string, params: Record<string, unknown> = {}) => tool(page, name, params);
    const hears = async (what: string, bars: string) =>
      expect(await playedBars(page, song, { bars: bars.split(' ').length }), what).toBe(bars);
    await hears('arrangement_start', '1A 2A 3B 4B');

    await run('arrangement_insert_instance', { scene: 'A' });
    await hears('insert', '1A 2A 3B 4B 5A 6A');
    await run('arrangement_resize_instance', { index: 2, lengthBars: 1 });
    await hears('resize', '1A 2A 3B 4B 5A');
    await run('arrangement_move_instance', { index: 2, toIndex: 0 });
    await hears('move', '1A 2A 3A 4B 5B');
    await run('arrangement_duplicate_instance', { index: 2, toIndex: 0 });
    await hears('duplicate a section', '1B 2B 3A 4A 5A 6B 7B');
    await run('arrangement_delete_instance', { index: 0 });
    await hears('delete a section', '1A 2A 3A 4B 5B');

    await run('arrangement_delete_region', { track: 'A', fromBar: 3, toBar: 3 });
    await hears('delete a region', '1A 2A 3- 4B 5B');
    await run('arrangement_undo');
    await hears('undo', '1A 2A 3A 4B 5B');
    await run('arrangement_redo');
    await hears('redo', '1A 2A 3- 4B 5B');
    await run('arrangement_copy', { region: { track: 'A', fromBar: 1, toBar: 1 } });
    await run('arrangement_paste', { at: { bar: 3 } });
    await hears('copy and paste', '1A 2A 3A 4B 5B');
    await run('arrangement_delete_region', { track: 'B', fromBar: 5, toBar: 5 });
    await run('arrangement_duplicate', { clip: { track: 'B', bar: 4 } });
    await hears('duplicate a clip', '1A 2A 3A 4B 5B');
    await run('arrangement_delete_region', { track: 'A', fromBar: 3, toBar: 3 });
    await run('arrangement_restore_track', { track: 'A' });
    await hears('restore a track', '1A 2A 3A 4B 5B');
    await run('arrangement_trim_clip', { track: 'A', bar: 2, edge: 'start', toBar: 3 });
    await hears('trim a clip', '1A 2- 3A 4B 5B');
  });

  test('the layer, level, loop and transport tools are heard', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    const run = (name: string, params: Record<string, unknown> = {}) => tool(page, name, params);
    const levels = async () => (await listenToBars(page, song, { bars: 4 })).map(({ level }) => level);
    const hears = async (what: string, bars: string) => expect(await playedBars(page, song, { bars: 4 }), what).toBe(bars);
    const plain = await levels();

    await run('arrangement_set_layer', { index: 1, track: 'B', toBar: 1 });
    await hears('a layer that leaves', '1A 2A 3B 4-');
    await run('arrangement_set_layer', { index: 1, track: 'B', play: 'default' });
    await run('arrangement_set_track_mute', { track: 'B', muted: true });
    await hears('mute', '1A 2A 3- 4-');
    await run('arrangement_set_track_mute', { track: 'B', muted: false });
    await run('arrangement_set_track_solo', { track: 'B', soloed: true });
    await hears('solo', '1- 2- 3B 4B');
    await run('arrangement_set_track_solo', { track: 'B', soloed: false });
    await hears('mute and solo off', '1A 2A 3B 4B');

    // One clip of a split layer, quieter; joined, the layer is one clip again.
    const whole = await arrangement(page);
    await run('arrangement_split', { track: 'A', bar: 2 });
    expect(await arrangement(page), 'the split is in the project').not.toEqual(whole);
    await run('arrangement_join', { track: 'A', fromBar: 1, toBar: 2 });
    expect(await arrangement(page), 'and join takes it out').toEqual(whole);
    await run('arrangement_split', { track: 'A', bar: 2 });
    await run('arrangement_set_clip', { track: 'A', bar: 2, gainDb: -12 });
    const clip = await levels();
    expect(Math.abs(clip[0]! - plain[0]!), 'the first clip as it was').toBeLessThan(1);
    expect(plain[1]! - clip[1]!, 'the second 12 dB down').toBeGreaterThan(10);

    await run('arrangement_set_scene_gain', { scene: 'B', gainDb: -12 });
    expect(plain[2]! - (await levels())[2]!, 'the scene 12 dB down').toBeGreaterThan(10);
    await run('arrangement_set_hear_without', { on: true });
    expect(Math.abs((await levels())[2]! - plain[2]!), 'heard without the scene levels').toBeLessThan(1);
    await run('arrangement_set_hear_without', { on: false });
    await run('arrangement_set_scene_gain', { scene: 'B', gainDb: null });
    await run('arrangement_fade_section', { index: 1, edge: 'out', bars: 2 });
    const fade = await levels();
    expect(fade[2]! - fade[3]!, 'the fade out').toBeGreaterThan(2);

    await run('arrangement_loop_instance', { index: 0 });
    expect(await playedBars(page, song, { bars: 4, seconds: 5 }), 'the looped section').toBe('1A 2A 1A 2A 1A');
    await run('arrangement_loop_instance', { clear: true });
    await run('arrangement_set_loop', { startBeat: 8, endBeat: 12 });
    expect(await playedBars(page, song, { bars: 4, seconds: 4 }), 'the looped bar').toMatch(/3B$/);
    await run('arrangement_set_loop', { whole: true });

    // The transport: Play from where Seek put it, and Stop.
    await run('arrangement_seek', { seconds: 2 });
    await run('arrangement_play');
    await expect.poll(() => master(page), 'Play is heard').toBeGreaterThan(-60);
    await run('arrangement_stop');
    await expect.poll(() => master(page), 'Stop is silence').toBeLessThan(-90);

    // Arrange mode is one thing, whoever asks for it: the page follows the tools, and the composition stops for it.
    const mode = page.getByTestId('arrangement-mode');
    await run('arrangement_stop', { leaveArrangeMode: true });
    await expect(mode).toHaveText('Arrange');
    await page.getByTestId('deck-play-button').first().click();
    await expect.poll(() => master(page), 'the composition is heard').toBeGreaterThan(-60);
    await run('arrangement_start');
    await expect(mode).toHaveText('Arranging');
    await expect.poll(() => master(page), 'and stops').toBeLessThan(-90);
  });
});
