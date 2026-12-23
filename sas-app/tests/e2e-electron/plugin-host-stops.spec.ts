import * as net from 'net';
import { expect, test } from './fixtures/electron-fixture';
import { apiReady, openPanel } from '../flows/studio-page';
import { compose, panel } from './tones';

const SYNTH = '@signalsandsorcery/synth-generator', BASS = '@signalsandsorcery/bass-generator';

/** One call straight to the engine: this profile's app scans no plugins, and only the engine knows its host's pid. */
const engine = (method: string, params: unknown = {}): Promise<any> => new Promise((ok, no) => {
  const socket = net.connect(Number(process.env.SAS_AUDIO_ENGINE_PORT), '127.0.0.1');
  let text = '';
  socket.on('connect', () => socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method, params })}\n`));
  socket.on('error', no);
  socket.setTimeout(120_000, () => { socket.destroy(); no(new Error(`${method}: no answer`)); });
  socket.on('data', (data) => {
    text += data;
    const lines = text.split('\n');
    text = lines.pop()!;
    const answer = lines.map((line) => JSON.parse(line)).find((message) => message.id === 77);
    if (!answer) return;
    socket.destroy();
    if (answer.error) no(new Error(`${method}: ${answer.error.message}`)); else ok(answer.result);
  });
});

test.describe('The plugin host stops while a scene plays', () => {
  test('the other track plays on, the plugin\'s track says why it is silent, and it sounds again', async ({ page }, info) => {
    test.setTimeout(180_000);
    const plugins = await engine('plugin.scan') as Array<{ name: string }>;
    test.skip(!plugins.some((one) => one.name === 'Surge XT'), 'Surge XT is not installed on this computer');
    const { sceneId, ids: [bass] } = await compose(page, (name) => info.outputPath(name), [['bass', 120, 0.1]]);
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Hosted', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 16 }, (_, startBeat) => ({ pitch: 72, startBeat, durationBeats: 0.9, velocity: 100 })) });
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
    const level = async (plugin: string, track: string) => ((await panel(page, plugin, sceneId, 'getTrackLevels')) as Array<{ trackId: string; peakDb: number }>)
      .find((one) => one.trackId === track)!.peakDb;
    const playing = async () => (await page.evaluate(() => (window as any).electronAPI.deck.getState('loop-a'))).data.state.isPlaying;
    const notice = page.getByTestId('accordion-section-synths').getByTestId('sdk-track-sound-notice');
    const bassNotice = page.getByTestId('accordion-section-bass').getByTestId('sdk-track-sound-notice');
    // A read empties the meter, so one low read says nothing: sound is one read with a level, silence is none for a while.
    const heard = (plugin: string, track: string, timeout: number) => expect.poll(() => level(plugin, track), { timeout, intervals: [15] }).toBeGreaterThan(-60);
    const silent = async (plugin: string, track: string) => {
      for (const until = Date.now() + 600; Date.now() < until;) expect(await level(plugin, track)).toBeLessThanOrEqual(-60);
    };
    const sounds = () => heard(SYNTH, id, 30_000);
    const kill = async () => process.kill((await engine('plugin.getHostState')).pid, 'SIGKILL'); // this profile's own host

    await page.reload(); // the panel lists the tracks made above
    await apiReady(page);
    await openPanel(page, 'synths');
    await expect(page.getByTestId('accordion-section-synths').getByTestId('sdk-track-row')).toHaveCount(1);
    await page.getByTestId('deck-play-button').first().click();
    await sounds();
    await expect(notice).toHaveCount(0);

    await kill();
    await expect(notice).toContainText('Plugin restarting', { timeout: 1500 });
    await heard(BASS, bass, 500); // the other track plays on
    await silent(SYNTH, id);
    expect(await playing()).toBe(true);
    await expect(bassNotice, 'and says nothing').toHaveCount(0);
    await expect(notice, 'the host is back').toHaveCount(0, { timeout: 15_000 });
    await sounds();
    expect(await playing()).toBe(true);

    // Stopped again and again, the engine gives the host up: the row says so, and the project menu restarts it.
    await expect(async () => {
      const { pid, state } = await engine('plugin.getHostState');
      if (pid) process.kill(pid, 'SIGKILL');
      expect(state).toBe('down');
    }).toPass({ timeout: 60_000 });
    await expect(notice).toContainText('Plugin stopped');
    await expect(notice).toContainText('project menu');
    await heard(BASS, bass, 500);
    await silent(SYNTH, id);
    await page.getByTitle('Project options').click();
    await page.getByTestId('core-plugin-host-restart').click();
    await expect(notice).toHaveCount(0);
    await sounds();
    expect(await playing()).toBe(true);
  });
});
