/**
 * The Web mixer, measured: a fader, a mute or a solo is judged by the sound at the master, never by what the call
 * answers, and the meters by what they read while a track plays and after it stops.
 */
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { SLIDER_UNITY, sliderToDb } from '../../src/shared/utils/volume-conversion';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';
import { mockGeminiContract } from './helpers/studio-harness';
import { exerciseMixer } from '../flows/mixer';

const SYNTH = '@signalsandsorcery/synth-generator';
const BASS = '@signalsandsorcery/bass-generator';

type Level = { trackId: string; peakDb: number };
type Bus = { engaged: boolean; volume: number; muted: boolean; soloed: boolean };
type Lab = {
  electronAPI: {
    pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[], sceneId?: string | null) => Promise<unknown> };
    undo: { undo: () => Promise<{ success?: boolean; label?: string }>; canUndo: () => Promise<boolean> };
  };
  __SAS_BROWSER_AUDIO__: {
    play: () => Promise<{ success: boolean }>; stop: () => void; setMuted: (muted: boolean) => unknown;
    getLevels: () => { peakLeft: number; peakRight: number };
    getAudioContext?: () => AudioContext | null;
  };
};

/** One held note on a synth track and one on a bass track, looped for the whole scene, and the deck playing. */
async function twoPanels(page: Page): Promise<{ sceneId: string; synth: string; bass: string }> {
  await bootstrapWorkstation(page);
  return page.evaluate(async ([synthId, bassId]) => {
    const lab = window as unknown as Lab;
    const add = async (plugin: string, pitch: number) => {
      const track = (await lab.electronAPI.pluginHost.invoke(plugin, 'createTrack', [{ name: 'Tone', meta: { presetId: 'lead-bright-square' } }])) as { id: string; sceneId: string };
      const notes = Array.from({ length: 64 }, (_, i) => ({ pitch, velocity: 100, startBeat: i / 4, durationBeats: 0.25 }));
      await lab.electronAPI.pluginHost.invoke(plugin, 'writeMidiClip', [track.id, { notes }], track.sceneId);
      return track;
    };
    const synth = await add(synthId, 64);
    const bass = await add(bassId, 40);
    lab.__SAS_BROWSER_AUDIO__.setMuted(false);
    if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
    return { sceneId: synth.sceneId, synth: synth.id, bass: bass.id };
  }, [SYNTH, BASS] as const);
}

const call = (page: Page, plugin: string, method: string, ...args: unknown[]): Promise<unknown> =>
  page.evaluate(([p, m, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, m, a), [plugin, method, args] as const);

/** The loudest a panel's bus reads over about a second, after the change before it has settled. */
async function busPeak(page: Page, plugin: string, sceneId: string): Promise<number> {
  return page.evaluate(async ([p, scene]) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    await new Promise((resolve) => setTimeout(resolve, 400));
    let peak = -120;
    for (let i = 0; i < 25; i += 1) {
      const levels = (await invoke(p, 'getPanelBusLevels', [scene])) as { leftDb: number; rightDb: number };
      peak = Math.max(peak, levels.leftDb, levels.rightDb);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return peak;
  }, [plugin, sceneId] as const);
}

async function trackPeak(page: Page, plugin: string, trackId: string): Promise<number> {
  return page.evaluate(async ([p, id]) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    await new Promise((resolve) => setTimeout(resolve, 400));
    let peak = -120;
    for (let i = 0; i < 30; i += 1) {
      const row = ((await invoke(p, 'getTrackLevels', [])) as Level[]).find((level) => level.trackId === id);
      if (!row) throw new Error('The track has no meter');
      peak = Math.max(peak, row.peakDb);
      await new Promise((resolve) => setTimeout(resolve, 33));
    }
    return peak;
  }, [plugin, trackId] as const);
}

test('mixer: track and bus meters read the sound, and fall when it stops @web', async ({ page }) => {
  const { sceneId, synth, bass } = await twoPanels(page);
  for (const [plugin, id] of [[SYNTH, synth], [BASS, bass]] as const) {
    expect(await trackPeak(page, plugin, id)).toBeGreaterThan(-50);
    expect(await busPeak(page, plugin, sceneId)).toBeGreaterThan(-50);
  }
  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.stop());
  expect(await trackPeak(page, SYNTH, synth)).toBe(-120);
  expect(await busPeak(page, SYNTH, sceneId)).toBe(-120);
});

test('mixer: a panel fader moved down 12 dB is 12 dB less sound, saved and undone as one step @web', async ({ page }) => {
  const { sceneId } = await twoPanels(page);
  const before = await busPeak(page, SYNTH, sceneId);
  const other = await busPeak(page, BASS, sceneId);
  // One pull of the fader sends every value on the way.
  for (const db of [-3, -6, -9, -12]) await call(page, SYNTH, 'setPanelBusVolume', sceneId, db);
  expect(Math.abs(before - (await busPeak(page, SYNTH, sceneId)) - 12)).toBeLessThan(1.5);
  expect(Math.abs(other - (await busPeak(page, BASS, sceneId)))).toBeLessThan(1.5);
  expect(await call(page, SYNTH, 'getPanelBusState', sceneId)).toMatchObject({ engaged: true, volume: -12 });

  const undone = await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo());
  expect(undone).toMatchObject({ success: true, label: 'Change panel volume' });
  expect(await call(page, SYNTH, 'getPanelBusState', sceneId)).toMatchObject({ volume: 0 });
  expect(Math.abs(before - (await busPeak(page, SYNTH, sceneId)))).toBeLessThan(1.5);
});

test('mixer: a track fader plays the level its label shows, up to +6 dB, and silence at the bottom @web', async ({ page }) => {
  const { sceneId, synth } = await twoPanels(page);
  await call(page, SYNTH, 'setTrackVolume', synth, SLIDER_UNITY);
  const unity = await busPeak(page, SYNTH, sceneId);
  for (const slider of [1, 0.5, 0.2]) {
    await call(page, SYNTH, 'setTrackVolume', synth, slider);
    expect(Math.abs((await busPeak(page, SYNTH, sceneId)) - unity - sliderToDb(slider)), `the slider at ${slider}`).toBeLessThan(1.5);
  }
  await call(page, SYNTH, 'setTrackVolume', synth, 0);
  // Silent but for the tail of a note that was already ringing in the development synth.
  expect(await busPeak(page, SYNTH, sceneId)).toBeLessThan(-60);
});

test('mixer: a track panned to one side is silent on the other, and even again in the middle @web', async ({ page }) => {
  const { sceneId, synth } = await twoPanels(page);
  /** The loudest each side of the panel's bus reads over about a second. */
  const sides = () => page.evaluate(async ([p, scene]) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    await new Promise((resolve) => setTimeout(resolve, 700));
    const peak = { left: -120, right: -120 };
    for (let i = 0; i < 25; i += 1) {
      const levels = (await invoke(p, 'getPanelBusLevels', [scene])) as { leftDb: number; rightDb: number };
      peak.left = Math.max(peak.left, levels.leftDb);
      peak.right = Math.max(peak.right, levels.rightDb);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return peak;
  }, [SYNTH, sceneId] as const);
  await call(page, SYNTH, 'setTrackPan', synth, -1);
  const left = await sides();
  expect(left.left).toBeGreaterThan(-50);
  expect(left.right).toBeLessThan(left.left - 40);
  await call(page, SYNTH, 'setTrackPan', synth, 1);
  const right = await sides();
  expect(right.right).toBeGreaterThan(-50);
  expect(right.left).toBeLessThan(right.right - 40);
  await call(page, SYNTH, 'setTrackPan', synth, 0);
  const middle = await sides();
  expect(middle.left).toBeGreaterThan(-50);
  expect(Math.abs(middle.left - middle.right)).toBeLessThan(1);
});

test('mixer: muting a panel is silence, soloing one silences the other @web', async ({ page }) => {
  const { sceneId } = await twoPanels(page);
  await call(page, SYNTH, 'setPanelBusMute', sceneId, true);
  expect(await busPeak(page, SYNTH, sceneId)).toBe(-120);
  expect(await busPeak(page, BASS, sceneId)).toBeGreaterThan(-50);
  await call(page, SYNTH, 'setPanelBusMute', sceneId, false);
  expect(await busPeak(page, SYNTH, sceneId)).toBeGreaterThan(-50);
  await call(page, SYNTH, 'setPanelBusSolo', sceneId, true);
  expect(await busPeak(page, BASS, sceneId)).toBe(-120);
  expect(await busPeak(page, SYNTH, sceneId)).toBeGreaterThan(-50);
});

test('mixer: the panel strip survives a reload and offers only what works @web', async ({ page }) => {
  const { sceneId } = await twoPanels(page);
  await call(page, SYNTH, 'setPanelBusVolume', sceneId, -9);
  await call(page, SYNTH, 'setPanelBusMute', sceneId, true);
  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  const bus = (await call(page, SYNTH, 'getPanelBusState', sceneId)) as Bus;
  expect(bus).toMatchObject({ volume: -9, muted: true, soloed: false });
  for (const [method, ...args] of [['splitStems', 'any-track'], ['readTrackOnsets', 'any-track']] as const) {
    expect(await call(page, SYNTH, method, ...args), method).toMatchObject({ success: false, unsupported: true });
  }
});

test('mixer: the faders, buttons and meters on the page act on the sound @web', async ({ page }) => {
  test.setTimeout(180_000);
  await mockGeminiContract(page);
  const { sceneId } = await twoPanels(page);
  await page.getByTestId('contract-description-input').fill('4 bars minor funk 120 bpm');
  await page.getByTestId('contract-description-submit').click();
  await expect(page.getByTestId('chord-display')).toBeVisible();
  const synths = page.getByTestId('accordion-section-synths');
  const header = synths.locator('[aria-expanded]').first();
  if ((await header.getAttribute('aria-expanded')) === 'false') await header.click();
  const strip = synths.getByTestId('panel-master-strip');
  await expect(strip).toBeVisible();
  await page.evaluate(async () => {
    const audio = (window as unknown as Lab).__SAS_BROWSER_AUDIO__;
    audio.stop();
    audio.setMuted(false);
    await audio.play();
  });

  // Every meter on the page lights while the track plays.
  // The cover over the unlit part starts where the light ends.
  const lit = (meter: Locator) => meter.getByTestId(/-segments$/).first().locator('xpath=preceding-sibling::div[1]');
  for (const meter of [strip.getByTestId('bus-meter-left'), synths.getByTestId('sdk-track-meter').first()]) {
    await expect(meter).toBeVisible();
    await expect(lit(meter)).not.toHaveCSS('left', '0px');
  }

  await call(page, BASS, 'setPanelBusVolume', sceneId, -12); // the flow asks for a bass quieter than the synth
  await page.evaluate(() => (window as unknown as Lab).__SAS_BROWSER_AUDIO__.stop());
  await exerciseMixer(page, {
    compose: async () => ({ sceneId }),
    master: () => page.evaluate(() => {
      const { peakLeft, peakRight } = (window as unknown as Lab).__SAS_BROWSER_AUDIO__.getLevels();
      return 20 * Math.log10(Math.max(peakLeft, peakRight, 1e-6));
    }),
    undo: () => page.evaluate(async () => (await (window as unknown as Lab).electronAPI.undo.undo()).label),
  });
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
});

test('mixer: Anchor Mix moves every fader so that the anchor peaks at the target, as one Undo step @web', async ({ page }) => {
  const { sceneId, synth, bass } = await twoPanels(page);
  await call(page, BASS, 'setTrackVolume', bass, 0.5);
  const before = { synth: await trackPeak(page, SYNTH, synth), bass: await trackPeak(page, BASS, bass) };
  // Down a known distance, whatever this build's synth peaks at; the dialog goes no lower than -24.
  const target = Math.max(-24, Math.round(before.synth - 9));
  expect(before.synth - target, 'far enough to hear').toBeGreaterThan(3);
  await page.getByTestId('anchor-mix-btn').click();
  await page.getByTestId('anchor-mix-modal-anchor-select').selectOption(synth);
  await page.getByTestId('anchor-mix-modal-target-custom').fill(String(target));
  await page.getByTestId('anchor-mix-modal-target-custom').blur();
  await expect(page.getByTestId('anchor-mix-modal-preview-row')).toHaveCount(2);
  await page.getByTestId('anchor-mix-modal-apply-btn').click();
  await expect(page.getByTestId('anchor-mix-modal')).toHaveCount(0);

  const after = { synth: await trackPeak(page, SYNTH, synth), bass: await trackPeak(page, BASS, bass) };
  expect(Math.abs(after.synth - target), 'the anchor peaks at the target').toBeLessThan(1.5);
  expect(Math.abs((before.synth - after.synth) - (before.bass - after.bass)), 'the balance is kept').toBeLessThan(1.5);
  expect(await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo())).toMatchObject({ success: true, label: 'Anchor mix' });
  expect(Math.abs((await trackPeak(page, SYNTH, synth)) - before.synth)).toBeLessThan(1.5);
  expect(Math.abs((await trackPeak(page, BASS, bass)) - before.bass)).toBeLessThan(1.5);
  expect(await busPeak(page, SYNTH, sceneId)).toBeGreaterThan(-50);
});
