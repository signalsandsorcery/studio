import { expect, type Locator, type Page } from '@playwright/test';
import { SYNTH, openPanel, standsStill } from './studio-page';

/** How one host makes the sound and listens to it. */
export interface MixerHost {
  /** A described scene (one without a description opens its Contract section) whose Synths panel plays one steady tone and whose Bass panel plays a quieter one. */
  compose(): Promise<{ sceneId: string }>;
  /** What the master output reads now, in dB; silence is -100 or less. */
  master(): Promise<number>;
  /** Undo one step; answers what the step is called. */
  undo(): Promise<string | undefined>;
}

const SILENCE = -90;

/** A bar at the tempo of the scene, 120. */
const BAR_MS = 2000;

/** The loudness of a bar, in dB: its average, or for a steady tone the reading in the middle. A host's meter is emptied by whoever reads it, so a reading that finds it empty takes the one before. */
async function barLevel(page: Page, host: Pick<MixerHost, 'master'>, steady: boolean): Promise<number> {
  let [last, sum, count] = [-Infinity, 0, 0];
  const readings: number[] = [];
  for (const until = Date.now() + BAR_MS; Date.now() < until; await page.waitForTimeout(40)) {
    const now = await host.master();
    readings.push(Math.max(now, last));
    sum += 10 ** (Math.max(now, last) / 10);
    count += 1;
    last = now;
  }
  return steady ? readings.sort((a, b) => a - b)[count >> 1]! : 10 * Math.log10(sum / count);
}

/**
 * How loud the master is once it has settled: the average of a whole bar, because the loudest single reading depends on
 * which moments of the sound were read. A meter falls slowly after a change, and not at the same speed on both hosts, so
 * listen until two bars in a row agree.
 *
 * `steady`: one tone that plays all the time. The short gap where the scene begins again falls into some bars and not
 * into others and pulls their average down by up to half a dB; the reading in the middle of the bar does not hear it.
 */
export async function heard(page: Page, host: Pick<MixerHost, 'master'>, { steady = false } = {}): Promise<number> {
  await page.waitForTimeout(1000); // the change itself is on its way
  const bars: number[] = [];
  while (bars.length < 8) {
    const level = await barLevel(page, host, steady);
    const last = bars.at(-1) ?? Infinity;
    if (Math.abs(level - last) < (steady ? 0.1 : 0.5) || (level < SILENCE && last < SILENCE)) return level;
    bars.push(level);
  }
  throw new Error(`The level at the master does not settle; the average of each bar, in dB: ${bars.map(b => b.toFixed(1)).join(', ')}`);
}

/** Pull a slider with the hand to a fraction of its travel. */
export async function pull(page: Page, slider: Locator, to: number): Promise<void> {
  await slider.scrollIntoViewIfNeeded();
  await standsStill(slider);
  const box = await slider.boundingBox();
  if (!box) throw new Error('The slider is not on the page');
  const [value, min, max] = [await slider.inputValue(), await slider.getAttribute('min'), await slider.getAttribute('max')].map(v => Number(v ?? 0));
  const y = box.y + box.height / 2;
  // At either end the thumb's middle would be on the slider's edge, and a press there is beside it.
  const from = Math.min(box.width - 2, Math.max(2, box.width * ((value - min) / ((max || 1) - min))));
  await page.mouse.move(box.x + from, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * to, y, { steps: 6 });
  await page.mouse.up();
}

type Bus = { volume: number; muted: boolean; soloed: boolean };
const bus = (page: Page, sceneId: string) => page.evaluate(([plugin, scene]) =>
  (window as unknown as { electronAPI: { pluginHost: { invoke(p: string, m: string, a: unknown[], s: string): Promise<unknown> } } })
    .electronAPI.pluginHost.invoke(plugin, 'getPanelBusState', [scene], scene), [SYNTH, sceneId] as const) as Promise<Bus>;

/**
 * The volume controls a musician sees, each judged by the level at the master output and never by the value it shows:
 * a track's slider, a panel's Solo, fader and Mute, and the scene's fader. One Undo gives the sound of each fader back.
 */
export async function exerciseMixer(page: Page, host: MixerHost): Promise<void> {
  const { sceneId } = await host.compose();
  page.setDefaultTimeout(15_000); // a control out of reach fails here, not at the end of the test
  const panel = page.getByTestId('accordion-section-synths');
  const strip = panel.getByTestId('panel-master-strip');
  await page.getByTestId('deck-play-button').first().click();
  await expect.poll(host.master, { message: 'the scene is heard', timeout: 15_000 }).toBeGreaterThan(-40);
  await openPanel(page, 'synths');
  await expect(strip).toBeVisible();

  const same = async (what: string, level: number) => expect(Math.abs(level - await heard(page, host)), what).toBeLessThan(1.5);

  // Two tones at once beat, so their level never rests, and the bass would hide the last of a pull: the synth plays alone.
  await strip.getByTestId('bus-solo-button').click();
  const alone = await heard(page, host);
  expect(alone, 'the synth is heard alone').toBeGreaterThan(-40);

  await pull(page, panel.getByTestId('sdk-track-row').first().locator('[title^="Volume:"] input[type=range]'), 0.25);
  expect(alone - await heard(page, host), 'the track slider turns the sound down').toBeGreaterThan(6);
  expect(await host.undo()).toBe('Change track volume');
  await same('one Undo gives the track its level back', alone);

  await pull(page, strip.locator('input[type=range]').first(), 0.4);
  const turned = await heard(page, host);
  const down = (await bus(page, sceneId)).volume;
  expect(down, 'the panel fader moved').toBeLessThan(-6);
  expect(Math.abs(alone + down - turned), `the panel fader says ${down} dB, the sound went from ${alone} to ${turned} dB`).toBeLessThan(1.5);
  expect(await host.undo()).toBe('Change panel volume');
  await same('one Undo gives the panel its level back', alone);

  const scenes = page.getByTestId('accordion-header-scenes');
  if ((await scenes.getAttribute('aria-expanded')) === 'false') await scenes.click();
  const card = page.locator(`[data-testid="vertical-scene-nav-scene"][data-scene-id="${sceneId}"]`);
  const level = card.getByTestId('vertical-scene-nav-level');
  await pull(page, level.locator('input[type=range]'), 0.4);
  const said = Number.parseFloat((await level.getByTestId('vertical-scene-nav-level-value').innerText()).replace('−', '-'));
  expect(said, 'the scene fader moved').toBeLessThan(-6);
  await same('the scene fader turns the sound down by what it says', alone + said);
  expect(await host.undo()).toBe('Change scene level');
  await same('one Undo gives the scene its level back', alone);

  await openPanel(page, 'synths'); // opening Scenes closed it
  await strip.getByTestId('bus-mute-button').click();
  expect(await heard(page, host), 'the panel mute with the panel soloed is silence').toBeLessThan(SILENCE);
  await strip.getByTestId('bus-solo-button').click();
  await expect.poll(host.master, { message: 'Solo off: the bass is heard again', timeout: 15_000 }).toBeGreaterThan(-60);
  expect(alone - await heard(page, host), 'and the synth is still muted').toBeGreaterThan(6);
  await strip.getByTestId('bus-mute-button').click();
  await expect.poll(host.master, { message: 'Mute off: the synth is heard again', timeout: 15_000 }).toBeGreaterThan(alone - 1.5);

  await page.getByTestId('deck-play-button').first().click();
  await expect.poll(host.master, { message: 'Stop is silence', timeout: 15_000 }).toBeLessThan(SILENCE);
}
