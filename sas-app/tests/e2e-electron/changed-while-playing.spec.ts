import { writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { apiReady, project, SYNTH } from '../flows/studio-page';
import { arrangeSong, listenToBars } from './arranged';
import { isolated } from './isolated-profile';
import { panel, tone, tool } from './tones';

/*
 * What a musician hears when a sound changes under an arranged song, read from the engine's own meter at the output.
 */

const ASSETS = '@signalsandsorcery/mix-assets';
const LOOPS = '@signalsandsorcery/loops';
type Api = { electronAPI: {
  masterMonitor: { getLevels(): Promise<{ leftDb: number; rightDb: number}> };
  pluginManager: { setEnabled(id: string, on: boolean): Promise<unknown> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene: string): Promise<unknown> };
  deck: { getPhase(deck: string): Promise<{ data?: { phase: number } }> };
  arrangement: { seek(seconds: number): Promise<unknown>; stop(returnToStart: boolean): Promise<unknown> };
  binding: { newProject(): Promise<{ success: boolean }> };
} };

test.describe('A sound changed under a playing song', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('a layer goes on until its new sound is there', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await tool(page, 'arrangement_stop', { leaveArrangeMode: true });
    const scene = song.scenes.A!, track = song.tracks.A!;
    await tool(page, 'scene_set_bars', { sceneId: scene, barLength: 16 });
    const chord = (count: number) => ({ notes: [60, 67, 64, 72, 55].slice(0, count).map(pitch => ({ pitch, startBeat: 0, durationBeats: 64, velocity: 60 })) });
    await panel(page, SYNTH, scene, 'writeMidiClip', track, chord(1));
    await tool(page, 'arrangement_start', {});
    await tool(page, 'arrangement_insert_instance', { scene: 'A', index: 0 }); // the others keep their two bars
    const play = page.getByTestId('arrangement-play');
    await expect(play).toHaveText('Play');
    await expect(play).toBeEnabled();
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.seek(0));
    await play.click();
    // The meter gives the loudest since it was last read, so while a tone plays the time between two reads that heard it
    // is a block of the engine or two. A longer time is silence. Each change is louder, so that it is seen to arrive.
    const { changes, usual } = await page.evaluate(async ({ plugin, scene, track, all }) => {
      const { arrangement, masterMonitor, pluginHost } = (window as unknown as Api).electronAPI;
      /** Reads until `done`, or for that many ms: the loudest, and the longest time without a sound. */
      const listen = async (ms: number, done: (level: number) => boolean = () => false) => {
        const begun = performance.now();
        let loudest = -120, silent = 0, late = 0, heard = begun, now = begun;
        while (now - begun < ms) {
          const asked = performance.now();
          const { leftDb } = await masterMonitor.getLevels();
          now = performance.now();
          if (leftDb > -100) {
            // A read that heard the tone and came late (a busy computer) is no silence: only the time before it was asked is.
            silent = Math.max(silent, asked - heard);
            late = Math.max(late, now - asked);
            heard = now;
            loudest = Math.max(loudest, leftDb);
            if (done(leftDb)) break;
          }
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        return { loudest, silent: Math.max(silent, now - heard), late, took: now - begun };
      };
      await listen(30_000, level => level > -100); // Play waits until the layers are ready
      await listen(1500);
      let before = await listen(1000);
      const usual = before.silent;
      const changes: { before: number; after: number; ms: number; silent: number; late: number }[] = [];
      for (const clip of all) {
        // From the top each time: the tone's file is over after twenty seconds, for a high note sooner.
        await arrangement.seek(0);
        await listen(300);
        before = await listen(1500);
        void pluginHost.invoke(plugin, 'writeMidiClip', [track, clip], scene);
        const change = await listen(12_000, level => level > before.loudest + 0.5);
        const after = await listen(1500); // longer than the tones take to beat against each other
        changes.push({ before: before.loudest, after: after.loudest, ms: Math.round(change.took), silent: Math.max(change.silent, after.silent), late: Math.max(change.late, after.late) });
      }
      return { changes, usual };
    }, { plugin: SYNTH, scene, track, all: [2, 3, 4, 5].map(chord) });
    await page.evaluate(() => (window as unknown as Api).electronAPI.arrangement.stop(false));
    console.log(`without a change at most ${usual.toFixed(1)} ms between two sounds\n${changes.map((c, i) => `change ${i + 1}: heard after ${c.ms} ms, ${c.before.toFixed(2)} to ${c.after.toFixed(2)} dB, at most ${c.silent.toFixed(1)} ms between two sounds, the slowest read ${c.late.toFixed(1)} ms`).join('\n')}`);
    for (const c of changes) {
      expect(c.after, 'the new sound is heard').toBeGreaterThan(c.before + 0.5);
      expect(c.silent, 'and the old one until then').toBeLessThan(usual + 25);
    }
  });

  test('a hit that sounds only where it is placed is heard with its new sound', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await tool(page, 'arrangement_stop', { leaveArrangeMode: true });
    const scene = song.scenes.A!;
    expect(await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), ASSETS)).toMatchObject({ success: true });
    const { id, dbId } = await panel(page, ASSETS, scene, 'createTrack', { name: 'Hit', role: 'fx' }) as { id: string; dbId: string };
    const sound = async (name: string, amplitude: number) => {
      const file = info.outputPath(`${name}.wav`);
      writeFileSync(file, tone(300, amplitude));
      await panel(page, ASSETS, scene, 'setTrackInstrumentSampler', id, { name, zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
    };
    await sound('soft', 0.02);
    await panel(page, ASSETS, scene, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] });
    await panel(page, ASSETS, scene, 'setSceneData', scene, `track:${dbId}:mixAsset`, { version: 1, kind: 'hit', medium: 'midi', slotIndex: 0, samplePath: null, sampleName: null, locked: false, source: 'library', rootPitch: 60, appliedInSceneId: scene });
    await tool(page, 'arrangement_start', {});
    await tool(page, 'arrangement_set_track_mute', { track: 'A', muted: true }); // the song plays what is muted in its scene
    await tool(page, 'arrangement_set_layer', { index: 0, track: 'Hit', play: 'off' });
    await tool(page, 'arrangement_place_treatment', { index: 0, asset: 'Hit', type: 'asset_hit', bar: 2, params: { hit_beats: 4 } });
    const soft = (await listenToBars(page, song, { bars: 2 })).find(b => b.bar === 2)!;
    await sound('loud', 0.16);
    let loud = soft;
    await expect(async () => {
      loud = (await listenToBars(page, song, { bars: 2 })).find(b => b.bar === 2)!;
      expect(loud.level - soft.level, `the new sound is eight times as loud: ${JSON.stringify({ soft, loud })}`).toBeGreaterThan(12);
    }).toPass({ timeout: 45_000 });
    console.log(`the hit in bar 2: ${soft.level.toFixed(1)} dB, then ${loud.level.toFixed(1)} dB`);
  });

  test('a crossfade still ends with its scene when the scene is made longer or shorter', async ({ page }, info) => {
    expect((await page.evaluate(() => (window as unknown as Api).electronAPI.binding.newProject())).success).toBe(true);
    const activate = async (sceneId: string) => {
      await tool(page, 'scene_activate', { sceneId });
      await expect.poll(async () => (await project(page)).active_scene_id).toBe(sceneId);
    };
    for (const [name, left, right] of [['From', 0.1, 0], ['To', 0, 0.1]] as const) {
      const sceneId = String((await tool(page, 'scene_create', { name })).sceneId);
      await activate(sceneId);
      await tool(page, 'set_musical_context', { bpm: 120, key: 'C major', chords: 'C - F - G - C', genre: 'house' });
      const file = info.outputPath(`${name} loop 120bpm.wav`);
      writeFileSync(file, sideWav(8, left, right));
      const { samples } = await panel(page, LOOPS, sceneId, 'importSamples', [file]) as { samples: { id: string }[] };
      await panel(page, LOOPS, sceneId, 'createSampleTrack', samples[0]!.id, { name: `${name} loop` });
    }
    const scene = String((await tool(page, 'create_transition_scene', { fromScene: 'From', toScene: 'To', barLength: 4 })).sceneId);
    await activate(scene);
    await page.reload();
    await apiReady(page);
    const { jobId } = await tool(page, 'transition_add_crossfade', { originTrack: 'From loop', targetTrack: 'To loop', transitionScene: scene });
    await tool(page, 'wait_for_job', { jobId, timeoutMs: 40_000 });
    const play = page.getByTestId('deck-play-button').first();
    const heard: Record<string, number> = {};
    for (const bars of [4, 8, 2]) {
      if (bars !== 4) await tool(page, 'scene_set_bars', { sceneId: scene, barLength: bars });
      await play.click();
      heard[bars] = await crossing(page, bars * 2);
      await play.click();
    }
    console.log(`both sides equally loud at this part of the scene, by its bars: ${JSON.stringify(heard)}`);
    for (const bars of [8, 2]) expect(Math.abs(heard[bars]! - heard[4]!), `${bars} bars`).toBeLessThan(0.08);
  });
});

/** Where in the scene's loop (0 to 1) the right side becomes as loud as the left, over two passes after the first second. */
const crossing = (page: Page, seconds: number) => page.evaluate(async time => {
  const { masterMonitor, deck } = (window as unknown as Api).electronAPI;
  await new Promise(resolve => setTimeout(resolve, 1000));
  const found: number[] = [];
  let before = 1;
  for (const end = performance.now() + time; performance.now() < end; await new Promise(resolve => setTimeout(resolve, 15))) {
    const phase = (await deck.getPhase('loop-a')).data?.phase ?? 0;
    const { leftDb, rightDb } = await masterMonitor.getLevels();
    const now = leftDb - rightDb;
    if (before > 0 && now <= 0 && phase > 0.05) found.push(phase);
    before = now;
  }
  return found.length ? found.reduce((a, b) => a + b, 0) / found.length : -1;
}, seconds * 2000);

/** A steady tone, each side as loud as given: a stereo 16-bit WAV. */
function sideWav(seconds: number, left: number, right: number): Buffer {
  const rate = 48_000, frames = rate * seconds;
  const b = Buffer.alloc(44 + frames * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 4, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const s = 32767 * Math.sin((2 * Math.PI * 480 * i) / rate);
    b.writeInt16LE(Math.round(s * left), 44 + i * 4);
    b.writeInt16LE(Math.round(s * right), 46 + i * 4);
  }
  return b;
}
