import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, heard, panel, PARTS, play, reopen, tool, type Studio } from './tones';

/** A take by tools alone on Desktop, from the input to the scene. The input is the engine's own silent output, simulated: a tone that plays is what it hears. */

const RECORDER = '@signalsandsorcery/recorder';
type Api = Studio & { electronAPI: {
  pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> };
  audioDevice: { getRecordingLatencyOffset(): Promise<unknown>; setRecordingLatencyOffset(frames: number): Promise<unknown> };
} };
type Meter = { active: boolean; peakDb: number };

test.describe('Recording by tools in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  // The delay belongs to the profile, which the next spec of the run shares.
  test.afterEach(({ page }) => page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.setRecordingLatencyOffset(0)));
  test.beforeAll(() => { process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { delete process.env.SAS_ENGINE_SIMULATED_INPUT; });

  test('the input is chosen and metered, a take is recorded, placed, heard and kept, and its recording is deleted', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
    const { sceneId, ids: [synth] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'audio_set_input_device', { deviceId: 'simulated-input' });
    await tool(page, 'input_set_latency', { samples: 480 });
    expect(JSON.stringify(await page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.getRecordingLatencyOffset()))).toContain('480');
    await tool(page, 'input_set_latency', { samples: 0 });

    const meter = async () => await tool(page, 'recording_get_input_level', { nonce: Math.random() }) as unknown as Meter;
    await play(page);
    const plain = (await heard(page)).level;
    expect((await meter()).active, 'no meter yet').toBe(false);
    await tool(page, 'input_monitoring_start', { deviceId: 'simulated-input' });
    await expect.poll(async () => { const { active, peakDb } = await meter(); return active && peakDb > -40; }, 'the input hears the tone').toBe(true);
    await tool(page, 'input_monitoring_stop', {});
    await expect.poll(async () => (await meter()).active).toBe(false);

    await tool(page, 'recording_start', {});
    await page.waitForTimeout(3000);
    await tool(page, 'recording_stop', {});
    const sessions = async () => (await tool(page, 'recording_sessions', { nonce: Math.random() })).sessions as { sid?: string; sessionId?: string }[];
    const [session] = await sessions();
    const sessionId = String(session?.sid ?? session?.sessionId);
    const { chunks } = await tool(page, 'recording_sessions', { sessionId }) as { chunks: { chunkIndex: number }[] };
    expect(chunks.length, JSON.stringify(session)).toBeGreaterThan(0);
    const { id: take } = await panel(page, RECORDER, sceneId, 'createTrack', { name: 'Take' }) as { id: string };
    await tool(page, 'recording_attach', { sessionId, chunkIndex: 1, trackId: take });
    await tool(page, 'dsl_track_mute', { trackId: synth, mute: true });
    const alone = (await heard(page)).level;
    expect(Math.abs(alone - plain), 'the take alone, as loud as what it recorded').toBeLessThan(2);

    await tool(page, 'recording_session_retire', { sessionId, discard: chunks.slice(1).map(({ chunkIndex }) => chunkIndex) });
    await tool(page, 'recording_audio_delete', { sessionId });
    expect(JSON.stringify(await sessions()), 'the recording is gone').not.toContain(sessionId);
    await reopen(page, sceneId);
    await play(page);
    expect(Math.abs((await heard(page)).level - alone), 'the song keeps the take').toBeLessThan(1);
  });
});
