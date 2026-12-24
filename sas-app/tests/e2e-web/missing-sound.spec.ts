/** One sound that cannot be loaded silences its own track, and the page says which. The rest plays; an export is refused by name. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { apiReady } from '../flows/studio-page';

const BASS = '@signalsandsorcery/bass-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
type Level = { leftDb: number };
type Answer = { success: boolean; error?: string };
type Lab = {
  notices: string[];
  electronAPI: { pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[]): Promise<T> } };
  __SAS_BROWSER_AUDIO__: { play(): Promise<Answer>; stop(): unknown };
};

test('missing-sound: the other tracks play, the notice names the silent one, an export is refused, and it sounds once it loads @web', async ({ page, diagnostics }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER === '0', 'The sampled sounds are in the engine build only');
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    const notices: string[] = [];
    Object.assign(window, { notices });
    window.addEventListener('sas:plugin-toast', (event) => {
      const { title, message } = (event as CustomEvent<{ title: string; message: string }>).detail;
      notices.push(`${title}: ${message}`);
    });
  });
  // The list of sounds comes and the sounds do not.
  let refuse = true;
  await page.route(/\/studio\/sampler\/.*\.wav$/, (route) => (refuse ? route.abort() : route.continue()));
  await openNewProject(page, 'Missing sound');
  const invoke = <T>(plugin: string, method: string, args: unknown[]) => page.evaluate(([p, m, a]) =>
    (window as unknown as Lab).electronAPI.pluginHost.invoke<T>(p, m, a), [plugin, method, args] as const);
  const scene = await page.evaluate(async () => (await (window as unknown as { electronAPI: { projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }> } } }).electronAPI.projectBinding.getCurrentProject()).project.activeSceneId);
  const add = async (plugin: string, name: string, role: string, pitch: number) => {
    const { id } = await invoke<{ id: string }>(plugin, 'createTrack', [{ name, role }]);
    await invoke(plugin, 'writeMidiClip', [id, { notes: Array.from({ length: 16 }, (_, i) => ({ pitch, velocity: 110, startBeat: i, durationBeats: 0.5 })) }]);
  };
  await add(DRUMS, 'Boom', 'kick', 36);
  /** The loudest of each panel over two seconds of playing, in dB. */
  const heard = () => page.evaluate(async ([panels, scene]) => {
    const { electronAPI: { pluginHost }, __SAS_BROWSER_AUDIO__: audio } = window as unknown as Lab;
    const played = await audio.play();
    const peaks = panels.map(() => -120);
    for (const until = performance.now() + 2000; played.success && performance.now() < until;) {
      for (const [i, panel] of panels.entries()) {
        const level = await pluginHost.invoke<Level | null>(panel, 'getPanelBusLevels', [scene]);
        peaks[i] = Math.max(peaks[i], level?.leftDb ?? -120);
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    audio.stop();
    return { played, peaks };
  }, [[BASS, DRUMS], scene] as const);

  const alone = await heard();
  expect(alone.played, 'nothing would be heard: Play says which sound is missing').toMatchObject({ success: false, error: expect.stringMatching(/Boom.*could not be downloaded/) });

  await add(BASS, 'Low', 'bass', 40);
  const without = await heard();
  expect(without.played).toMatchObject({ success: true });
  expect(without.peaks[0], 'the bass plays').toBeGreaterThan(-40);
  expect(without.peaks[1], 'the drum is silent').toBeLessThan(-90);
  const notices = () => page.evaluate(() => (window as unknown as Lab).notices.filter((text) => text.includes('Boom')));
  const said = expect.stringMatching(/One track is silent: Boom: .*could not be downloaded/);
  expect(await notices(), 'one notice, in words').toEqual([said]);
  expect((await heard()).played).toMatchObject({ success: true });
  expect(await notices(), 'and one more with the next Play').toEqual([said, said]);

  const out = () => invoke<Answer>('@signalsandsorcery/chat-plugin', 'executeAppTool', ['export_audio', { output: 'missing.wav' }]);
  const refused = await out();
  expect(refused, 'no file without the drum').toMatchObject({ success: false });
  expect(JSON.stringify(refused), 'the refusal names the track, and says why in words').toMatch(/could not be downloaded.*Boom|Boom.*could not be downloaded/);

  refuse = false;
  const whole = await heard();
  expect(whole.peaks[0]).toBeGreaterThan(-40);
  expect(whole.peaks[1], 'the drum sounds with the next Play').toBeGreaterThan(-40);
  expect(await out()).toMatchObject({ success: true });
  await apiReady(page);
  // The browser logs each refused request; nothing else may be logged.
  const others = diagnostics.consoleErrors.filter((line) => !line.includes('net::ERR_FAILED'));
  diagnostics.consoleErrors.splice(0, diagnostics.consoleErrors.length, ...others);
});
