import { readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { SYNTH } from '../flows/studio-page';
import { accountService, pitchLevel } from './account-service';
import { arrangement, arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, panel, settled, tone, tool } from './tones';

/**
 * What a listener's player and the transition service get of an arranged song: every scene once and whole, whatever the line of the
 * arrangement does with it, and all scenes equally loud unless the musician has set their levels. Judged by the sound itself.
 */

type Op = { op: string } & Record<string, unknown>;
type Api = { electronAPI: { arrangement: { applyOps(id: string, ops: Op[], label: string): Promise<{ ok: boolean; data?: { ok: boolean }; error?: string }> } } };
type Sent = ReturnType<typeof readSong>;
/** The two tones of each scene. A is twice as loud as B, and B twice as loud as C. */
const TONES = { A: [480, 1000], B: [600, 1300], C: [720, 1600] } as const;
type Name = keyof typeof TONES;
type Levels = Record<number, number>;

async function change(page: Page, label: string, ops: Op[]): Promise<void> {
  const { id } = await arrangement(page);
  const reply = await page.evaluate(([id, ops, label]) => (window as unknown as Api).electronAPI.arrangement.applyOps(id, ops, label), [id, ops, label] as const);
  expect(reply, label).toMatchObject({ ok: true, data: { ok: true } });
}

async function exported(page: Page, folder: string, name: string): Promise<Sent & { path: string }> {
  const { sasplay } = await settled(page, 'arrangement_export', { path: folder, name, outputs: ['sasplay'] }) as { sasplay: { path: string } };
  const song = readSong(readFileSync(sasplay.path));
  expect(spoiled(song)).toEqual([]);
  return { ...song, path: sasplay.path };
}

const scenes = ({ manifest }: Sent): [string, number, string][] => Object.values(manifest.song.scenes)
  .map(({ displayName, asset }): [string, number, string] => [displayName, manifest.assets[asset]!.frames, manifest.assets[asset]!.sha256]).sort();

/** How loud each tone of its scene is in the song file, in the quarter second where it is loudest, in dB. */
async function inSong(page: Page, { manifest, files }: Sent): Promise<Levels> {
  const sounds = Object.values(manifest.song.scenes).map(({ displayName, asset }) => [displayName as Name, files.get(manifest.assets[asset]!.path)!.toString('base64')] as const);
  const waves = await page.evaluate((all) => Promise.all(all.map(async ([name, sound]) => {
    const made = await new OfflineAudioContext(2, 1, 48_000).decodeAudioData(Uint8Array.from(atob(sound), (one) => one.charCodeAt(0)).buffer);
    const left = Int16Array.from(made.getChannelData(0), (value) => Math.max(-32_768, Math.min(32_767, Math.round(value * 32_768)))), bytes = new Uint8Array(left.buffer);
    let text = '';
    for (let at = 0; at < bytes.length; at += 32_768) text += String.fromCharCode(...bytes.subarray(at, at + 32_768));
    return [name, btoa(text)] as const;
  })), sounds);
  const levels: Levels = {};
  for (const [name, wave] of waves) {
    const left = Buffer.from(wave, 'base64'), stereo = Buffer.alloc(left.length * 2);
    for (let at = 0; at < left.length; at += 2) left.copy(stereo, at * 2, at, at + 2);
    for (const hertz of TONES[name]) levels[hertz] = loudest(stereo, hertz);
  }
  return levels;
}

/** How loud a tone is in the quarter second of a stereo sound where it is loudest, in dB. */
function loudest(sound: Buffer, hertz: number): number {
  const step = 12_000, levels: number[] = [];
  for (let at = 0; at + step <= sound.length / 4; at += step) levels.push(pitchLevel(sound, hertz, at, at + step));
  return Math.max(...levels);
}

/** The most that any tone of the first differs from the second, in dB. */
const apart = (one: Levels, other: Levels): number => Math.max(...Object.entries(one).map(([hertz, level]) => Math.abs(level - other[Number(hertz)]!)));

test.describe('Whole scenes of an arranged song, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('resting tracks, fades, repeats and a pickup change no scene of the song and no transition; scenes are equally loud until a level is set', async ({ page, electronApp }, info) => {
    test.setTimeout(300_000);
    await allow(electronApp);
    const high: Record<string, string> = {};
    const song = await arrangeSong(page, (name) => info.outputPath(name), ['A', 'B', 'C'], 'tool', async (name, sceneId) => {
      const file = info.outputPath(`${name} high.wav`);
      writeFileSync(file, tone(TONES[name as Name][1], { A: 0.04, B: 0.02, C: 0.01 }[name as Name]));
      const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: `${name} high`, role: 'lead' }) as { id: string };
      await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name: `${name} high`, zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 8 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.5, velocity: 100 })) });
      high[name] = id;
    });
    await tool(page, 'set_musical_context', { bpm: 120 });
    const service = await accountService(electronApp);
    await page.getByTestId('arrangement-tab-transitions').click();
    const way = page.locator('[data-testid="transition-pair"][data-way="A to B"]');
    /** Makes another transition from A to B, and answers what the service was sent for it. */
    const sent = async (): Promise<Levels> => {
      const before = service.transitions.length;
      await way.getByTestId('transition-make').click();
      await expect(way.getByTestId('transition-made'), service.refused.join('; ')).toHaveCount(before + 1, { timeout: 60_000 });
      const { context } = service.transitions[before]!;
      return Object.fromEntries([...TONES.A, ...TONES.B].map((hertz) => [hertz, loudest(context, hertz)]));
    };
    const first = await sent(), plain = await exported(page, info.outputDir, 'Plain'), even = await inSong(page, plain);
    expect(Math.abs(even[480]! - even[600]!), 'A was made twice as loud as B').toBeLessThan(1);
    expect(Math.abs(even[600]! - even[720]!), 'and B twice as loud as C').toBeLessThan(1);
    expect(apart(first, even), 'the service hears the scenes as loud as they are in the song').toBeLessThan(0.5);

    // The line of the song: the low track rests, the high one fades, both scenes are longer and come again, with a bar before the first.
    const { variants } = await arrangement(page);
    await change(page, 'Shape it', [
      ...Object.values(variants).flatMap(({ id: variantId, sceneId }): Op[] => {
        const name = Object.keys(song.scenes).find((one) => song.scenes[one] === String(sceneId))!;
        return [
          { op: 'set_variant_length', variantId, lengthBars: 4 },
          { op: 'set_layer_play', variantId, trackId: song.tracks[name], play: 'off' },
          { op: 'set_layer_fade', variantId, trackId: high[name], fadeInBeats: 8, fadeOutBeats: 4 },
        ];
      }),
      { op: 'set_pickup_bars', pickupBars: 1 },
    ]);
    const shaped = await sent(), again = await exported(page, info.outputDir, 'Shaped');
    expect(apart(await inSong(page, again), even), 'in the song').toBeLessThan(0.3);
    expect(apart(shaped, first), 'for the service').toBeLessThan(0.3);
    // Three scenes of the same length: the last one does not wait for the end of the song to ring out.
    for (const one of [plain, again]) expect(new Set(scenes(one).map(([, frames]) => frames)).size).toBe(1);
    expect(scenes(again)[0]![1]).toBe(scenes(plain)[0]![1]);

    // An old level that only matched the kick drums is left out. One that the musician has set counts, in the song and for the service.
    const level = (name: Name, gain: object | null): Op => ({ op: 'set_scene_gain', sceneId: song.scenes[name], gain });
    await change(page, 'An old match', [level('A', { gainDb: -12, source: 'kick-match', match: { basis: 'kick' } })]);
    expect(scenes(await exported(page, info.outputDir, 'Old match'))).toEqual(scenes(again));
    await change(page, 'By hand', [level('A', null), level('B', { gainDb: -6, source: 'manual' })]);
    const byHand = await inSong(page, await exported(page, info.outputDir, 'By hand')), hand = await sent();
    expect(byHand[480]! - byHand[600]!, 'twice as loud, and 6 dB').toBeGreaterThan(11);
    expect(byHand[480]! - byHand[600]!).toBeLessThan(13);
    expect(apart(hand, byHand), 'for the service as well').toBeLessThan(0.5);
    expect(service.refused).toEqual([]);
    await service.close();
  });
});
