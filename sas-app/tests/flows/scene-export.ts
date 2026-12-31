import { expect, type Page } from '@playwright/test';
import { buildWav, decodeSamples, encodeSamples, parseWavHeader } from '../../src/shared/audio/loop-wav';
import type { SampleHost } from './sample-track';
import { project } from './studio-page';

/**
 * The same scene, exported by each host, in numbers. Two tones that no instrument and no effect of a host makes: what differs in the
 * file is the mix, the level and the cut. A host's adapter answers the file picker and hands over the bytes of the exported file.
 */
export interface ExportHost extends Pick<SampleHost, 'answerDialog'> {
  exported(sceneId: string): Promise<Uint8Array>;
  /** The mixes that this host makes otherwise on purpose, and its numbers for them. */
  own?: Readonly<Record<string, Omit<Measured, 'bits' | 'seconds'>>>;
}

// Two panels that are open to every host's scene. No instrument of theirs plays: their tracks hold files.
const [LOOPS, BASS] = ['@signalsandsorcery/loops', '@signalsandsorcery/bass-generator'];
const [LOW, HIGH] = [440, 1000];
const RATE = 48000;
type Api = { electronAPI: {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string): Promise<unknown> };
  scene: { setLevel(sceneId: string, db: number): Promise<{ success: boolean }> };
  deck: { setGlobalBPM(bpm: number): Promise<{ success: boolean }> };
} };

/** Half bars of a tone, each with as much silence after it. It goes on for two seconds after the scene's end. */
function pulses(hz: number, level: number, bar: number, bars: number): Buffer {
  const frames = Math.round((bar * bars + 2) * RATE);
  const samples = new Float64Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const into = ((i / RATE) % bar) / bar;
    if (into < 0.5) samples[2 * i] = samples[2 * i + 1] = level * Math.min(1, into * 200, (0.5 - into) * 200) * Math.sin((2 * Math.PI * hz * i) / RATE);
  }
  const fmt = { audioFormat: 1, channels: 2, sampleRate: RATE, byteRate: RATE * 6, blockAlign: 6, bitsPerSample: 24, dataStart: 44, dataSize: samples.length * 3, fmtChunkSize: 16 };
  return Buffer.from(buildWav(fmt, encodeSamples(samples, fmt)));
}

const db = (x: number): number => Math.round(200 * Math.log10(Math.max(x, 1e-6))) / 10;

export interface Measured {
  bits: number; seconds: number;
  /** The whole file, and its loudest sample, in dB. */
  rmsDb: number; peakDb: number;
  /** Each tone on each side, in the first and in the last bar, in dB. */
  low: [left: number, right: number]; high: [left: number, right: number]; lastLow: [left: number, right: number];
  /** Where the sound begins, in milliseconds. */
  startMs: number;
  /** The loudest sample where every tone is silent, in dB. */
  quietDb: number;
}

export function measure(wav: Uint8Array, bar: number, bars: number): Measured {
  const fmt = parseWavHeader(wav);
  const samples = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  const frames = samples.length / fmt.channels;
  const at = (frame: number, side: number): number => samples[frame * fmt.channels + side] ?? 0;
  /** The level of one tone between two moments of a bar. */
  const tone = (hz: number, inBar: number, side: number): number => {
    const from = Math.round((inBar + 0.1) * bar * fmt.sampleRate);
    const length = Math.round(0.3 * bar * fmt.sampleRate);
    let [re, im] = [0, 0];
    for (let i = 0; i < length; i++) {
      const window = 1 - Math.cos((2 * Math.PI * i) / length);
      const angle = (2 * Math.PI * hz * i) / fmt.sampleRate;
      re += at(from + i, side) * window * Math.cos(angle);
      im += at(from + i, side) * window * Math.sin(angle);
    }
    return db((2 * Math.hypot(re, im)) / length);
  };
  const both = (hz: number, inBar: number): [number, number] => [tone(hz, inBar, 0), tone(hz, inBar, 1)];
  let [sum, peak, quiet, start] = [0, 0, 0, -1];
  for (let i = 0; i < frames; i++) {
    const loudest = Math.max(Math.abs(at(i, 0)), Math.abs(at(i, 1)));
    sum += at(i, 0) ** 2 + at(i, 1) ** 2;
    peak = Math.max(peak, loudest);
    if (start < 0 && loudest > 0.01) start = i;
    const into = (i / fmt.sampleRate / bar) % 1;
    if (into > 0.55 && into < 0.95) quiet = Math.max(quiet, loudest);
  }
  return {
    bits: fmt.bitsPerSample, seconds: frames / fmt.sampleRate, rmsDb: db(Math.sqrt(sum / frames / 2)), peakDb: db(peak),
    low: both(LOW, 0), high: both(HIGH, 0), lastLow: both(LOW, bars - 1), startMs: Math.round((start / fmt.sampleRate) * 10000) / 10, quietDb: db(quiet),
  };
}

/** Sets one mix after another on the open project's scene, and gives the numbers of each file. */
export async function exportMixes(page: Page, host: ExportHost): Promise<Record<string, Measured>> {
  const { tempo, active_scene_id: sceneId, scenes } = await project(page);
  const bars = scenes.find(({ id }) => id === sceneId)!.length_bars;
  const bar = 240 / tempo;
  const call = <T>(plugin: string, method: string, ...args: unknown[]): Promise<T> => page.evaluate(([p, m, a, s]) =>
    (window as unknown as Api).electronAPI.pluginHost.invoke(p, m, a, s), [plugin, method, args, sceneId] as const) as Promise<T>;
  const place = async (plugin: string, name: string, hz: number, level: number): Promise<string> => {
    let picked!: Promise<string[] | null>;
    await host.answerDialog([{ name: `${name}.wav`, bytes: pulses(hz, level, bar, bars) }], async () => {
      picked = call(LOOPS, 'showOpenDialog', { filters: [{ name: 'Audio', extensions: ['wav'] }] });
    });
    const [file] = (await picked)!;
    const { id } = await call<{ id: string }>(plugin, 'createTrack', { name });
    await call(plugin, 'writeAudioClip', id, file);
    return id;
  };
  const low = await place(LOOPS, 'low', LOW, 0.2);
  await place(BASS, 'high', HIGH, 0.1);

  const found: Record<string, Measured> = {};
  const mix = async (name: string, set?: () => Promise<unknown>, undo?: () => Promise<unknown>): Promise<void> => {
    await set?.();
    found[name] = measure(await host.exported(sceneId), bar, bars);
    await undo?.();
  };
  const level = (to: number) => () => page.evaluate(([s, d]) => (window as unknown as Api).electronAPI.scene.setLevel(s, d), [sceneId, to] as const)
    .then((answer) => expect(answer).toMatchObject({ success: true }));
  await mix('plain');
  const { volume, pan } = (await call<{ volume: number; pan: number }>(LOOPS, 'getTrackInfo', low));
  await mix('fader at a half', () => call(LOOPS, 'setTrackVolume', low, 0.5), () => call(LOOPS, 'setTrackVolume', low, volume));
  await mix('half left', () => call(LOOPS, 'setTrackPan', low, -0.5), () => call(LOOPS, 'setTrackPan', low, pan));
  await mix('all left', () => call(LOOPS, 'setTrackPan', low, -1), () => call(LOOPS, 'setTrackPan', low, pan));
  await mix('muted', () => call(LOOPS, 'setTrackMute', low, true), () => call(LOOPS, 'setTrackMute', low, false));
  await mix('panel 6 dB down', () => call(LOOPS, 'setPanelBusVolume', sceneId, -6), () => call(LOOPS, 'setPanelBusVolume', sceneId, 0));
  await mix('scene 6 dB down', level(-6), level(0));
  await mix('fades out', () => call(LOOPS, 'setTrackVolumeAutomation', low, [{ time: 0, db: 0 }, { time: bar * bars, db: -24 }]),
    () => call(LOOPS, 'setTrackVolumeAutomation', low, []));
  await mix('a quarter bar later', () => call(LOOPS, 'setAudioOffsetSamples', low, Math.round((bar / 4) * RATE)), () => call(LOOPS, 'setAudioOffsetSamples', low, 0));
  return found;
}

/** What the files hold. Every host gives these numbers, but for those it names as its `own`. Levels in dB, the start in milliseconds. */
const SAME: Readonly<Record<string, Omit<Measured, 'bits' | 'seconds'>>> = {
  'plain': { rmsDb: -11, peakDb: -2.5, low: [-5.9, -5.9], high: [-12, -12], lastLow: [-5.9, -5.9], startMs: 0.2, quietDb: -120 },
  'fader at a half': { rmsDb: -11, peakDb: -2.1, low: [-9.4, -9.4], high: [-6.9, -6.9], lastLow: [-9.4, -9.4], startMs: 0.2, quietDb: -120 },
  'half left': { rmsDb: -10.5, peakDb: -0.3, low: [-2.6, -12.2], high: [-12.2, -12.2], lastLow: [-2.6, -12.2], startMs: 0.2, quietDb: -120 },
  'all left': { rmsDb: -9.8, peakDb: -0.3, low: [-1.2, -120], high: [-13.6, -13.1], lastLow: [-1.2, -120], startMs: 0.2, quietDb: -120 },
  'muted': { rmsDb: -11, peakDb: -2.5, low: [-5.9, -5.9], high: [-12, -12], lastLow: [-5.9, -5.9], startMs: 0.2, quietDb: -120 },
  'panel 6 dB down': { rmsDb: -11, peakDb: -2, low: [-8, -8], high: [-8, -8], lastLow: [-8, -8], startMs: 0.2, quietDb: -120 },
  'scene 6 dB down': { rmsDb: -17, peakDb: -8.5, low: [-11.9, -11.9], high: [-18, -18], lastLow: [-11.9, -11.9], startMs: 0.3, quietDb: -120 },
  'fades out': { rmsDb: -10.8, peakDb: -0.3, low: [-3.2, -3.2], high: [-8.4, -8.4], lastLow: [-19, -19], startMs: 0.2, quietDb: -120 },
  'a quarter bar later': { rmsDb: -12.4, peakDb: -3.8, low: [-13.6, -13.6], high: [-13.3, -13.3], lastLow: [-13.6, -13.6], startMs: 0.6, quietDb: -7.3 },
};

/** Exports every mix and says all that differs, not only the first. */
export async function exerciseSceneExport(page: Page, host: ExportHost): Promise<void> {
  const found = await exportMixes(page, host);
  const { tempo, active_scene_id: sceneId, scenes } = await project(page);
  const bars = scenes.find(({ id }) => id === sceneId)!.length_bars;
  const apart: string[] = [];
  const compare = (what: string, is: number, should: number, by: number): void => {
    // Under -60 dB nothing is heard: how far under does not matter.
    if (Math.abs(Math.max(is, -60) - Math.max(should, -60)) > by) apart.push(`${what}: ${is} instead of ${should}`);
  };
  for (const [name, should] of Object.entries({ ...SAME, ...host.own })) {
    const is = found[name]!;
    if (is.bits !== 24) apart.push(`${name}: ${is.bits} bits`);
    compare(`${name}, seconds`, is.seconds, (bars * 240) / tempo, 0.0001);
    compare(`${name}, start in ms`, is.startMs, should.startMs, 1);
    for (const key of ['rmsDb', 'peakDb', 'quietDb'] as const) compare(`${name}, ${key}`, is[key], should[key], 0.3);
    for (const key of ['low', 'high', 'lastLow'] as const) [0, 1].forEach((side) => compare(`${name}, ${key} ${side ? 'right' : 'left'}`, is[key][side]!, should[key][side]!, 0.3));
  }
  // At a tempo whose bars are no whole number of frames, the file is still as long as the scene.
  await page.evaluate(() => (window as unknown as Api).electronAPI.deck.setGlobalBPM(97));
  await expect.poll(async () => (await project(page)).tempo).toBe(97);
  compare('97 beats a minute, seconds', measure(await host.exported(sceneId), 240 / 97, bars).seconds, (bars * 240) / 97, 0.0001);
  expect(apart, `the numbers of this host:\n${Object.entries(found).map(([name, numbers]) => `${name}: ${JSON.stringify(numbers)}`).join('\n')}`).toEqual([]);
}
