import { expect, test } from './fixtures/electron-fixture';
import { openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { allow, compose, PARTS, panel, pitchOf, readWav, recordTheEngine, reopen, tool } from './tones';

/**
 * A recording through the engine itself. Its input is the silent output device's own sound, handed back at 44.1 kHz
 * beside a 48 kHz output, and it goes away after a few seconds of use, as a microphone that is pulled out.
 */

const RECORDER = '@signalsandsorcery/recorder';
const INPUT = { SAS_ENGINE_SIMULATED_INPUT: '0', SAS_ENGINE_SIMULATED_INPUT_LOST_AFTER: '6', SAS_ENGINE_SIMULATED_INPUT_RATE: '44100' };

test.describe('An input that goes away, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);
  test.beforeAll(() => { Object.assign(process.env, INPUT); });
  test.afterAll(() => { for (const name of Object.keys(INPUT)) delete process.env[name]; });

  test('what was recorded until then is kept at its own pitch and level, also after a reopen', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    await recordTheEngine(page);
    const { sceneId } = await compose(page, name => info.outputPath(name), PARTS.slice(0, 1));
    await tool(page, 'scene_set_bars', { sceneId, barLength: 4 });
    await openPanel(page, 'recorder');
    const at = page.getByTestId('recorder-panel');
    await at.getByTestId('recorder-record-button').click();
    await expect(at.getByTestId('recorder-status')).toContainText('Recording');
    // Nobody presses Stop.
    await expect(page.getByText('Recording stopped').first()).toBeVisible({ timeout: 20_000 });
    await expect(at.getByTestId('recorder-status')).toHaveText('Ready to record', { timeout: 10_000 });
    await expect(at.getByTestId('recorder-take-row')).toHaveCount(1);
    expect(await at.getByTestId('recorder-error').allTextContents()).toEqual([]);

    await reopen(page, sceneId);
    const [take, ...more] = await panel(page, RECORDER, sceneId, 'getPluginTracks') as { id: string }[];
    expect(more).toEqual([]);
    await tool(page, 'dsl_track_mute', { trackId: take!.id, mute: false });
    const output = info.outputPath('take.wav');
    const { jobId } = await tool(page, 'export_track_audio', { track: take!.id, output });
    await expect.poll(async () => (await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 })).status, { timeout: 60_000 }).toBe('completed');
    expect(Math.abs(pitchOf(output, 1) - 480), 'its own pitch').toBeLessThanOrEqual(1);
    const { rate, left } = readWav(output);
    const loud = (from: number, to: number): number => left.subarray(Math.round(from * rate), Math.round(to * rate)).reduce((peak, v) => Math.max(peak, Math.abs(v)), 0);
    const last = left.reduce((found, v, n) => (Math.abs(v) > 0.01 ? n : found), 0) / rate;
    console.log('MEASURED ends at', last, 'peak', loud(1, 2));
    expect(last, 'it ends where the input went').toBeGreaterThan(3);
    expect(last).toBeLessThan(6.5);
    expect(loud(last + 0.1, 8), 'and is silent after').toBeLessThan(0.001);
  });
});
