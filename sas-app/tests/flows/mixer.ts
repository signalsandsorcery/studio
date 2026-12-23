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

/**
 * The loudest the master reads once it has settled. A meter falls slowly after a change, and not at the same speed on
 * both hosts, so listen a second at a time until two seconds in a row agree.
 */
export async function heard(page: Page, host: Pick<MixerHost, 'master'>): Promise<number> {
  await page.waitForTimeout(1000); // the change itself is on its way
  const peaks: number[] = [];
  for (let second = 0; second < 15; second += 1) {
    let peak = -Infinity;
    for (const until = Date.now() + 1000; Date.now() < until; await page.waitForTimeout(40)) peak = Math.max(peak, await host.master());
    const last = peaks.at(-1) ?? Infinity;
    if (Math.abs(peak - last) < 0.2 || (peak < SILENCE && last < SILENCE)) return peak;
    peaks.push(peak);
  }
  throw new Error(`The level at the master does not settle; each second's loudest, in dB: ${peaks.map(p => p.toFixed(1)).join(', ')}`);
}

/** Pull a slider with the hand to a fraction of its travel. */
async function pull(page: Page, slider: Locator, to: number): Promise<void> {
  await slider.scrollIntoViewIfNeeded();
  await standsStill(slider);
  const box = await slider.boundingBox();
  if (!box) throw new Error('The slider is not on the page');
  const [value, min, max] = [await slider.inputValue(), await slider.getAttribute('min'), await slider.getAttribute('max')].map(v => Number(v ?? 0));
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * ((value - min) / ((max || 1) - min)), y);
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
