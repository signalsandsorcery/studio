import { expect, test } from './fixtures/electron-fixture';
import { arrangement, arrangeSong, listenToBars, expectBars } from './arranged';
import { isolated } from './isolated-profile';
import { SYNTH } from '../flows/studio-page';
import { master, panel, tool } from './tones';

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
    const hears = (what: string, bars: string) =>
      expectBars(page, song, what, bars, { bars: bars.split(' ').length });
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
    const hears = (what: string, bars: string) => expectBars(page, song, what, bars, { bars: 4 });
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
    await expectBars(page, song, 'the looped section', /^1A 2A 1A 2A 1A( 2A)?$/, { bars: 4, seconds: 5 });
    await run('arrangement_loop_instance', { clear: true });
    await run('arrangement_set_loop', { startBeat: 8, endBeat: 12 });
    await expectBars(page, song, 'the looped bar', /3B$/, { bars: 4, seconds: 4 });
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

  test('pickup bars, linked and kept sections and their names, by tools: heard, or seen on the page', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    const run = (name: string, params: Record<string, unknown> = {}) => tool(page, name, params);
    const hears = (what: string, bars: string) => expectBars(page, song, what, bars, { bars: bars.split(' ').length });
    await run('arrangement_set_pickup', { bars: 1 });
    await hears('a bar before the first', '1A 2A 3A 4B 5B');
    await run('arrangement_set_pickup', { bars: 0 });
    await hears('and none', '1A 2A 3B 4B');

    // Two linked sections change together until one of them is on its own.
    await run('arrangement_duplicate_instance', { index: 1, linked: true });
    await run('arrangement_set_layer', { index: 1, track: 'B', toBar: 1 });
    await hears('linked', '1A 2A 3B 4- 5B 6-');
    await run('arrangement_set_instance', { index: 2, unlink: true });
    await run('arrangement_set_layer', { index: 2, track: 'B', reset: true });
    await hears('on its own, and as its scene has it', '1A 2A 3B 4- 5B 6B');

    // What is kept in the library comes back as it was, also when no section uses it any more.
    await run('arrangement_set_instance', { index: 1, saveAs: 'Short' });
    const kept = Object.values((await arrangement(page)).variants).find(({ name }) => name === 'Short');
    expect(kept, 'it is in the library under its name').toBeTruthy();
    await run('arrangement_delete_instance', { index: 1 });
    await hears('without it', '1A 2A 3B 4B');
    await run('arrangement_insert_instance', { variantId: kept!.id, index: 0 });
    await hears('put back first', '1B 2- 3A 4A 5B 6B');
    await run('arrangement_set_instance', { index: 0, label: 'Opening' });
    await expect(page.getByTestId('arrangement-pane').getByText('Opening').first()).toBeVisible();
  });

  test('where a layer\'s loop starts, and the order of the rows, by tools: heard, or seen on the page', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    const run = (name: string, params: Record<string, unknown> = {}) => tool(page, name, params);
    const hears = (what: string, bars: string) => expectBars(page, song, what, bars, { bars: bars.split(' ').length });
    // B plays in the first bar of its loop only; a layer that comes in later starts there with the loop, or not.
    await run('arrangement_stop', { leaveArrangeMode: true });
    await panel(page, SYNTH, song.scenes.B!, 'writeMidiClip', song.tracks.B!, { notes: Array.from({ length: 4 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.5, velocity: 100 })) });
    await run('arrangement_start');
    await run('arrangement_set_layer', { index: 1, track: 'B', fromBar: 2, phase: 'entry' });
    await hears('its loop starts where it comes in', '1A 2A 3- 4B');
    await run('arrangement_set_layer', { index: 1, track: 'B', phase: 'section' });
    await hears('its loop starts with the section', '1A 2A 3- 4-');
    await run('arrangement_set_layer', { index: 1, track: 'B', reset: true, phase: 'section' });
    await hears('put back', '1A 2A 3B 4-');

    const top = async (name: string) => (await page.getByTestId('arrangement-pane').getByText(name, { exact: true }).last().boundingBox())!.y;
    expect(await top('A'), 'A stands above B').toBeLessThan(await top('B'));
    await run('arrangement_move_row', { scene: 'B', toIndex: 0 });
    await expect.poll(async () => await top('B') < await top('A'), 'B stands above A').toBe(true);
  });

  test('a placed bar loop is heard, and taken away again', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    const run = (name: string, params: Record<string, unknown> = {}) => tool(page, name, params);
    /** How far the second bar is below the first, in dB. */
    const drop = async () => {
      let bars = await listenToBars(page, song, { bars: 4 });
      // Now and then the level reports pause for a bar that sounds at the output: then it is played once more.
      if (bars.some(({ level, output }) => level < -100 && output > -50)) bars = await listenToBars(page, song, { bars: 4 });
      const [first, second] = bars;
      return first!.level - second!.level;
    };
    await run('arrangement_stop', { leaveArrangeMode: true });
    await panel(page, SYNTH, song.scenes.A!, 'writeMidiClip', song.tracks.A!, {
      // Loud notes in the first bar, one soft note in the second.
      notes: Array.from({ length: 5 }, (_, i) => ({ pitch: 60, startBeat: i < 4 ? i : 7, durationBeats: 0.5, velocity: i < 4 ? 100 : 1 })),
    });
    await run('arrangement_start');
    expect(await drop(), 'the second bar is soft').toBeGreaterThan(10);
    const plain = await arrangement(page);
    const { treatmentId } = await run('arrangement_place_treatment', { index: 0, track: 'A', type: 'loop', bar: 1, bars: 2 });
    expect(Math.abs(await drop()), 'the first bar, looped over the second').toBeLessThan(1);
    expect(await arrangement(page), 'the bar loop is in the project').not.toEqual(plain);
    await run('arrangement_remove_treatment', { index: 0, track: 'A', treatmentId });
    expect(await drop(), 'without the bar loop').toBeGreaterThan(10);
  });
});
