/**
 * The Recorder panel, by hand: turned on in Settings, a microphone chosen, the scene recorded, and the takes
 * heard and still listed after a reload. The microphone is simulated: one steady tone.
 */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { launchStudio } from './helpers/studio-harness';

const RECORDER = '@signalsandsorcery/recorder';
type Lab = {
  electronAPI: { pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[]) => Promise<unknown> } };
  __SAS_BROWSER_AUDIO__: { setMuted: (muted: boolean) => unknown; getState: () => { playing: boolean } };
};

async function simulateMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const devices = new EventTarget() as unknown as MediaDevices;
    Object.assign(devices, {
      enumerateDevices: async () => [{ kind: 'audioinput', deviceId: 'desk', label: 'Desk microphone', groupId: '' }],
      getUserMedia: async () => {
        const ctx = new AudioContext();
        const tone = new OscillatorNode(ctx, { frequency: 220 });
        const level = new GainNode(ctx, { gain: 0.3 });
        const out = ctx.createMediaStreamDestination();
        tone.connect(level).connect(out);
        tone.start();
        return out.stream;
      },
    });
    Object.defineProperty(navigator, 'mediaDevices', { value: devices, configurable: true });
  });
}

const openRecorder = async (page: Page) => {
  const section = page.getByTestId('accordion-section-recorder');
  await expect(section).toBeVisible();
  const header = section.locator('[aria-expanded]').first();
  if ((await header.getAttribute('aria-expanded')) === 'false') await header.click();
  await expect(section.getByTestId('recorder-panel')).toBeVisible();
  return section;
};
/** The highest reading of a take's meter in a second and a half, in dB. */
const loudest = (page: Page): Promise<number> => page.evaluate(async (plugin) => {
  let peak = -120;
  for (const until = performance.now() + 1500; performance.now() < until;) {
    const levels = (await (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'getTrackLevels', [])) as Array<{ peakDb: number }>;
    peak = Math.max(peak, ...levels.map((one) => one.peakDb));
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return peak;
}, RECORDER);

test('recorder panel: turned on in Settings it records takes that are heard, and are listed after a reload @web', async ({ page }) => {
  test.setTimeout(100000);
  await simulateMicrophone(page);
  await bootstrapWorkstation(page);
  await expect(page.getByTestId('accordion-section-recorder')).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  // The checkbox itself is hidden under the switch that is drawn for it.
  await page.locator('label').filter({ has: page.getByTestId(`plugin-toggle-${RECORDER}`) }).click();
  await expect(page.getByTestId(`plugin-toggle-${RECORDER}`)).toBeChecked();
  // Web needs no restart for it.
  await expect(page.getByTestId('plugin-restart-modal')).toHaveCount(0);
  await page.getByTestId('settings-done').click();

  let section = await openRecorder(page);
  // The panel leads to where a microphone is chosen.
  await section.getByTestId('recorder-open-audio-settings').click();
  await page.getByTestId('web-microphone-select').selectOption('desk');
  await page.getByTestId('settings-done').click();
  section = await openRecorder(page);
  await expect(section.getByTestId('recorder-input-readout')).toContainText('Desk microphone');

  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.setMuted(false));
  await section.getByTestId('recorder-record-button').click();
  await expect(section.getByTestId('recorder-status')).toContainText('Recording');
  expect(await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.getState().playing)).toBe(true);
  // The first take is cut at the second loop start, as on Desktop: two passes, then a part of the third.
  const seconds = await page.evaluate(async (plugin) => {
    const target = (await (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'getRecordingTargetInfo')) as { bars: number; bpm: number };
    return (target.bars * 4 * 60) / target.bpm;
  }, RECORDER);
  await page.waitForTimeout((2 * seconds + 2.5) * 1000);
  await section.getByTestId('recorder-stop-button').click();
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(2);
  await expect(section.getByTestId('recorder-error')).toHaveCount(0);

  // The take plays by its own button, though it is muted among the others.
  await section.getByTestId('recorder-take-preview').first().click();
  expect(await loudest(page)).toBeGreaterThan(-30);

  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  section = await openRecorder(page);
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(2);
  await expect(section.getByTestId('recorder-take-peak')).toHaveCount(2);
});

test('recorder panel: a crash in the middle of a recording leaves its finished takes @web', async ({ webContext, webLabUrl, browserName }) => {
  test.skip(browserName !== 'chromium', 'Only Chrome can crash a page on request');
  test.setTimeout(100000);
  const page = await webContext.newPage();
  await simulateMicrophone(page);
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  await page.getByTestId('contract-description-input').fill('slow and blue');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  await page.locator('label').filter({ has: page.getByTestId(`plugin-toggle-${RECORDER}`) }).click();
  await page.getByTestId('settings-done').click();
  let section = await openRecorder(page);
  await section.getByTestId('recorder-open-audio-settings').click();
  await page.getByTestId('web-microphone-select').selectOption('desk');
  await page.getByTestId('settings-done').click();
  section = await openRecorder(page);
  await section.getByTestId('recorder-record-button').click();
  const noted = () => page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('sas-recording:'))
    .flatMap((key) => (JSON.parse(localStorage.getItem(key)!) as { takes: { offset: number }[] }).takes.map(({ offset }) => offset)));
  await expect.poll(async () => (await noted()).length, { timeout: 60_000 }).toBe(2);
  const offsets = await noted();
  // The page is gone without a word: no Stop, no pagehide.
  (await webContext.newCDPSession(page)).send('Page.crash').catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1000));

  const next = await webContext.newPage();
  await simulateMicrophone(next);
  await launchStudio(next, { url: webLabUrl, e2eTestMode: true });
  await expect(next.getByText('Recorded takes are back')).toBeVisible();
  await expect(next.getByTestId('contract-description-input')).toHaveValue('slow and blue');
  section = await openRecorder(next);
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(2);
  const back = () => next.evaluate(async (plugin) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    const tracks = (await invoke(plugin, 'getPluginTracks')) as { id: string; muted: boolean }[];
    return Promise.all(tracks.map(({ id }) => invoke(plugin, 'getAudioOffsetSamples', [id])));
  }, RECORDER);
  expect(await back()).toEqual(offsets);
  await next.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.setMuted(false));
  await section.getByTestId('recorder-take-preview').first().click();
  expect(await loudest(next)).toBeGreaterThan(-30);
  // They are placed once.
  await next.reload();
  await next.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  await openRecorder(next);
  expect(await back()).toHaveLength(2);
  expect(await next.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('sas-recording:')))).toEqual([]);
});

test('recorder panel: takes whose scene was left while recording come back in that scene after the page is closed @web', async ({ webContext, webLabUrl }) => {
  test.setTimeout(100000);
  const page = await webContext.newPage();
  await simulateMicrophone(page);
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  await page.locator('label').filter({ has: page.getByTestId(`plugin-toggle-${RECORDER}`) }).click();
  await page.getByTestId('settings-done').click();
  let section = await openRecorder(page);
  await section.getByTestId('recorder-open-audio-settings').click();
  await page.getByTestId('web-microphone-select').selectOption('desk');
  await page.getByTestId('settings-done').click();
  type Scenes = { electronAPI: {
    scene: { setBars(id: string, bars: number): Promise<unknown> };
    projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string; scenes: { id: string }[] } }>; createScene(name: string): Promise<unknown>; switchActiveScene(id: string): Promise<unknown> };
  } };
  const sceneNow = (of: Page) => of.evaluate(async () => (await (window as unknown as Scenes).electronAPI.projectBinding.getCurrentProject()).project.active_scene_id);
  const first = await sceneNow(page);
  await page.evaluate((id) => (window as unknown as Scenes).electronAPI.scene.setBars(id, 2), first);
  section = await openRecorder(page);
  await section.getByTestId('recorder-record-button').click();
  const noted = (of: Page) => of.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('sas-recording:'))
    .map((key) => JSON.parse(localStorage.getItem(key)!) as { sceneId: string; takes: unknown[] }).map((note) => [note.sceneId, note.takes.length]));
  await expect.poll(() => noted(page), { timeout: 60_000 }).toEqual([[first, 2]]);
  await page.evaluate(async (id) => {
    const { projectBinding } = (window as unknown as Scenes).electronAPI;
    await projectBinding.createScene('Elsewhere');
    const { scenes } = (await projectBinding.getCurrentProject()).project;
    await projectBinding.switchActiveScene(scenes.find((scene) => scene.id !== id)!.id);
  }, first);
  await expect.poll(() => sceneNow(page)).not.toBe(first);
  // Stopped, with no panel to put the takes on tracks; then the page goes the normal way.
  await page.evaluate((plugin) => (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'stopTrackRecording'), RECORDER);
  const [[, left]] = await noted(page);
  await page.goto('about:blank');
  await page.close();

  const next = await webContext.newPage();
  await launchStudio(next, { url: webLabUrl, e2eTestMode: true });
  const takes = (scene: string) => next.evaluate(async ([plugin, id]) =>
    ((await (window as unknown as { electronAPI: { pluginHost: { invoke(p: string, m: string, a: unknown[], s: string): Promise<unknown[]> } } }).electronAPI.pluginHost
      .invoke(plugin, 'getPluginTracks', [], id)).length), [RECORDER, scene] as const);
  await expect.poll(() => takes(first)).toBe(left);
  expect(await takes(await sceneNow(next)), 'none in the other scene').toBe((await sceneNow(next)) === first ? left : 0);
  await expect.poll(() => noted(next)).toEqual([]);
  await next.reload();
  await next.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  await next.waitForTimeout(1000);
  expect(await takes(first)).toBe(left);
});
