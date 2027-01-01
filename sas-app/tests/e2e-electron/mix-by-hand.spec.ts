import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { pull } from '../flows/mixer';
import { openPanel, SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, heard, master, panel, PARTS, pitchOf, play, readWav, silent, tool } from './tones';

/** What a musician sets by hand on a panel's strip, in the piano roll and beside the Master, and what is heard or seen of it. At 120 a beat is half a second. */

const BEAT = 0.5;

test.describe('The mix by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  const render = async (page: Page, sceneId: string): Promise<string> => {
    const { audio } = await tool(page, 'sas_render_preview', { sceneId, refresh: true, nonce: Math.random() });
    return fileURLToPath((audio as { url: string }).url);
  };
  /** How loud the scene is in 24 steps of each beat from the fifth to the eighth, against its loudest step. */
  const shape = async (page: Page, sceneId: string): Promise<number[]> => {
    const { rate, left } = readWav(await render(page, sceneId));
    const steps = Array.from({ length: 96 }, (_, i) => {
      const from = Math.round((4 + i / 24) * BEAT * rate), to = Math.round((4 + (i + 1) / 24) * BEAT * rate);
      return Math.sqrt(left.subarray(from, to).reduce((sum, value) => sum + value * value, 0) / (to - from));
    });
    const loudest = Math.max(...steps);
    expect(loudest, 'the scene is heard').toBeGreaterThan(0.005);
    return steps.map((step) => step / loudest);
  };
  /** How often it falls under 60 % of its loudest, in those four beats. */
  const dips = (steps: number[]): number => steps.filter((step, i) => step < 0.6 && steps[(i + 95) % 96]! >= 0.6).length;
  const same = (a: number[], b: number[]): boolean => Math.max(...a.map((step, i) => Math.abs(step - b[i]!))) < 0.1;

  test('the duck and the wobble of a panel: every choice of theirs changes the sound as it says', async ({ page }, info) => {
    const { sceneId } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    await openPanel(page, 'synths');
    const strip = page.getByTestId('accordion-section-synths').getByTestId('panel-master-strip');
    /** The song holds what the strip shows. */
    const stored = (): Promise<void> => expect(async () => {
      const duck = await panel(page, SYNTH, sceneId, 'getPanelBusSidechain', sceneId) as Record<string, unknown>;
      const motion = await panel(page, SYNTH, sceneId, 'getPanelBusMotion', sceneId) as Record<string, unknown>;
      for (const [id, value] of [['bus-sidechain-preset', duck.presetId], ['bus-sidechain-source', duck.source], ['bus-sidechain-length', duck.length], ['bus-motion-shape', motion.shape], ['bus-motion-target', motion.target]] as const) {
        expect(await strip.getByTestId(id).inputValue(), id).toBe(value);
      }
      expect(Number(await strip.getByTestId('bus-sidechain-amount').inputValue())).toBe(Math.round(Number(duck.amount) * 100));
      expect(Number(await strip.getByTestId('bus-motion-amount').inputValue())).toBe(Math.round(Number(motion.amount) * 100));
    }).toPass({ timeout: 10_000 });
    const pick = async (id: string, choice: string): Promise<void> => {
      await strip.getByTestId(id).selectOption({ label: choice });
      await expect(strip.getByTestId(id).locator('option:checked')).toHaveText(choice);
      await stored();
    };
    const flat = await shape(page, sceneId);
    expect(dips(flat), 'nothing is set yet').toBe(0);

    await pull(page, strip.getByTestId('bus-sidechain-amount'), 1);
    await expect(strip.getByTestId('bus-sidechain-amount-label')).toHaveText('100%');
    await expect(strip.getByTestId('bus-sidechain-no-kicks'), 'the scene has no kick, and that is said').toBeVisible();
    expect(dips(await shape(page, sceneId)), 'without a kick').toBe(0);
    await pick('bus-sidechain-source', '4-Flr');
    await expect(strip.getByTestId('bus-sidechain-no-kicks')).toHaveCount(0);
    await pick('bus-sidechain-preset', 'Hard');
    await expect.poll(async () => dips(await shape(page, sceneId)), 'on each beat').toBe(4);
    await pick('bus-sidechain-source', '8ths');
    await pick('bus-sidechain-length', '1/8');
    await expect.poll(async () => dips(await shape(page, sceneId)), 'on each half beat').toBe(8);
    await pick('bus-sidechain-source', '4-Flr');
    const lengths: Record<string, number> = {};
    for (const length of ['1/8', '1/4', '1/2']) {
      await pick('bus-sidechain-length', length);
      lengths[length] = (await shape(page, sceneId)).reduce((sum, step) => sum + step, 0) / 96;
    }
    console.log('MEASURED how loud on average with a duck of', JSON.stringify(lengths));
    expect(lengths['1/4'], 'a longer dip takes more away').toBeLessThan(lengths['1/8']! - 0.05);
    expect(lengths['1/2'], 'and a longer one still more').toBeLessThan(lengths['1/4']! - 0.05);
    await pull(page, strip.getByTestId('bus-sidechain-amount'), 0);
    await expect(strip.getByTestId('bus-sidechain-amount-label')).toHaveText('Off');
    await expect.poll(async () => same(await shape(page, sceneId), flat), 'off is off').toBe(true);

    await pull(page, strip.getByTestId('bus-motion-amount'), 1);
    await expect(strip.getByTestId('bus-motion-amount-label')).toHaveText('100%');
    await pick('bus-motion-target', 'Gate');
    await pick('bus-motion-shape', 'Gate');
    for (const [rate, times] of [['1/2', 2], ['1/4', 4], ['1/8', 8], ['1/8T', 12], ['1/16', 16]] as const) {
      await pick('bus-motion-rate', rate);
      await expect.poll(async () => dips(await shape(page, sceneId)), `gated at ${rate}`).toBe(times);
    }
    await pick('bus-motion-rate', '1/2');
    const seen: Record<string, number[]> = {};
    for (const one of ['Sine', 'Tri', 'Saw', 'Gate', 'Rnd']) {
      await pick('bus-motion-shape', one);
      seen[one] = await shape(page, sceneId);
    }
    const names = Object.keys(seen);
    for (const [i, a] of names.entries()) for (const b of names.slice(i + 1)) if (`${a}${b}` !== 'SineTri') expect(same(seen[a]!, seen[b]!), `${a} is another shape than ${b}`).toBe(false);

    await pick('bus-motion-shape', 'Sine');
    await pick('bus-motion-target', 'Pan');
    await play(page);
    expect((await heard(page, 3)).swing, 'from side to side').toBeGreaterThan(6);
    await pull(page, strip.getByTestId('bus-motion-amount'), 0);
    expect((await heard(page, 3)).swing, 'in the middle again').toBeLessThan(1);
    await play(page);
  });

  test('Oct + and Oct - in the piano roll move the part by an octave, heard in the render', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    await openPanel(page, 'synths');
    const row: Locator = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${ids[0]}"]`);
    await row.getByTestId('sdk-plugin-button').click();
    await row.getByTestId('sdk-drawer-tab-edit').click();
    await expect(row.getByTestId('sdk-pr-grid')).toBeVisible();
    expect(pitchOf(await render(page, sceneId))).toBeCloseTo(480, -1);
    await row.getByTestId('sdk-pr-octave-up').click();
    await expect.poll(async () => Math.round(pitchOf(await render(page, sceneId)) / 10)).toBe(96);
    await row.getByTestId('sdk-pr-octave-down').click();
    await row.getByTestId('sdk-pr-octave-down').click();
    await expect.poll(async () => Math.round(pitchOf(await render(page, sceneId)) / 10)).toBe(24);
  });

  test('the Master\'s meter is lit as loud as it is, at every width of the window, and its effects are for listening only', async ({ page, electronApp }, info) => {
    await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    /** Which part of a bar is lit: the columns of its picture that are brighter than the empty bar. */
    const lit = async (side: 'left' | 'right'): Promise<{ part: number; width: number }> => {
      const bar = page.getByTestId(`master-meter-${side}`), picture = (await bar.screenshot()).toString('base64');
      const width = (await bar.boundingBox())!.width;
      const part = await page.evaluate(async (data) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height }), context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        const row = context.getImageData(0, Math.floor(image.height / 2), image.width, 1).data;
        let last = 0;
        for (let x = 2; x < image.width - 2; x += 1) if (Math.max(row[x * 4]!, row[x * 4 + 1]!) > 110) last = x + 1;
        return last / image.width;
      }, picture);
      return { part, width };
    };
    const sizes = [900, 1280, 1920];
    for (const width of sizes) {
      await electronApp.evaluate(({ BrowserWindow }, [w, h]) => { BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!); }, [width, 900]);
      await page.waitForTimeout(400);
      expect((await lit('left')).part, `silent, ${width} wide`).toBe(0);
      await play(page);
      const { level } = await heard(page, 1);
      for (const side of ['left', 'right'] as const) {
        const { part, width: bar } = await lit(side);
        console.log(`MEASURED ${await page.evaluate(() => innerWidth)} wide, ${side}: ${level.toFixed(1)} dB, lit ${(part * 100).toFixed(0)} % of ${bar.toFixed(0)} px`);
        expect(bar).toBeGreaterThan(40);
        expect(Math.abs(part - (level + 60) / 60), `${side}, ${width} wide`).toBeLessThan(0.12);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out').toBe(true);
      await play(page);
      await silent(page);
      await expect.poll(async () => (await lit('left')).part).toBe(0);
    }
    expect(await master(page)).toBeLessThan(-60);

    await page.getByTestId('master-fx-toggle').click();
    const drawer = page.getByTestId('master-fx-drawer');
    await expect(drawer).toContainText('Monitor only — never printed to renders, freezes or exports');
    await drawer.getByTestId('master-fx-search').fill('no such effect');
    await expect(drawer).toContainText('No matches');
    await page.getByTestId('master-fx-toggle').click();
    await expect(drawer).toHaveCount(0);
  });
});
