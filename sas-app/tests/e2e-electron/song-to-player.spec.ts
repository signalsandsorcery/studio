import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';
import type { CompiledLabGlyph } from '../../src/shared/glyphs/glyph-compiler';
import { project, SYNTH } from '../flows/studio-page';
import { accountService } from './account-service';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, type Studio, panel, readWav, settled, tool } from './tones';

/**
 * The way of a song from Studio to a listener: two scenes with chords, played by the built-in synth, a transition between
 * them, and the file, which is opened by the player that listeners have. What that player plays is the judge.
 *
 * E2E_MINSTREL is the path of Minstrel's command (`cargo build --release -p minstrel-native`, with `--offline-wav`). Without it
 * the file is only read.
 */

const PLAYER = process.env.E2E_MINSTREL;
const RATE = 48_000;
const BAR = 2 * RATE; // frames at 120 BPM
/** Neither scene has a note of the other, in any octave. */
const SCENES = [
  { name: 'Dawn', key: 'C major', chords: 'C - F', notes: [[60, 64, 67], [60, 65, 69]] },
  { name: 'Dusk', key: 'B major', chords: 'B - F#', notes: [[59, 63, 66], [58, 61, 66]] },
] as const;
/** The tone that the test's own service makes transitions of. */
const WAY = RATE / (20 * Math.PI);

/** How much of one tone a stretch holds: its amplitude. */
function amount(sound: Float64Array, hertz: number, from: number, to: number): number {
  let sin = 0, cos = 0;
  for (let i = from; i < to; i++) { const w = 2 * Math.PI * hertz * i / RATE; sin += sound[i]! * Math.sin(w); cos += sound[i]! * Math.cos(w); }
  return 2 * Math.hypot(sin, cos) / (to - from);
}

/** How much of some notes a stretch holds, in every octave that the synth may put them. */
const chord = (sound: Float64Array, notes: readonly number[], from: number, to: number): number =>
  Math.hypot(...notes.flatMap((note) => [-24, -12, 0, 12, 24].map((octave) => amount(sound, 440 * 2 ** ((note + octave - 69) / 12), from, to))));

const glyphs = (page: Page): Promise<Record<string, CompiledLabGlyph>> =>
  page.evaluate(() => (window as unknown as { electronAPI: { scene: { getGlyphs(): Promise<Record<string, CompiledLabGlyph>> } } }).electronAPI.scene.getGlyphs());

test.describe('A song from Studio to its listener, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('two scenes with chords on the built-in synth, their glyphs and a transition are heard in the player, in order and without a hole', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await accountService(electronApp);
    const { presets } = await tool(page, 'dsl_list_presets', { category: 'Organs', limit: 1 }) as { presets: { id: string }[] };

    expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
    const blank = (await project(page)).scenes.map(({ id }) => id);
    const ids: string[] = [];
    for (const { name, key, chords, notes } of SCENES) {
      const sceneId = String((await tool(page, 'scene_create', { name })).sceneId);
      ids.push(sceneId);
      await tool(page, 'scene_activate', { sceneId });
      await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
      await tool(page, 'set_musical_context', { bpm: 120, key, chords, genre: 'house' });
      await tool(page, 'scene_set_bars', { sceneId, barLength: 2 });
      const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: `${name} chords`, role: 'chords', loadSynth: true }) as { id: string };
      expect((await panel(page, SYNTH, sceneId, 'getTrackPlugins', id) as { name: string }[])[0], 'no sound of our own, and no plug-in').toMatchObject({ name: 'Simulacrum', enabled: true });
      await settled(page, 'dsl_set_preset', { track: id, preset: presets[0]!.id });
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: notes.flatMap((pitches, bar) => pitches.map((pitch) => ({ pitch, startBeat: bar * 4, durationBeats: 4, velocity: 100 }))) });
    }
    for (const sceneId of blank) await tool(page, 'scene_delete', { sceneId });

    const shown = await glyphs(page);
    const [dawn, dusk] = ids.map((id) => shown[id]!);
    for (const glyph of [dawn!, dusk!]) expect(JSON.stringify(glyph)).toContain('chords');
    expect(dawn, 'each scene has a glyph of its own').not.toEqual(dusk);

    await tool(page, 'arrangement_start', {});
    await settled(page, 'generate_transition_options', { from: 'Dawn', to: 'Dusk' });
    const { sasplay } = await settled(page, 'arrangement_export', { path: info.outputDir, name: 'Dawn to Dusk', outputs: ['sasplay'] }) as { sasplay: { path: string; transitions: number } };
    expect(sasplay.transitions).toBe(1);
    const song = readSong(readFileSync(sasplay.path));
    expect(spoiled(song)).toEqual([]);

    if (!PLAYER) {
      info.annotations.push({ type: 'not heard', description: 'E2E_MINSTREL names no player' });
      return;
    }
    const wav = info.outputPath('heard.wav');
    const { stdout } = await promisify(execFile)(PLAYER, ['--offline-wav', sasplay.path, wav]);
    expect(JSON.parse(stdout)).toMatchObject({ status: 'offline_rendered', rate_hz: RATE, channels: 2 });
    const { left } = readWav(wav);
    await info.attach('heard', { path: wav, contentType: 'audio/wav' });

    // What each quarter of a beat holds: the chord of its scene, or the transition.
    const step = BAR / 8;
    const all = [...SCENES.map(({ name, notes }) => [name, (at: number) => Math.max(...notes.map((one) => chord(left, one, at, at + step)))] as const),
      ['the transition', (at: number) => amount(left, WAY, at, at + step)] as const];
    const end = left.findLastIndex((value) => Math.abs(value) > 1e-3);
    const heard: string[] = [];
    for (let at = 0; at + step <= end; at += step) {
      const [most, next] = all.map(([name, of]) => [name, of(at)] as const).sort((a, b) => b[1] - a[1]);
      // Where one goes over into the next, both are in the same stretch.
      if (most![1] > 3 * next![1] && heard.at(-1) !== most![0]) heard.push(most![0]);
    }
    expect(heard).toEqual(['Dawn', 'the transition', 'Dusk']);
    expect(end, 'two bars, the transition, two bars').toBeGreaterThan(5 * BAR - step);

    const soft = 0.02 * left.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    const holes: number[] = [];
    for (let at = RATE / 20; at + RATE / 50 <= 5 * BAR - step; at += RATE / 50) {
      if (left.subarray(at, at + RATE / 50).every((value) => Math.abs(value) < soft)) holes.push(at / RATE);
    }
    expect(holes, 'seconds without a sound').toEqual([]);
  });
});
