/** A change made in Compose while the song plays is heard in it, as on Desktop: at its place, and with no gap in the sound. */
import type { Page } from '@playwright/test';
import { encodePresetState } from '../../src/renderer/services/browserTrackSound';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, type Speakers } from './helpers/speakers';
import { startArrangement } from './helpers/studio-harness';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const SYNTH = '@signalsandsorcery/synth-generator';
/** The page's own, told by the first recording. */
let RATE = 48_000;
type Lab = Speakers & { electronAPI: {
  deck: { setGlobalBPM(bpm: number): Promise<unknown> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> };
  arrangement: {
    play(from: number): Promise<{ ok: boolean; error?: string }>;
    stop(rewind: boolean): Promise<unknown>;
    getPosition(): Promise<{ data: { playing: boolean; positionSeconds: number } }>;
  };
} };
type Call = [method: string, ...args: unknown[]];

const chord = (pitches: number[], beats = 16): Call[1] => ({
  notes: pitches.flatMap((pitch) => Array.from({ length: beats }, (_, beat) => ({ pitch, velocity: 100, startBeat: beat, durationBeats: 1 }))),
});

/** One scene of eight seconds: a low part and a high one. */
async function song(page: Page): Promise<{ low: string; high: string }> {
  await listenAtSpeakers(page);
  await page.reload();
  await apiReady(page);
  await openNewProject(page, 'Changed');
  const ids = await page.evaluate(async ([synth, low, high, keys]) => {
    const { deck, pluginHost } = (window as unknown as Lab).electronAPI;
    await deck.setGlobalBPM(120);
    const made: string[] = [];
    for (const [name, clip] of [['Low', low], ['High', high]] as const) {
      const { id } = await pluginHost.invoke(synth, 'createTrack', [{ name }]) as { id: string };
      await pluginHost.invoke(synth, 'setPluginState', [id, 0, keys]);
      await pluginHost.invoke(synth, 'writeMidiClip', [id, clip]);
      made.push(id);
    }
    return made;
  }, [SYNTH, chord([45, 52]), chord([70]), encodePresetState('keys-warm-ep')] as const);
  await startArrangement(page);
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
  return { low: ids[0]!, high: ids[1]! };
}

/** Plays the song, makes the calls 1.5 seconds in, and gives back what was heard, with the places the playhead showed. */
const heard = async (page: Page, calls: Call[], ms = 3600): Promise<{ samples: number[]; changed: number; places: [number, number][] }> => {
  const { rate, ...rest } = await page.evaluate(async ([synth, todo, time]) => {
    const { electronAPI: { arrangement, pluginHost }, record } = window as unknown as Lab;
    const wait = (n: number) => new Promise((resolve) => setTimeout(resolve, n));
    const answer = await arrangement.play(0);
    if (!answer.ok) throw Error(answer.error);
    await wait(500);
    const recorder = record();
    await wait(1000);
    const changed = recorder.read().length;
    for (const [method, ...args] of todo) await pluginHost.invoke(synth, method, args);
    const places: [number, number][] = [];
    for (const begun = performance.now(); performance.now() - begun < time; await wait(20)) {
      const { data } = await arrangement.getPosition();
      if (data.playing) places.push([performance.now() / 1000, data.positionSeconds]);
    }
    recorder.close();
    await arrangement.stop(true);
    await wait(600);
    return { samples: recorder.read(), changed, rate: new AudioContext().sampleRate, places };
  }, [SYNTH, calls, ms] as const);
  RATE = rate;
  return rest;
};

/** How loud one pitch is in a stretch of the sound, in dB. */
function pitchDb(samples: number[], pitch: number, from: number, length: number): number {
  const step = (2 * Math.PI * 440 * 2 ** ((pitch - 69) / 12)) / RATE;
  let [re, im] = [0, 0];
  for (let i = 0; i < length; i += 1) {
    const x = (samples[from + i] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length));
    re += x * Math.cos(step * i);
    im += x * Math.sin(step * i);
  }
  return 20 * Math.log10(Math.max(1e-7, (4 * Math.hypot(re, im)) / length));
}
const peak = (samples: number[], from: number, to: number): number => {
  let most = 0;
  for (let i = from; i < to; i += 1) most = Math.max(most, Math.abs(samples[i] ?? 0));
  return most;
};
/** The quietest 20 ms of a stretch, beside its loudest. */
function quietest(samples: number[], from: number, to: number): number {
  let least = Infinity;
  for (let i = from; i + 960 <= to; i += 240) least = Math.min(least, peak(samples, i, i + 960));
  return 20 * Math.log10(Math.max(1e-7, least) / peak(samples, from, to));
}

test('arranger-change: another note, sound and level are heard while the song plays on @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { low, high } = await song(page);
  const part = 40_000;
  const about = (pitch: number, { samples, changed }: { samples: number[]; changed: number }): [number, number] =>
    [pitchDb(samples, pitch, changed - part, part), pitchDb(samples, pitch, samples.length - part - 4800, part)];

  const clip = await heard(page, [['writeMidiClip', high, chord([78])]]);
  const [was, gone] = about(70, clip);
  const [notYet, now] = about(78, clip);
  expect(was, 'the old note before').toBeGreaterThan(-45);
  expect(gone, `the old note after: ${JSON.stringify([was, gone, notYet, now])}`).toBeLessThan(was - 20);
  expect(now, 'the new note').toBeGreaterThan(notYet + 20);
  expect(quietest(clip.samples, clip.changed - RATE / 2, clip.samples.length - 9600), 'no gap').toBeGreaterThan(-30);
  // The song goes on where it was: the playhead keeps the time of the clock.
  const [[clock, place]] = clip.places;
  for (const [at, seconds] of clip.places) expect(Math.abs(seconds - place - (at - clock))).toBeLessThan(0.15);

  const level = await heard(page, [['setTrackVolume', high, 0.02]]);
  const [loud, soft] = about(78, level);
  expect(soft, 'the high part turned down').toBeLessThan(loud - 12);
  const [lowBefore, lowAfter] = about(45, level);
  expect(Math.abs(lowAfter - lowBefore), 'the low part as before').toBeLessThan(1.5);

  const sound = await heard(page, [['setPluginState', low, 0, encodePresetState('bass-acid-saw')]]);
  const again = await heard(page, []);
  // The next Play is what was heard after the change.
  const end = (one: { samples: number[]; changed: number }): number => pitchDb(one.samples, 45, one.samples.length - part - 4800, part);
  const [before, after] = about(45, sound);
  expect(Math.abs(after - before), 'another sound').toBeGreaterThan(1);
  expect(Math.abs(end(again) - after), 'the one the next Play has').toBeLessThan(1);
});

test('arranger-change: what was not changed goes on to the sample @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { high } = await song(page);
  await page.evaluate(([synth, id]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(synth, 'setTrackVolume', [id, 0]), [SYNTH, high] as const);
  const { samples, changed } = await heard(page, [['writeMidiClip', high, chord([78])]]);
  const plain = await heard(page, []);
  // The part that sounds is laid over a Play without a change.
  const begins = (all: number[]): number => all.findIndex((x) => Math.abs(x) > 1e-4);
  expect(begins(samples)).toBeGreaterThanOrEqual(0);
  const stretch = Math.round(RATE / 4);
  const from = changed - stretch;
  let best = { apart: Infinity, shift: 0 };
  const difference = (shift: number, start: number, length: number, step: number): number => {
    let sum = 0;
    for (let i = start; i < start + length; i += step) sum += (samples[i]! - (plain.samples[i + shift] ?? 0)) ** 2;
    return Math.sqrt((sum * step) / length);
  };
  for (let shift = -stretch; shift < stretch; shift += 1) {
    const apart = difference(shift, from, stretch, 48);
    if (apart < best.apart) best = { apart, shift };
  }
  const worst = Math.max(...Array.from({ length: 40 }, (_, i) => difference(best.shift, changed + i * 2400, 2400, 1)));
  expect(20 * Math.log10(worst / peak(samples, from, changed)), 'the difference from a Play without a change, in dB').toBeLessThan(-40);
});

test('arranger-change: in a loop too, for changes close together, and Stop right after one is a stop @web', async ({ page }) => {
  test.setTimeout(120_000);
  const { high } = await song(page);
  const clips = [71, 73, 78].map((pitch) => chord([pitch]));
  const run = await page.evaluate(async ([synth, id, notes]) => {
    const lab = window as unknown as Lab & { electronAPI: { arrangement: { setLoopRange(loop: object): Promise<{ ok: boolean }> } } };
    const { arrangement, pluginHost } = lab.electronAPI;
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // One second, from the third beat on.
    await arrangement.setLoopRange({ startBeat: 2, endBeat: 4, enabled: true });
    await arrangement.play(1);
    await wait(500);
    const recorder = lab.record();
    await wait(1700);
    for (const clip of notes) { await pluginHost.invoke(synth, 'writeMidiClip', [id, clip]); await wait(260); }
    const places: number[] = [];
    for (let i = 0; i < 100; i += 1) { places.push((await arrangement.getPosition()).data.positionSeconds); await wait(20); }
    recorder.close();
    await pluginHost.invoke(synth, 'writeMidiClip', [id, notes[0]]);
    await wait(170); // the changed song is being made now
    await arrangement.stop(true);
    await wait(1500);
    return { samples: recorder.read(), rate: new AudioContext().sampleRate, places, after: lab.heard(), playing: (await arrangement.getPosition()).data.playing };
  }, [SYNTH, high, clips] as const);
  RATE = run.rate;
  const end = run.samples.length - RATE;
  expect(pitchDb(run.samples, 78, end, 40_000), 'the last one is heard').toBeGreaterThan(-45);
  expect(pitchDb(run.samples, 71, end, 40_000), 'the first one is gone').toBeLessThan(pitchDb(run.samples, 78, end, 40_000) - 20);
  expect(quietest(run.samples, RATE, run.samples.length - 9600), 'no gap').toBeGreaterThan(-30);
  expect(Math.min(...run.places)).toBeGreaterThanOrEqual(0.99);
  expect(Math.max(...run.places)).toBeLessThan(2.01);
  expect(run.playing).toBe(false);
  expect(Math.max(...run.after), 'silent after Stop').toBeLessThan(-80);
});
