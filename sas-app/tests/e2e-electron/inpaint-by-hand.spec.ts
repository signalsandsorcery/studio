import { accountService } from './account-service';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, tool } from './tones';

/** The transition that is proposed first, and the bar on which a made one is heard. The service refuses what the real one refuses. */

const BAR = 2; // seconds, at 120 BPM

test.describe('Inpaint and the preview of a transition, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('Inpaint is the default and is asked for with the chords on both sides; its preview plays, seeks, is muted and is drawn by Studio', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool', async name => {
      // Once more: the chords were cleared with the scene's new length.
      await tool(page, 'set_musical_context', name === 'A' ? { key: 'C major', chords: 'C - F' } : { key: 'A minor', chords: 'Am - G' });
    });
    await tool(page, 'set_musical_context', { bpm: 120 });
    const service = await accountService(electronApp);

    await page.getByTestId('arrangement-tab-transitions').click();
    const pair = page.locator('[data-testid="transition-pair"][data-way="A to B"]');
    const kind = pair.getByTestId('transition-kind');
    await expect(kind, 'nothing is chosen by hand').toHaveValue('inpaint');
    await expect(kind.locator('option:checked')).toHaveText('Inpaint (suits)');
    await pair.getByTestId('transition-make').click();
    await expect(pair.getByTestId('transition-made'), service.refused.join('; ')).toHaveCount(1, { timeout: 60_000 });

    expect(service.refused).toEqual([]);
    const [{ request }] = service.transitions as [(typeof service.transitions)[number]];
    expect(request).toMatchObject({ type: 'inpaint', bpm: 120, chords: [], beforeChords: ['C', 'F'], afterChords: ['Am', 'G'], bars: { before: 2, after: 2 } });
    const seconds = (4 + request.bars.gap) * BAR;

    // Heard in its place.
    await pair.getByTestId('transition-listen').click();
    const audio = pair.locator('audio'), toggle = pair.getByTestId('transition-preview-toggle'), time = pair.getByTestId('transition-preview-time');
    const now = (): Promise<number> => audio.evaluate((a: HTMLAudioElement) => a.currentTime);
    const paused = (): Promise<boolean> => audio.evaluate((a: HTMLAudioElement) => a.paused);
    await expect.poll(now, { timeout: 15_000 }).toBeGreaterThan(0.4);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    const whole = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    await expect(time).toHaveText(new RegExp(`^0:0\\d / ${whole}$`));
    await expect.poll(async () => (await time.textContent())!.startsWith('0:00'), 'the clock goes on').toBe(false);

    // The system's own player is not shown: its look differs from one system to the next.
    expect(await audio.evaluate((a: HTMLAudioElement) => a.controls)).toBe(false);
    const [r, g, b] = await pair.getByTestId('transition-preview-seek').evaluate(el => getComputedStyle(el.parentElement!.parentElement!).backgroundColor.match(/[\d.]+/g)!.map(Number)) as [number, number, number];
    expect(Math.max(r, g, b), 'a dark bar').toBeLessThan(90);
    const heights = await pair.getByTestId('transition-preview-seek').evaluate(el => [...el.parentElement!.querySelectorAll('span')].map(column => column.getBoundingClientRect().height));
    expect(heights.length).toBeGreaterThan(40);
    expect(Math.min(...heights), 'every column of the sound is drawn').toBeGreaterThan(0);
    await page.screenshot({ path: info.outputPath('preview.png') });

    await toggle.click();
    await expect.poll(paused).toBe(true);
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');

    // A press on the middle of the bar goes to the middle of the sound, and it goes on from there.
    await pair.getByTestId('transition-preview-seek').click();
    await expect.poll(now).toBeGreaterThan(seconds * 0.45);
    const middle = await now();
    expect(middle).toBeLessThan(seconds * 0.55);
    const mute = pair.getByTestId('transition-preview-mute');
    await mute.click();
    await expect(mute).toHaveAttribute('aria-pressed', 'true');
    expect(await audio.evaluate((a: HTMLAudioElement) => a.muted)).toBe(true);
    await toggle.click();
    await expect.poll(now).toBeGreaterThan(middle + 0.3);
    expect(await audio.evaluate((a: HTMLAudioElement) => a.muted), 'still muted while it plays').toBe(true);
    await mute.click();
    expect(await audio.evaluate((a: HTMLAudioElement) => a.muted)).toBe(false);

    // It ends by itself, and the next press plays it from its start.
    await expect.poll(paused, { timeout: (seconds + 10) * 1000 }).toBe(true);
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await pair.getByTestId('transition-listen').click();
    await expect.poll(now).toBeGreaterThan(0.1);
    expect(await now(), 'from its start').toBeLessThan(seconds * 0.4);
    await service.close();
  });
});
