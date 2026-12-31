/**
 * What comes between a musician and the page: a reload while a fader is held, leaving and coming back while it plays, a page that
 * hangs, a second press of Play, and audio that the system takes away. The song stays as it was, and never sounds twice.
 */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, openPanel } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest } from './helpers/speakers';

type Lab = {
  sasContext: AudioContext;
  electronAPI: {
    deck: { play(deck: string): Promise<{ success: boolean }>; getPhase(deck: string): Promise<{ data?: { phase: number; playing?: boolean } }> };
    projectBinding: { getCurrentProject(): Promise<{ project: { id: string } }> };
    arrangement: {
      enterMode(id: string): Promise<{ ok: boolean }>; play(): Promise<{ ok: boolean }>;
      getPosition(): Promise<{ data: { playing: boolean; positionSeconds: number } }>;
    };
  };
};

/** A song that holds one tone, so its level is the same at every moment. */
async function song(page: Page): Promise<{ id: string; volume: () => Promise<number>; change: (pitch: number) => Promise<unknown> }> {
  await listenAtSpeakers(page);
  await page.addInitScript(() => {
    const Real = window.AudioContext;
    window.AudioContext = class extends Real {
      constructor(...args: ConstructorParameters<typeof AudioContext>) {
        super(...args);
        Object.assign(window, { sasContext: this });
      }
    };
  });
  const { plugin } = await openNewProject(page, 'Interrupted');
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Low', role: 'lead', meta: { presetId: 'lead-analog-saw' } }]); // a sound that stays as loud as it is
  const change = (pitch: number): Promise<unknown> => plugin('writeMidiClip', [id, { notes: [{ pitch, velocity: 110, startBeat: 0, durationBeats: 16 }] }]);
  await change(45);
  return { id, change, volume: async () => (await plugin<{ volume: number }>('getTrackInfo', [id])).volume };
}

const play = (page: Page): Promise<void> => page.evaluate(async () => {
  if (!(await (window as unknown as Lab).electronAPI.deck.play('loop-a')).success) throw new Error('Play was refused');
});
const level = async (page: Page): Promise<number> => (await loudest(page, 1500))[0];

test('a fader that is held while the page reloads keeps the value last shown @web', async ({ page }) => {
  test.setTimeout(90_000);
  const { id, volume } = await song(page);
  await openPanel(page, 'synths');
  const slider = page.locator(`[data-track-id="${id}"]`).first().locator('input[type="range"]').first();
  await slider.scrollIntoViewIfNeeded();
  const before = await volume();
  const box = (await slider.boundingBox())!;
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * before, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.3, y, { steps: 25 });
  const shown = Number(await slider.inputValue());
  expect(Math.abs(shown - before)).toBeGreaterThan(0.1);
  await page.waitForTimeout(200); // the hand rests, the button is still down
  await page.reload();
  await apiReady(page);
  await page.mouse.up();
  expect(await volume()).toBeCloseTo(shown, 2);
});

test('leaving while it plays and coming back: the song is there, silent, and plays once @web', async ({ page }) => {
  test.setTimeout(90_000);
  await song(page);
  await play(page);
  await page.waitForTimeout(500);
  const once = await level(page);
  expect(once).toBeGreaterThan(-40);
  await page.route('**/elsewhere', (route) => route.fulfill({ contentType: 'text/html', body: '<p>Elsewhere' }));
  await page.goto(new URL('/elsewhere', page.url()).href);
  await page.goBack();
  await apiReady(page);
  await play(page);
  await page.waitForTimeout(500);
  expect(Math.abs((await level(page)) - once)).toBeLessThan(1);
});

test('Play pressed twice more plays once @web', async ({ page }) => {
  test.setTimeout(90_000);
  await song(page);
  await play(page);
  await page.waitForTimeout(500);
  const once = await level(page);
  await Promise.all([play(page), play(page)]);
  expect(Math.abs((await level(page)) - once)).toBeLessThan(1);
});

// The playhead follows the speakers' clock. The page's own timer, which plays only where the engine is not built, cannot do that.
test('a page that hangs for three seconds plays on in time @web', async ({ page }) => {
  test.setTimeout(90_000);
  await song(page);
  await play(page);
  await page.waitForTimeout(500);
  const once = await level(page);
  /** How far the playhead went between two moments, beside the time that passed for the speakers, in loops. */
  const drift = await page.evaluate(async () => {
    const { sasContext, electronAPI: { deck } } = window as unknown as Lab;
    const at = async (): Promise<[phase: number, time: number]> => [(await deck.getPhase('loop-a')).data!.phase, sasContext.currentTime];
    const [phase, time] = await at();
    for (const end = performance.now() + 3000; performance.now() < end;);
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    const [later, then] = await at();
    const loop = 8; // four bars at 120 beats a minute
    const off = ((later - phase) - (then - time) / loop) % 1;
    return Math.min(Math.abs(off), 1 - Math.abs(off)) * loop;
  });
  expect(drift, 'seconds that the playhead is off').toBeLessThan(0.1);
  expect(Math.abs((await level(page)) - once), 'after the page hung').toBeLessThan(1);
});

test('when the system takes the audio away, the Arranger stops and says so, as Compose does @web', async ({ page }) => {
  test.setTimeout(90_000);
  await song(page);
  await page.evaluate(async () => {
    const { arrangement, projectBinding } = (window as unknown as Lab).electronAPI;
    if (!(await arrangement.enterMode((await projectBinding.getCurrentProject()).project.id)).ok) throw new Error('No Arranger');
    if (!(await arrangement.play()).ok) throw new Error('The Arranger did not play');
  });
  await page.waitForTimeout(700);
  const once = await level(page);
  expect(once).toBeGreaterThan(-40);
  const state = () => page.evaluate(async () => (await (window as unknown as Lab).electronAPI.arrangement.getPosition()).data);
  await page.evaluate(() => (window as unknown as Lab).sasContext.suspend());
  await expect.poll(async () => (await state()).playing).toBe(false);
  await expect(page.getByText('the browser suspended audio').first()).toBeVisible();
  const { positionSeconds } = await state();
  expect(positionSeconds, 'it goes on from here').toBeGreaterThan(0.5);
  await page.evaluate(async () => {
    if (!(await (window as unknown as Lab).electronAPI.arrangement.play()).ok) throw new Error('The Arranger did not play again');
  });
  await page.waitForTimeout(500);
  expect(Math.abs((await level(page)) - once), 'once, not twice').toBeLessThan(1.5);
});

test('audio taken away in the moment of Play: the Arranger is heard, or it stops and says why @web', async ({ page }) => {
  test.setTimeout(90_000);
  const { change } = await song(page);
  await page.evaluate(async () => {
    const { arrangement, projectBinding } = (window as unknown as Lab).electronAPI;
    if (!(await arrangement.enterMode((await projectBinding.getCurrentProject()).project.id)).ok) throw new Error('No Arranger');
    if (!(await arrangement.play()).ok) throw new Error('The Arranger did not play');
  });
  const state = () => page.evaluate(async () => (await (window as unknown as Lab).electronAPI.arrangement.getPosition()).data);
  const words = page.getByText('the browser suspended audio').first();
  // While the song is made, just after it, and before its first sound.
  for (const [i, wait] of [0, 10, 25, 50, 100, 200].entries()) {
    await change(50 + i); // another note, so that Play has to make the sound again
    await expect(words, 'the words of the time before are gone').toBeHidden({ timeout: 15_000 });
    await page.evaluate(async (ms) => {
      const { sasContext, electronAPI: { arrangement } } = window as unknown as Lab;
      await (arrangement as unknown as { stop(rewind: boolean): Promise<unknown> }).stop(true);
      const played = arrangement.play();
      if (ms) await new Promise((resolve) => { setTimeout(resolve, ms); });
      await sasContext.suspend();
      await played;
    }, wait);
    await page.waitForTimeout(600);
    const { playing, positionSeconds } = await state();
    console.log('MEASURED', wait, playing, positionSeconds);
    if (playing) expect((await state()).positionSeconds, `heard, ${wait} ms after the press`).toBeGreaterThan(positionSeconds);
    else await expect(words, `told, ${wait} ms after the press`).toBeVisible();
  }
});
