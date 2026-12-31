/**
 * The Recorder panel, by hand: turned on in Settings, a microphone chosen, the scene recorded, and the takes
 * heard and still listed after a reload. The microphone is simulated: one steady tone.
 */
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { launchStudio } from './helpers/studio-harness';
import { listen } from '../flows/sample-track';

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
        const lab = window as unknown as Lab & { opensAfter?: number; playedAtOpening?: boolean };
        if (lab.opensAfter) await new Promise((done) => setTimeout(done, lab.opensAfter));
        lab.playedAtOpening = lab.__SAS_BROWSER_AUDIO__?.getState().playing;
        const ctx = new AudioContext();
        const tone = new OscillatorNode(ctx, { frequency: 220 });
        const level = new GainNode(ctx, { gain: 0.3 });
        const out = ctx.createMediaStreamDestination();
        tone.connect(level).connect(out);
        tone.start();
        Object.assign(window, { unplug: () => { const [track] = out.stream.getAudioTracks(); track.stop(); track.dispatchEvent(new Event('ended')); } });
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
/** The take's button plays its recording by itself: it is heard at the output, and the scene stands still. */
const hearTake = async (page: Page, section: Locator) => {
  await section.getByTestId('recorder-take-preview').first().click();
  await expect.poll(async () => (await listen(page, 'master', 700)).peakDb, { timeout: 5_000 }).toBeGreaterThan(-30);
  expect(await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.getState().playing)).toBe(false);
};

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
  // The person who used the switch needs no notice of it.
  await expect(page.getByText('Plugin enabled')).toHaveCount(0);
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
  // A take for every pass, as on Desktop: two whole ones, then a part of the third.
  const seconds = await page.evaluate(async (plugin) => {
    const target = (await (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'getRecordingTargetInfo')) as { bars: number; bpm: number };
    return (target.bars * 4 * 60) / target.bpm;
  }, RECORDER);
  await page.waitForTimeout((2 * seconds + 2.5) * 1000);
  await section.getByTestId('recorder-stop-button').click();
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(3);
  await expect(section.getByTestId('recorder-error')).toHaveCount(0);

  // It plays by its own button, though it is muted among the others.
  await hearTake(page, section);

  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  section = await openRecorder(page);
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(3);
  await expect(section.getByTestId('recorder-take-peak')).toHaveCount(3);
});

test('recorder panel: a crash in the middle of a recording leaves its finished takes, and the running one but for its last moments @web', async ({ webContext, webLabUrl, browserName }) => {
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
  await expect.poll(async () => (await noted()).length, { timeout: 60_000, intervals: [100] }).toBe(2);
  const offsets = await noted();
  // Every pass lies on the scene's start, the first one too, though the microphone opened a little later.
  expect(new Set(offsets).size, 'both passes begin at the same place').toBe(1);
  // The third pass runs: what is played of it is kept while it is played.
  const ran = Date.now();
  await page.waitForTimeout(5000);
  expect(await noted(), 'the third pass still runs').toHaveLength(2);
  const played = (Date.now() - ran) / 1000;
  // The page is gone without a word: no Stop, no pagehide.
  (await webContext.newCDPSession(page)).send('Page.crash').catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1000));

  const next = await webContext.newPage();
  await simulateMicrophone(next);
  await launchStudio(next, { url: webLabUrl, e2eTestMode: true });
  await expect(next.getByText('Recorded takes are back')).toBeVisible();
  await expect(next.getByTestId('contract-description-input')).toHaveValue('slow and blue');
  section = await openRecorder(next);
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(3);
  const back = () => next.evaluate(async (plugin) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    const tracks = (await invoke(plugin, 'getPluginTracks')) as { id: string; muted: boolean }[];
    return Promise.all(tracks.map(({ id }) => invoke(plugin, 'getAudioOffsetSamples', [id])));
  }, RECORDER);
  expect(await back()).toEqual([...offsets, offsets[0]]);
  const seconds = await next.evaluate(async (plugin) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    const tracks = (await invoke(plugin, 'getPluginTracks')) as { meta?: { audio?: { rate: number; frames: number } } }[];
    return tracks.map(({ meta }) => (meta?.audio ? meta.audio.frames / meta.audio.rate : 0));
  }, RECORDER);
  expect(seconds[2], `of ${played} s of the third pass`).toBeGreaterThan(played - 3.5);
  await next.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.setMuted(false));
  await hearTake(next, section);
  // They are placed once.
  await next.reload();
  await next.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  await openRecorder(next);
  expect(await back()).toHaveLength(3);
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

test('recorder panel: a microphone that is pulled out ends the recording, and its take is there once @web', async ({ page }) => {
  test.setTimeout(60_000);
  await simulateMicrophone(page);
  await bootstrapWorkstation(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  await page.locator('label').filter({ has: page.getByTestId(`plugin-toggle-${RECORDER}`) }).click();
  await page.getByTestId('settings-done').click();
  let section = await openRecorder(page);
  await section.getByTestId('recorder-open-audio-settings').click();
  await page.getByTestId('web-microphone-select').selectOption('desk');
  await page.getByTestId('settings-done').click();
  section = await openRecorder(page);
  const unplug = () => page.evaluate(() => (window as unknown as { unplug: () => void }).unplug());
  await section.getByTestId('recorder-record-button').click();
  await expect(section.getByTestId('recorder-stop-button')).toBeVisible();
  await page.waitForTimeout(1500);
  await unplug();
  await expect(page.getByText('Recording stopped')).toBeVisible();
  await expect(section.getByTestId('recorder-record-button')).toBeVisible();
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(1);
  await expect(section.getByTestId('recorder-error')).toHaveCount(0);
  // The next recording works, and nothing is added a second time.
  await section.getByTestId('recorder-record-button').click();
  await page.waitForTimeout(1500);
  await section.getByTestId('recorder-stop-button').click();
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(2);
  await page.waitForTimeout(500);
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(2);
});

test('recorder panel: the scene waits for the microphone, and does not start without one @web', async ({ page }) => {
  test.setTimeout(60_000);
  await simulateMicrophone(page);
  await bootstrapWorkstation(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  await page.locator('label').filter({ has: page.getByTestId(`plugin-toggle-${RECORDER}`) }).click();
  await page.getByTestId('settings-done').click();
  let section = await openRecorder(page);
  await section.getByTestId('recorder-open-audio-settings').click();
  await page.getByTestId('web-microphone-select').selectOption('desk');
  await page.getByTestId('settings-done').click();
  section = await openRecorder(page);
  const playing = () => page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.getState().playing);
  /** The microphone is away, and takes so long to come back. */
  const away = (ms: number) => page.evaluate((after) => {
    const lab = window as unknown as { opensAfter: number; playedAtOpening?: boolean; unplug: () => void };
    lab.opensAfter = after;
    delete lab.playedAtOpening;
    lab.unplug();
  }, ms);
  // The panel's meter has it open.
  await expect.poll(() => page.evaluate(() => 'unplug' in window)).toBe(true);

  await away(3000);
  await section.getByTestId('recorder-record-button').click();
  await expect(section.getByTestId('recorder-error')).toHaveText(/^Recording did not work: The microphone was not open after a second\./);
  expect(await playing(), 'nothing plays').toBe(false);
  await expect.poll(() => page.evaluate(() => 'playedAtOpening' in window), { timeout: 10_000 }).toBe(true);
  expect(await playing(), 'nor when it comes after all').toBe(false);

  await away(700);
  await section.getByTestId('recorder-record-button').click();
  await expect(section.getByTestId('recorder-status')).toContainText('Recording');
  expect(await page.evaluate(() => (window as unknown as { playedAtOpening?: boolean }).playedAtOpening), 'the scene stood still until it was open').toBe(false);
  expect(await playing()).toBe(true);
  await expect(section.getByTestId('recorder-error')).toHaveCount(0);
  await page.waitForTimeout(1500);
  await section.getByTestId('recorder-stop-button').click();
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(1);
});

test('recorder panel: one Undo takes back all that one Stop placed, and Redo brings it back as it was @web', async ({ page }) => {
  test.setTimeout(90_000);
  await simulateMicrophone(page);
  await bootstrapWorkstation(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  await page.locator('label').filter({ has: page.getByTestId(`plugin-toggle-${RECORDER}`) }).click();
  await page.getByTestId('settings-done').click();
  let section = await openRecorder(page);
  await section.getByTestId('recorder-open-audio-settings').click();
  await page.getByTestId('web-microphone-select').selectOption('desk');
  await page.getByTestId('settings-done').click();
  type Api = { electronAPI: {
undo: { undo(): Promise<{ label?: string }>; redo(): Promise<{ label?: string }> };
    scene: { setBars(id: string, bars: number): Promise<unknown> };
    audioDevice: { setRecordingLatencyOffset(samples: number): Promise<unknown> };
    projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string } }> };
    pluginHost: { invoke(p: string, m: string, a: unknown[], s?: string): Promise<unknown> };
  } };
  await page.evaluate(async () => {
    const api = (window as unknown as Api).electronAPI;
    await api.scene.setBars((await api.projectBinding.getCurrentProject()).project.active_scene_id, 2);
    await api.audioDevice.setRecordingLatencyOffset(480);
  });
  const kept = () => page.evaluate(async (plugin) => {
    const { invoke } = (window as unknown as Api).electronAPI.pluginHost;
    const tracks = (await invoke(plugin, 'getPluginTracks', [])) as { id: string }[];
    return Promise.all(tracks.map(async ({ id }) => [id, ((await invoke(plugin, 'getTrackInfo', [id])) as { muted: boolean }).muted, await invoke(plugin, 'getAudioOffsetSamples', [id])]));
  }, RECORDER);
  const step = (way: 'undo' | 'redo') => page.evaluate(async (name) => (await (window as unknown as Api).electronAPI.undo[name]()).label, way);
  section = await openRecorder(page);
  await section.getByTestId('recorder-record-button').click();
  // Two passes and a part of the third: more than one take.
  await page.waitForTimeout(9500);
  await section.getByTestId('recorder-stop-button').click();
  await expect(section.getByTestId('recorder-record-button')).toBeVisible();
  await expect(section.getByTestId('recorder-take-row').nth(1)).toBeVisible();
  await page.waitForTimeout(1000);
  const takes = await kept();
  expect(takes.length).toBeGreaterThan(1);
  expect(takes.every(([, muted, offset]) => muted === true && Number(offset) < 0)).toBe(true);
  expect(await step('undo')).toBe('Record takes');
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(0);
  expect(await kept()).toEqual([]);
  expect(await step('undo')).toBe('Change scene bars');
  await step('redo');
  expect(await step('redo')).toBe('Record takes');
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(takes.length);
  expect(await kept()).toEqual(takes);

  // A take that cannot be placed leaves no step: the panel takes its empty track away again.
  const refused = await page.evaluate(async (plugin) => {
    const { invoke } = (window as unknown as Api).electronAPI.pluginHost;
    await invoke(plugin, 'startTrackRecording', []);
    await new Promise((resolve) => setTimeout(resolve, 700));
    const { finalChunkPath } = (await invoke(plugin, 'stopTrackRecording', [])) as { finalChunkPath: string };
    const name = finalChunkPath.split('/').at(-1)!;
    const files = await navigator.storage.getDirectory().catch(() => null);
    if (files) await (await files.getDirectoryHandle('sas-samples-v1')).removeEntry(`${name}.wav`);
    else {
      // A private window without files keeps them in a database.
      const open = indexedDB.open('sas-samples-v1');
      await new Promise((resolve, reject) => { open.onsuccess = resolve; open.onerror = () => reject(open.error); });
      const cleared = open.result.transaction('wav', 'readwrite');
      cleared.objectStore('wav').delete(name);
      await new Promise((resolve, reject) => { cleared.oncomplete = resolve; cleared.onabort = () => reject(cleared.error); });
      open.result.close();
    }
    const { id } = (await invoke(plugin, 'createTrack', [{ name: 'Take' }])) as { id: string };
    await invoke(plugin, 'setTrackMute', [id, true]);
    const answer = JSON.stringify(await invoke(plugin, 'writeAudioClip', [id, finalChunkPath]).catch((error: unknown) => ({ refused: String(error) })));
    await invoke(plugin, 'deleteTrack', [id]);
    return answer;
  }, RECORDER);
  expect(refused).toContain('not');
  expect(await kept()).toEqual(takes);
  expect(await step('undo')).toBe('Record takes');
});

test('recorder panel: takes recorded between loop markers are heard in the bars they were sung in, also when the markers move meanwhile @web', async ({ page }) => {
  test.setTimeout(90_000);
  await simulateMicrophone(page);
  await bootstrapWorkstation(page);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
  await page.locator('label').filter({ has: page.getByTestId(`plugin-toggle-${RECORDER}`) }).click();
  await page.getByTestId('settings-done').click();
  let section = await openRecorder(page);
  await section.getByTestId('recorder-open-audio-settings').click();
  await page.getByTestId('web-microphone-select').selectOption('desk');
  await page.getByTestId('settings-done').click();
  type Api = {
    __SAS_BROWSER_AUDIO__: { getState(): { positionBeats: number }; setMuted(muted: boolean): unknown; play(): Promise<unknown>; stop(): unknown };
    electronAPI: {
      scene: { setLoopRange(id: string, range: { startBar: number; endBar: number } | null): Promise<{ success: boolean }> };
      projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string } }> };
      pluginHost: { invoke(p: string, m: string, a?: unknown[]): Promise<unknown> };
    };
  };
  const markers = (range: { startBar: number; endBar: number } | null) => page.evaluate(async (range) => {
    const { scene, projectBinding } = (window as unknown as Api).electronAPI;
    return (await scene.setLoopRange((await projectBinding.getCurrentProject()).project.active_scene_id, range)).success;
  }, range);
  // The third bar of the scene.
  expect(await markers({ startBar: 2, endBar: 3 })).toBe(true);
  section = await openRecorder(page);
  await section.getByTestId('recorder-record-button').click();
  await expect(section.getByTestId('recorder-status')).toContainText('Recording');
  const finished = () => page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('sas-recording:'))
    .reduce((count, key) => count + (JSON.parse(localStorage.getItem(key)!) as { takes: unknown[] }).takes.length, 0));
  // Two seconds a bar. In the middle of the second pass the markers go to the second bar, and two more passes follow.
  await expect.poll(finished, { intervals: [50] }).toBe(1);
  await page.waitForTimeout(500);
  expect(await markers({ startBar: 1, endBar: 2 })).toBe(true);
  await expect.poll(finished, { intervals: [50] }).toBe(3);
  await page.waitForTimeout(700);
  await section.getByTestId('recorder-stop-button').click();
  await expect(section.getByTestId('recorder-take-row')).toHaveCount(4);
  await expect(section.getByTestId('recorder-error')).toHaveCount(0);
  expect(await markers(null)).toBe(true);
  // Each lies where its own pass began, not where the markers were at Stop: two in bar three, two in bar two.
  const places = await page.evaluate(async (plugin) => {
    const { invoke } = (window as unknown as Api).electronAPI.pluginHost;
    const tracks = (await invoke(plugin, 'getPluginTracks', [])) as { id: string }[];
    const { engineSampleRate: rate } = (await invoke(plugin, 'getRecordingTargetInfo')) as { engineSampleRate: number };
    const late = (await invoke(plugin, 'getRecordingLatencyOffsetSamples', [])) as number;
    return Promise.all(tracks.map(async ({ id }) => (((await invoke(plugin, 'getAudioOffsetSamples', [id])) as number) + late) / rate));
  }, RECORDER);
  expect(places).toEqual([4, 4, 2, 2]);
  /** The beats of the scene, played from end to end, in which this take alone is heard. */
  const hear = (take: number) => page.evaluate(async ({ plugin, take }) => {
    const { __SAS_BROWSER_AUDIO__: audio, electronAPI: { pluginHost } } = window as unknown as Api;
    const tracks = (await pluginHost.invoke(plugin, 'getPluginTracks', [])) as { id: string }[];
    audio.stop();
    for (const [i, { id }] of tracks.entries()) await pluginHost.invoke(plugin, 'setTrackMute', [id, i !== take]);
    audio.setMuted(false);
    await audio.play();
    await new Promise((resolve) => setTimeout(resolve, 600));
    const beats = { loud: [] as number[], all: [] as number[] };
    for (const end = performance.now() + 9000; performance.now() < end; await new Promise((resolve) => setTimeout(resolve, 25))) {
      const { positionBeats } = audio.getState();
      beats.all.push(positionBeats);
      if (((await pluginHost.invoke(plugin, 'getPanelBusLevels', [])) as { leftDb: number }).leftDb > -30) beats.loud.push(positionBeats);
    }
    return { from: Math.min(...beats.loud), to: Math.max(...beats.loud), count: beats.loud.length, end: Math.max(...beats.all) };
  }, { plugin: RECORDER, take });
  // The second and the third take are whole passes. The meter falls back slowly.
  for (const [take, beat] of [[1, 8], [2, 4]]) {
    const heard = await hear(take);
    expect(heard.end, 'the whole scene played').toBeGreaterThan(14);
    expect(heard.count).toBeGreaterThan(20);
    expect(heard.from).toBeGreaterThan(beat - 0.5);
    expect(heard.from).toBeLessThan(beat + 1);
    expect(heard.to).toBeGreaterThan(beat + 3);
    expect(heard.to).toBeLessThan(beat + 5.5);
  }
});
