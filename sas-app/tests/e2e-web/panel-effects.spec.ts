/**
 * Effects on a panel's bus, measured: each one is judged by what the panel's meter reads, before and after, and by what
 * the project still holds after a reload.
 */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { projectCommand } from '../flows/project-menu';
import { panelFxLatency } from '../../src/renderer/services/browserPanelFx';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { still } from './helpers/studio-harness';

const SYNTH = '@signalsandsorcery/synth-generator';
type Fx = { index: number; pluginId: string; name: string; enabled: boolean };
type Lab = {
  electronAPI: {
    pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[]) => Promise<unknown> };
    undo: { undo: () => Promise<unknown>; redo: () => Promise<unknown> };
  };
  __SAS_BROWSER_AUDIO__: { play: () => Promise<{ success: boolean }>; setMuted: (muted: boolean) => unknown };
};

const call = (page: Page, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([p, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, m, a), [SYNTH, method, args] as const);
const step = (page: Page, way: 'undo' | 'redo'): Promise<unknown> =>
  page.evaluate((w) => (window as unknown as Lab).electronAPI.undo[w](), way);
const chain = async (page: Page, sceneId: string): Promise<string[]> =>
  ((await call(page, 'getPanelBusState', sceneId)) as { fx: Fx[] }).fx.map((fx) => `${fx.pluginId}${fx.enabled ? '' : ' off'}`);

/** One low note, `beats` long, at the start of every beat, looped, and the deck playing. */
async function bassPlaying(page: Page, beats: number): Promise<string> {
  await bootstrapWorkstation(page);
  return page.evaluate(async ([plugin, length]) => {
    const lab = window as unknown as Lab;
    const { invoke } = lab.electronAPI.pluginHost;
    const track = (await invoke(plugin, 'createTrack', [{ name: 'Low', meta: { presetId: 'bass-funky-pluck' } }])) as { id: string; sceneId: string };
    const notes = Array.from({ length: 16 }, (_, i) => ({ pitch: 28, velocity: 110, startBeat: i, durationBeats: length }));
    await invoke(plugin, 'writeMidiClip', [track.id, { notes }]);
    lab.__SAS_BROWSER_AUDIO__.setMuted(false);
    if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
    return track.sceneId;
  }, [SYNTH, beats] as const);
}

/** What the panel's meter read over 1.5 seconds, once the change before it has settled, in dB from low to high. */
const readings = (page: Page, sceneId: string): Promise<number[]> => page.evaluate(async ([plugin, scene]) => {
  const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
  await new Promise((resolve) => setTimeout(resolve, 500));
  const seen: number[] = [];
  for (let i = 0; i < 40; i += 1) {
    const { leftDb, rightDb } = (await invoke(plugin, 'getPanelBusLevels', [scene])) as { leftDb: number; rightDb: number };
    seen.push(Math.max(leftDb, rightDb));
    await new Promise((resolve) => setTimeout(resolve, 37));
  }
  return seen.sort((a, b) => a - b);
}, [SYNTH, sceneId] as const);
const loudest = async (page: Page, sceneId: string): Promise<number> => (await readings(page, sceneId))[39];

test('panel effects: an EQ added and turned on the page is heard, switches off, undoes and is saved @web', async ({ page }) => {
  const sceneId = await bassPlaying(page, 1);
  // Twice what two readings of the same sound may differ by, below. How much of a bass is low depends on its sound.
  const heard = 3;
  const plain = await loudest(page, sceneId);
  expect(plain).toBeGreaterThan(-50);

  const header = page.locator('[data-testid^="accordion-header-"]', { hasText: 'Synths' });
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
  const bus = page.locator('[data-testid^="accordion-section-"]', { has: header }).getByTestId('panel-master-strip');
  await still(bus.getByTestId('bus-fx-add-button'));
  await bus.getByTestId('bus-fx-add-button').click();
  await bus.getByTestId('bus-fx-pick-web-equalizer').click();
  await expect.poll(() => chain(page, sceneId)).toEqual(['web-equalizer']);
  await bus.getByTestId('bus-fx-edit-0').click();
  const editor = page.getByTestId('web-fx-editor');
  const low = editor.getByRole('slider', { name: 'Low', exact: true });
  await low.focus();
  await low.press('Home');
  await expect(editor).toContainText('-24 dB');
  const cut = await loudest(page, sceneId);
  expect(cut).toBeLessThan(plain - heard);

  await bus.getByTestId('bus-fx-toggle-0').click();
  await expect.poll(() => chain(page, sceneId)).toEqual(['web-equalizer off']);
  expect(Math.abs((await loudest(page, sceneId)) - plain)).toBeLessThan(1.5);

  await step(page, 'undo');
  expect(await chain(page, sceneId)).toEqual(['web-equalizer']);
  expect(await loudest(page, sceneId)).toBeLessThan(plain - heard);
  // The knob's own step: the open editor follows it.
  await step(page, 'undo');
  await expect(editor).toContainText('0 dB');
  await expect(low).toHaveValue('0');
  expect(Math.abs((await loudest(page, sceneId)) - plain)).toBeLessThan(1.5);
  await step(page, 'redo');
  await expect(low).toHaveValue('-24');

  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  expect(await chain(page, sceneId)).toEqual(['web-equalizer']);
  await call(page, 'showPanelBusFxEditor', sceneId, 0);
  await expect(page.getByTestId('web-fx-editor').getByRole('slider', { name: 'Low', exact: true })).toHaveValue('-24');
});

test('panel effects: a reverb sounds on after the notes, and removing it stops that @web', async ({ page }) => {
  const sceneId = await bassPlaying(page, 0.1);
  const quiet = (seen: number[]): number => seen[8];
  // Looking again for effects gives the same ones: a browser installs none.
  const offered = (await call(page, 'rescanAvailableFx')) as { pluginId: string }[];
  expect(offered.map((fx) => fx.pluginId).sort()).toEqual([
    'web-chorus', 'web-compressor-2', 'web-delay', 'web-drive', 'web-equalizer', 'web-filter', 'web-limiter-2', 'web-reverb-2', 'web-tremolo',
  ]);
  const dry = quiet(await readings(page, sceneId));
  expect(await call(page, 'loadPanelBusFx', sceneId, 'web-reverb-2')).toMatchObject({ index: 0, name: 'Reverb', enabled: true });
  const wet = quiet(await readings(page, sceneId));
  expect(wet).toBeGreaterThan(dry + 12);
  await call(page, 'removePanelBusFx', sceneId, 0);
  await page.waitForTimeout(1500);
  expect(quiet(await readings(page, sceneId))).toBeLessThan(wet - 12);
});

test('panel effects: they move, refuse what is not there, and go when the panel lets go of its bus @web', async ({ page }) => {
  const sceneId = await bassPlaying(page, 1);
  for (const id of ['web-eq-3band', 'web-reverb', 'web-limiter']) await call(page, 'loadPanelBusFx', sceneId, id);
  await call(page, 'movePanelBusFx', sceneId, 2, 0);
  expect(await chain(page, sceneId)).toEqual(['web-limiter', 'web-eq-3band', 'web-reverb']);
  const before = await chain(page, sceneId);
  for (const [method, ...args] of [['removePanelBusFx', 7], ['movePanelBusFx', 0, 9], ['setPanelBusFxEnabled', 3, false],
    ['showPanelBusFxEditor', 5], ['loadPanelBusFx', 'some-vst']] as const) {
    expect(JSON.stringify(await call(page, method, sceneId, ...args)), method).toMatch(/NO_FX|PLUGIN_NOT_FOUND/);
  }
  expect(await chain(page, sceneId)).toEqual(before);
  await call(page, 'disengagePanelBus', sceneId);
  expect(await chain(page, sceneId)).toEqual([]);
  await step(page, 'undo');
  expect(await chain(page, sceneId)).toEqual(before);
});

test("panel effects: a track's own effects are heard, copied with the track, undone and saved @web", async ({ page }) => {
  const sceneId = await bassPlaying(page, 0.1);
  const [track] = (await call(page, 'getPluginTracks')) as { id: string; dbId: string }[];
  const own = async (id: string): Promise<string[]> => ((await call(page, 'getTrackExternalFx', id)) as Fx[])
    .map((fx) => `${fx.pluginId}${fx.enabled ? '' : ' off'}`);
  const quiet = async (): Promise<number> => (await readings(page, sceneId))[8];
  const dry = await quiet();
  expect(await call(page, 'loadTrackExternalFx', track.id, 'web-reverb')).toMatchObject({ index: 0, name: 'Reverb (older)' });
  expect(await quiet()).toBeGreaterThan(dry + 12);
  await call(page, 'setTrackExternalFxEnabled', track.id, 0, false);
  await page.waitForTimeout(1500);
  expect(await quiet()).toBeLessThan(dry + 6);
  await step(page, 'undo');
  expect(await own(track.id)).toEqual(['web-reverb']);

  await call(page, 'loadTrackExternalFx', track.id, 'web-limiter');
  await call(page, 'moveTrackExternalFx', track.id, 1, 0);
  expect(await own(track.id)).toEqual(['web-limiter', 'web-reverb']);
  await call(page, 'removeTrackExternalFx', track.id, 0);
  expect(await own(track.id)).toEqual(['web-reverb']);
  await call(page, 'showTrackExternalFxEditor', track.id, 0);
  const mix = page.getByTestId('web-fx-editor').getByRole('slider', { name: 'Mix' });
  await mix.focus();
  await mix.press('End');
  await expect(mix).toHaveValue('1');

  const other = (await call(page, 'createTrack', { name: 'Other', meta: { presetId: 'bass-funky-pluck' } })) as { id: string };
  expect(await call(page, 'copyTrackFxFrom', other.id, track.dbId)).toEqual({ builtIn: [], externalCopied: 1, externalMissing: [] });
  expect(await call(page, 'copyTrackFxFrom', other.id, 'nobody')).toEqual({ builtIn: [], externalCopied: 0, externalMissing: [] });
  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  expect(await own(track.id)).toEqual(['web-reverb']);
  // The page has just been loaded: asked before it listens, it shows nothing.
  await expect(async () => {
    await call(page, 'showTrackExternalFxEditor', other.id, 0);
    await expect(page.getByTestId('web-fx-editor').getByRole('slider', { name: 'Mix' })).toHaveValue('1', { timeout: 2000 });
  }).toPass({ timeout: 20_000 });
});

test("panel effects: a note heard as it is drawn goes through its track's effects @web", async ({ page }) => {
  const sceneId = await bassPlaying(page, 1);
  await page.evaluate(() => (window as unknown as { __SAS_BROWSER_AUDIO__: { stop: () => void } }).__SAS_BROWSER_AUDIO__.stop());
  const [track] = (await call(page, 'getPluginTracks')) as { id: string }[];
  const drawn = (): Promise<number> => page.evaluate(async ([plugin, scene, id]) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await invoke(plugin, 'auditionNote', [id, 28, 110, 500]);
    // The held part of the note, after its attack.
    await new Promise((resolve) => setTimeout(resolve, 380));
    const { leftDb, rightDb } = (await invoke(plugin, 'getPanelBusLevels', [scene])) as { leftDb: number; rightDb: number };
    await new Promise((resolve) => setTimeout(resolve, 60));
    const later = (await invoke(plugin, 'getPanelBusLevels', [scene])) as { leftDb: number; rightDb: number };
    return Math.max(leftDb, rightDb, later.leftDb, later.rightDb);
  }, [SYNTH, sceneId, track.id] as const);
  const plain = await drawn();
  expect(plain).toBeGreaterThan(-50);
  await call(page, 'loadTrackExternalFx', track.id, 'web-eq-3band');
  await call(page, 'showTrackExternalFxEditor', track.id, 0);
  for (const band of ['Low', 'Mid', 'High']) {
    const knob = page.getByTestId('web-fx-editor').getByRole('slider', { name: band });
    await knob.focus();
    await knob.press('Home');
  }
  expect(await drawn()).toBeLessThan(plain - 6);
});

test('panel effects: this browser delays a compressor by exactly what the other panels wait @web', async ({ page }) => {
  await page.goto('about:blank');
  for (const rate of [44100, 48000]) {
    const frames = await page.evaluate(async (sampleRate) => {
      const ctx = new OfflineAudioContext(1, 4096, sampleRate);
      const source = ctx.createBufferSource();
      source.buffer = ctx.createBuffer(1, 1, sampleRate);
      source.buffer.getChannelData(0)[0] = 0.01;
      source.connect(ctx.createDynamicsCompressor()).connect(ctx.destination);
      source.start();
      return (await ctx.startRendering()).getChannelData(0).findIndex((sample) => Math.abs(sample) > 0.001);
    }, rate);
    const waits = panelFxLatency([{ pluginId: 'web-compressor', enabled: true, params: {} }], rate) * rate;
    expect(frames, `${rate} Hz`).toBe(Math.round(waits));
  }
});

test('panel effects: a song saved to a file and opened again sounds the same @web', async ({ page }) => {
  const sceneId = await bassPlaying(page, 1);
  const plain = await loudest(page, sceneId);
  const trackOf = async (): Promise<string> => ((await call(page, 'getPluginTracks')) as { id: string }[])[0].id;
  await call(page, 'loadPanelBusFx', sceneId, 'web-eq-3band');
  await call(page, 'loadTrackExternalFx', await trackOf(), 'web-eq-3band');
  // Two cuts of all three bands, one on the panel and one on its track, so that losing either is heard at once.
  const cutAll = async (): Promise<number> => {
    for (const name of ['Low', 'Mid', 'High']) {
      const band = page.getByTestId('web-fx-editor').getByRole('slider', { name });
      await expect(band).toHaveValue('0');
      await band.focus();
      await band.press('Home');
      await expect(band).toHaveValue('-24');
    }
    return loudest(page, sceneId);
  };
  await call(page, 'showPanelBusFxEditor', sceneId, 0);
  const once = await cutAll();
  expect(once).toBeLessThan(plain - 8);
  await call(page, 'showTrackExternalFxEditor', await trackOf(), 0);
  const cut = await cutAll();
  expect(cut).toBeLessThan(once - 8);

  // project-files.spec.ts has the real dialog and download. Here the page keeps the file it makes.
  await page.evaluate(() => {
    const make = URL.createObjectURL.bind(URL);
    window.prompt = () => 'With effects';
    URL.createObjectURL = (made: Blob | MediaSource) => {
      if (made instanceof Blob && made.type === 'application/vnd.sasplay') (window as unknown as { savedSong: Blob }).savedSong = made;
      return make(made);
    };
  });
  await projectCommand(page, 'Save As...');
  await page.waitForFunction(() => 'savedSong' in window);
  const buffer = Buffer.from(await page.evaluate(async () =>
    Array.from(new Uint8Array(await (window as unknown as { savedSong: Blob }).savedSong.arrayBuffer()))));
  // The open song loses its effects, so what sounds next can only come from the file.
  await call(page, 'removePanelBusFx', sceneId, 0);
  await call(page, 'removeTrackExternalFx', await trackOf(), 0);
  expect(await chain(page, sceneId)).toEqual([]);
  const choose = page.waitForEvent('filechooser').then((dialog) => dialog.setFiles({ name: 'song.sasplay', mimeType: 'application/zip', buffer }));
  await Promise.all([choose, projectCommand(page, 'Open...')]);
  await expect.poll(() => chain(page, sceneId)).toEqual(['web-eq-3band']);
  expect(await call(page, 'getTrackExternalFx', await trackOf())).toMatchObject([{ pluginId: 'web-eq-3band', enabled: true }]);
  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.play());
  expect(Math.abs((await loudest(page, sceneId)) - cut)).toBeLessThan(1.5);
});

test('panel effects: one of a newer version is named, not heard, and still in the song after more work and two reloads @web', async ({ page }) => {
  const sceneId = await bassPlaying(page, 1);
  const plain = await loudest(page, sceneId);
  await call(page, 'loadPanelBusFx', sceneId, 'web-eq-3band');
  await call(page, 'setPanelBusFxParam', sceneId, 0, 0, -24);
  expect(await loudest(page, sceneId)).toBeLessThan(plain - 3);

  // The song as a newer version would have left it, before this one reads it.
  await page.addInitScript(() => {
    if (sessionStorage.getItem('newer')) return;
    sessionStorage.setItem('newer', 'yes');
    for (const [key, value] of Object.entries(localStorage) as [string, string][]) localStorage.setItem(key, value.replaceAll('web-eq-3band', 'web-of-tomorrow'));
  });
  const reload = async (): Promise<void> => {
    await page.reload();
    await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  };
  /** Its settings, as the browser holds them. */
  const settings = (): Promise<string[]> => page.evaluate(() => (Object.values(localStorage) as string[])
    .flatMap((value) => [...value.replaceAll('\\', '').matchAll(/web-of-tomorrow"[^}]*"params":(\{[^}]*\})/g)].map(([, params]) => params)));
  await reload();
  expect(await chain(page, sceneId)).toEqual(['web-of-tomorrow']);
  expect((await settings())[0]).toContain('-24');

  const header = page.locator('[data-testid^="accordion-header-"]', { hasText: 'Synths' });
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
  const bus = page.locator('[data-testid^="accordion-section-"]', { has: header }).getByTestId('panel-master-strip');
  await expect(bus.getByText('web-of-tomorrow (not available in this version)')).toBeVisible();
  await still(bus.getByTestId('bus-fx-edit-0'));
  await bus.getByTestId('bus-fx-edit-0').click();
  const editor = page.getByTestId('web-fx-editor');
  await expect(editor.getByTestId('web-fx-not-available')).toContainText('It stays in the song with its settings.');
  await expect(editor.getByRole('slider')).toHaveCount(0);
  await editor.getByRole('button', { name: 'Close' }).click();

  await page.evaluate(async () => {
    const audio = (window as unknown as Lab).__SAS_BROWSER_AUDIO__;
    audio.setMuted(false);
    if (!(await audio.play()).success) throw new Error('Play refused');
  });
  expect(Math.abs((await loudest(page, sceneId)) - plain)).toBeLessThan(1.5);

  // More work on the same bus is stored with it.
  await call(page, 'loadPanelBusFx', sceneId, 'web-limiter');
  await bus.getByTestId('bus-fx-toggle-0').click();
  await expect.poll(() => chain(page, sceneId)).toEqual(['web-of-tomorrow off', 'web-limiter']);
  await reload();
  expect(await chain(page, sceneId)).toEqual(['web-of-tomorrow off', 'web-limiter']);
  expect((await settings())[0]).toContain('-24');
});
