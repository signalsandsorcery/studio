/** The stock sounds stay in the browser: a project whose drums were heard once plays them when the server has gone. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

const DRUMS = '@signalsandsorcery/drum-generator';
type Lab = {
  electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> } };
  __SAS_BROWSER_AUDIO__: { play(): Promise<{ success: boolean }>; stop(): unknown; setMuted(muted: boolean): unknown };
};

/** The loudest reading of the drum panel's meter over two seconds of playing, in dB. */
const loudest = (page: Page, sceneId: string): Promise<number> => page.evaluate(async ([plugin, scene]) => {
  const lab = window as unknown as Lab;
  lab.__SAS_BROWSER_AUDIO__.setMuted(false);
  if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
  let peak = -120;
  for (const until = performance.now() + 2000; performance.now() < until;) {
    peak = Math.max(peak, ((await lab.electronAPI.pluginHost.invoke(plugin, 'getPanelBusLevels', [scene])) as { leftDb: number }).leftDb);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  lab.__SAS_BROWSER_AUDIO__.stop();
  return peak;
}, [DRUMS, sceneId] as const);

test('sounds-kept: drums heard once play after a reload without the server @web', async ({ page, diagnostics }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'The sampled sounds are in the engine build only.');
  await bootstrapWorkstation(page);
  const sceneId = await page.evaluate(async (plugin) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    const track = (await invoke(plugin, 'createTrack', [{ name: 'Kick', role: 'kick' }])) as { id: string; sceneId: string };
    await invoke(plugin, 'writeMidiClip', [track.id, { notes: Array.from({ length: 4 }, (_, i) => ({ pitch: 36, velocity: 110, startBeat: i, durationBeats: 0.25 })) }]);
    return track.sceneId;
  }, DRUMS);
  const heard = await loudest(page, sceneId);
  expect(heard).toBeGreaterThan(-40);

  const asked: string[] = [];
  await page.route(/\/studio\/sampler\/.*\.(json|wav)$/, (route) => { asked.push(route.request().url()); return route.abort(); });
  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Partial<Lab>).electronAPI?.pluginHost);
  expect(Math.abs((await loudest(page, sceneId)) - heard)).toBeLessThan(3);
  expect(asked.some((url) => url.endsWith('packs.json')), 'the list was asked for, and refused').toBe(true);
  expect(asked.filter((url) => url.endsWith('.wav')), 'the sound came from the browser').toEqual([]);
  // The browser logs each refused request; nothing else may be logged.
  const others = diagnostics.consoleErrors.filter((line) => !line.includes('net::ERR_FAILED'));
  diagnostics.consoleErrors.splice(0, diagnostics.consoleErrors.length, ...others);
});
