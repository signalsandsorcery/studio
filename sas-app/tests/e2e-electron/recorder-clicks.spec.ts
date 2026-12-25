import { writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { allow, compose, panel, readWav, recordTheEngine, tool, type Studio } from './tones';

/**
 * Where a take lies, measured. The engine records its own silent output device, a tenth of a second late, while the
 * song plays a click on every beat: with the delay set in Studio, each click of each take must lie on the song's own.
 * The first beat's click is the loudest, so a take that is a beat out is told from one that is right.
 */

const RECORDER = '@signalsandsorcery/recorder', SYNTH = '@signalsandsorcery/synth-generator', RATE = 48_000, LATE = 4_800;
type Api = Studio & { electronAPI: { audioDevice: { setRecordingLatencyOffset(frames: number): Promise<unknown>; stopInputMonitoring(): Promise<unknown> } } };
interface Click { ms: number; peak: number }

/** One bar of 4/4 at 120: a click on every beat, the first three times as loud as the others. */
function bar(): Buffer {
  const wav = Buffer.alloc(44 + 2 * RATE * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(RATE, 24); wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let beat = 0; beat < 4; beat++) {
    for (let n = 0; n < 48; n++) wav.writeInt16LE(Math.round(32_767 * (beat === 0 ? 0.6 : 0.2)), 44 + (beat * RATE / 2 + n) * 2);
  }
  return wav;
}

/** The clicks of a track's own export: where each begins and how high it is. */
async function clicks(page: Page, track: string, output: string): Promise<Click[]> {
  const { jobId } = await tool(page, 'export_track_audio', { track, output });
  await expect.poll(async () => (await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 })).status, { timeout: 60_000 }).toBe('completed');
  const { rate, left } = readWav(output);
  const found: Click[] = [];
  for (let n = 0; n < left.length; n++) {
    // Half way up the quieter click: a resampled one has no hard edge.
    const peak = Math.abs(left[n]!) > 0.02 ? left.subarray(n, n + 100).reduce((most, v) => Math.max(most, Math.abs(v)), 0) : 0;
    if (peak === 0) continue;
    let edge = n;
    while (Math.abs(left[edge]!) < peak / 2) edge++;
    found.push({ ms: edge / rate * 1000, peak });
    n += Math.round(rate / 10);
  }
  return found;
}

/**
 * How far a click may lie from the song's own, in ms: one block of 512 frames. The silent device now and then wakes
 * late for a block, and a take is cut by the blocks' times, so one take in a few lies some ms beside its beat; the
 * others lie on it to the frame. A real device's clock is even.
 */
const NEAR = 512 / 48;

/** A scene of one bar whose one track plays the clicks. Answers the scene and that track. */
async function clicking(page: Page, fileFor: (name: string) => string): Promise<{ sceneId: string; id: string }> {
  await recordTheEngine(page);
  const { sceneId } = await compose(page, fileFor, []);
  await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
  const file = fileFor('clicks.wav');
  writeFileSync(file, bar());
  const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'clicks', role: 'lead' }) as { id: string };
  await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name: 'clicks', zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
  await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 127 }] });
  return { sceneId, id };
}

/**
 * The input hears the engine without any delay here, so a take that begins some frames after the scene lacks just those.
 * The take's offset is where it begins; that this is true is seen by its other clicks, which lie on the song's own.
 */
test.describe('The first beat of a take', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);
  test.beforeAll(() => { process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { delete process.env.SAS_ENGINE_SIMULATED_INPUT; });
  const isOpen = async (page: Page, sceneId: string) => (await panel(page, RECORDER, sceneId, 'getRecordingInputLevel') as { active: boolean }).active;
  const close = async (page: Page, sceneId: string) => {
    await page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.stopInputMonitoring());
    await expect.poll(() => isOpen(page, sceneId)).toBe(false);
  };
  const middle = (all: number[]) => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)]!;

  test('how much of it is missing, from a closed and from an open input', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId, id } = await clicking(page, name => info.outputPath(name));
    await openPanel(page, 'recorder');
    const recorder = page.getByTestId('recorder-panel');
    const song = await clicks(page, id, info.outputPath('song.wav'));
    expect(song).toHaveLength(4);
    const tracks = async () => (await panel(page, RECORDER, sceneId, 'getPluginTracks') as { id: string }[]).map(take => take.id);
    const missing: Record<string, number[]> = { closed: [], open: [] };
    for (let round = 0; round < 5; round++) {
      for (const input of ['closed', 'open']) {
        // The panel is seen, so the take before has left the input open.
        if (input === 'closed') await close(page, sceneId);
        else expect(await isOpen(page, sceneId)).toBe(true);
        const before = await tracks();
        await recorder.getByTestId('recorder-record-button').click();
        await expect(recorder.getByTestId('recorder-status')).toContainText('Recording');
        await page.waitForTimeout(1_200); // beats two and three
        await recorder.getByTestId('recorder-stop-button').click();
        await expect(recorder.getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 20_000 });
        await expect.poll(async () => (await tracks()).length).toBe(before.length + 1);
        const take = (await tracks()).find(one => !before.includes(one))!;
        await tool(page, 'dsl_track_mute', { trackId: take, mute: false });
        const heard = await clicks(page, take, info.outputPath(`${input}-${round}.wav`));
        const begins = Number(await panel(page, RECORDER, sceneId, 'getAudioOffsetSamples', take));
        const off = [1, 2].map(beat => Math.min(...heard.map(({ ms }) => Math.abs(ms - song[beat]!.ms))));
        const first = heard.some(({ ms }) => Math.abs(ms - song[0]!.ms) <= NEAR);
        console.log(`MEASURED ${input} input: ${begins} frames of the scene's start are missing, its first click is ${first ? 'there' : 'missing'}, beats two and three lie ${off.map(ms => ms.toFixed(3)).join(' and ')} ms off`);
        expect(Math.max(...off), 'what is there lies at its place, in ms').toBeLessThanOrEqual(NEAR);
        missing[input]!.push(begins);
      }
    }
    for (const [input, all] of Object.entries(missing)) console.log(`MEASURED ${input} input, frames missing: ${all.join(', ')}; middle ${middle(all)} (${(middle(all) / 48).toFixed(1)} ms)`);
    // A tenth of a second is a lost first word.
    expect(Math.max(...Object.values(missing).flat())).toBeLessThan(RATE / 10);
  });

  test('how long the input takes to open', async ({ page }, info) => {
    const { sceneId } = await clicking(page, name => info.outputPath(name));
    await openPanel(page, 'recorder');
    const took: Record<string, number[]> = { closed: [], open: [] };
    for (let round = 0; round < 10; round++) {
      for (const input of ['closed', 'open']) {
        const { answer, ms } = await page.evaluate(async ([plugin, scene]) => {
          const { invoke } = (window as unknown as Studio).electronAPI.pluginHost, from = performance.now();
          return { answer: await invoke(plugin!, 'prepareTrackRecording', [], scene!), ms: performance.now() - from };
        }, [RECORDER, sceneId]);
        expect(answer).toEqual({ active: true });
        took[input]!.push(ms);
      }
      await close(page, sceneId);
    }
    for (const [input, all] of Object.entries(took)) console.log(`MEASURED ${input} input, ms until it is open: ${all.map(ms => ms.toFixed(0)).join(', ')}; middle ${middle(all).toFixed(0)}`);
    expect(Math.max(...Object.values(took).flat())).toBeLessThan(1000);
  });
});

for (const rate of [48_000, 44_100]) {
  test.describe(`Takes of a click, from an input at ${rate} Hz`, () => {
    test.skip(!isolated, 'Dedicated isolated native runner required');
    test.setTimeout(150_000);
  // The delay belongs to the profile, which the next spec of the run shares.
  test.afterEach(({ page }) => page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.setRecordingLatencyOffset(0)));
    test.beforeAll(() => { Object.assign(process.env, { SAS_ENGINE_SIMULATED_INPUT: String(LATE), SAS_ENGINE_SIMULATED_INPUT_RATE: String(rate) }); });
    test.afterAll(() => { delete process.env.SAS_ENGINE_SIMULATED_INPUT; delete process.env.SAS_ENGINE_SIMULATED_INPUT_RATE; });

    test('every take of a recording lies on the song it was played to', async ({ page, electronApp }, info) => {
      await allow(electronApp);
      const { sceneId, id } = await clicking(page, name => info.outputPath(name));
      await page.evaluate(frames => (window as unknown as Api).electronAPI.audioDevice.setRecordingLatencyOffset(frames), LATE * rate / RATE); // counted in the input's own frames

      await openPanel(page, 'recorder');
      const recorder = page.getByTestId('recorder-panel');
      await recorder.getByTestId('recorder-record-button').click();
      await page.waitForTimeout(5_200); // the bar is two seconds: the end of two passes and a part of the next
      await recorder.getByTestId('recorder-stop-button').click();
      await expect(recorder.getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 20_000 });
      expect(await recorder.getByTestId('recorder-error').allTextContents()).toEqual([]);

      const song = await clicks(page, id, info.outputPath('song.wav'));
      expect(song).toHaveLength(4);
      const takes = await panel(page, RECORDER, sceneId, 'getPluginTracks') as { id: string }[];
      expect(takes.length).toBeGreaterThanOrEqual(3);
      const all: number[] = [];
      for (const [i, take] of takes.entries()) {
        await tool(page, 'dsl_track_mute', { trackId: take.id, mute: false });
        const heard = await clicks(page, take.id, info.outputPath(`take-${i}.wav`));
        const off = heard.map(({ ms, peak }) => {
          const own = song.reduce((best, c) => (Math.abs(c.ms - ms) < Math.abs(best.ms - ms) ? c : best));
          expect(peak / own.peak, `take ${i + 1} at ${ms} ms is that beat's click`).toBeGreaterThan(0.6);
          expect(peak / own.peak, `take ${i + 1} at ${ms} ms is that beat's click`).toBeLessThan(1.6);
          return ms - own.ms;
        });
        console.log(`MEASURED input ${rate} Hz, take ${i + 1}: clicks off by ${off.map(ms => ms.toFixed(3)).join(', ')} ms, offset ${String(await panel(page, RECORDER, sceneId, 'getAudioOffsetSamples', take.id))}`);
        all.push(...off);
        if (i > 0 && i < takes.length - 1) expect(heard.length, `take ${i + 1} is a whole pass`).toBeGreaterThanOrEqual(3); // cut a little late, it has lost the click on its first frame
      }
      expect(all.length).toBeGreaterThan(4);
      expect(Math.max(...all.map(Math.abs)), 'the furthest click, in ms').toBeLessThanOrEqual(NEAR);
    });
  });
}
