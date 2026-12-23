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
type Api = Studio & { electronAPI: { audioDevice: { setRecordingLatencyOffset(frames: number): Promise<unknown> } } };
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
      await recordTheEngine(page);
      const { sceneId } = await compose(page, name => info.outputPath(name), []);
      await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
      const file = info.outputPath('clicks.wav');
      writeFileSync(file, bar());
      const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'clicks', role: 'lead' }) as { id: string };
      await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name: 'clicks', zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 127 }] });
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
