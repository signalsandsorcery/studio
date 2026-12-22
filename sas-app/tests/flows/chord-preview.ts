import { expect, type Page } from '@playwright/test';

/** A progression as an outside caller names it: a tempo, a key and one chord a bar ('E:min', 'C:maj'). */
export interface PreviewContext {
  bpm: number;
  key: { tonic: string; mode: 'major' | 'minor' };
  chords: string[];
}

/** How one host writes the active scene's tempo, key and chords from outside the page's controls. */
export interface ChordPreviewHost {
  setContext(context: PreviewContext): Promise<void>;
}

type Tapped = Window & { previewPeak?: () => number };

/**
 * Listen to what reaches the page's audio output, without replacing anything that makes the sound: every node
 * connected to an output from now on is also connected to an analyser. The preview builds its graph when it first
 * plays, so the tap goes in before the first press.
 */
async function tapOutput(page: Page): Promise<void> {
  await page.evaluate(() => {
    const taps: AnalyserNode[] = [];
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (this: AudioNode, destination: AudioNode | AudioParam, ...rest: number[]) {
      if (destination instanceof AudioDestinationNode) {
        const tap = this.context.createAnalyser();
        connect.call(this, tap);
        taps.push(tap);
      }
      return Reflect.apply(connect, this, [destination, ...rest]);
    } as typeof connect;
    (window as Tapped).previewPeak = () => Math.max(0, ...taps.map(tap => {
      const samples = new Float32Array(tap.fftSize);
      tap.getFloatTimeDomainData(samples);
      return samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0);
    }));
  });
}

const peak = (page: Page) => page.evaluate(() => (window as Tapped).previewPeak?.() ?? -1);

/** A minor chord is written 'E:min' or 'Em' by the host that made it. */
const named = (shown: string): string =>
  shown.replace(/^([A-G][#b]?):?(maj|min|m)?$/, (_, root: string, quality?: string) => `${root}:${quality === 'min' || quality === 'm' ? 'min' : 'maj'}`);

const firstBeats = (page: Page) => page.getByTestId('chord-display').locator('[data-testid$="-0"][data-testid^="chord-beat-"]')
  .evaluateAll(cells => cells.map(cell => cell.textContent ?? ''));

/**
 * Start from a new project with one scene and no tracks. The Preview button plays the scene's chords as sound: it is
 * measured at the page's output, not taken from the button. A chord picked in the page changes that beat and no
 * other. A press right after that edit keeps playing
 * into the second bar (the page reads the project again half a second after every edit, and an equal progression
 * must not stop it). A second press stops it, to silence. A change of the chords, or of the tempo,
 * while it plays stops it, because the running schedule no longer matches what is on screen.
 *
 * Returns what was measured, for the caller to report.
 */
export async function exerciseChordPreview(page: Page, host: ChordPreviewHost): Promise<{ firstSoundMs: number }> {
  const button = page.getByTestId('chord-preview-button').first();
  const bar = (index: number) => page.getByTestId(`chord-bar-${index}`).first();
  const playing = async (what: string) => {
    await expect(button, `${what}: the button offers Stop`).toHaveAccessibleName('Stop chord preview');
    await expect(page.getByTestId('chord-preview-error'), `${what}: no error is shown`).toHaveCount(0);
    await expect.poll(() => peak(page), `${what}: sound reaches the output`).toBeGreaterThan(0.001);
  };
  const stopped = async (what: string, within?: number) => {
    await expect(button, `${what}: the button offers Play`).toHaveAccessibleName('Play chord preview', within ? { timeout: within } : undefined);
    await expect.poll(() => peak(page), `${what}: the output is silent`).toBeLessThan(0.0001);
    await expect(page.locator('[data-bar-playing="true"]'), `${what}: no bar is lit`).toHaveCount(0);
  };
  // Four bars at these tempos last nine seconds or more: a preview that is silent this soon after a change was
  // stopped by the change, and did not simply reach its end.
  const AT_ONCE = 3000;

  await tapOutput(page);
  const first: PreviewContext = { bpm: 108, key: { tonic: 'E', mode: 'minor' }, chords: ['E:min', 'C:maj', 'G:maj', 'D:maj'] };
  await host.setContext(first);
  await expect.poll(async () => (await firstBeats(page)).map(named), 'the grid shows the progression').toEqual(first.chords);
  expect(await peak(page), 'nothing sounds before the first press').toBeLessThan(0.0001);

  // An edit in the page, with its own control: another chord on the last bar's first beat. The page reads the
  // project again half a second later and is handed the same chords anew.
  const cell = page.getByTestId('chord-beat-3-0').first();
  const was = await cell.textContent();
  await cell.click();
  const option = page.getByTestId('chord-picker-3').locator(`[data-testid^="chord-option-"]:not([data-testid="chord-option-${was}"])`).first();
  await option.click();
  await expect(cell, 'the picked chord is in the grid').not.toHaveText(was ?? '');
  await expect.poll(async () => (await firstBeats(page)).map(named).slice(0, 3), 'the bars the musician did not touch keep their chords')
    .toEqual(first.chords.slice(0, 3));
  // Pressed at once: that re-read is still to come.
  const pressed = Date.now();
  await button.click();
  await playing('first press');
  const firstSoundMs = Date.now() - pressed;
  await expect(bar(0), 'the first bar is lit').toHaveAttribute('data-bar-playing', 'true');
  // At 108 beats a minute the second bar begins after 2.2 seconds: well past the re-read.
  await expect(bar(1), 'it plays on into the second bar').toHaveAttribute('data-bar-playing', 'true', { timeout: 3500 });
  await playing('in the second bar');

  await button.click();
  await stopped('second press');

  // Other chords while it plays: it stops by itself.
  await button.click();
  await playing('before the chords change');
  const second: PreviewContext = { ...first, chords: ['E:min', 'A:min', 'D:maj', 'G:maj'] };
  await host.setContext(second);
  await stopped('after the chords changed', AT_ONCE);
  await expect.poll(async () => (await firstBeats(page)).map(named), 'the grid shows the new progression').toEqual(second.chords);

  // Another tempo while it plays: it stops by itself.
  await button.click();
  await playing('before the tempo changes');
  await host.setContext({ ...second, bpm: 90 });
  await stopped('after the tempo changed', AT_ONCE);
  await expect(page.getByTestId('bpm-display').first(), 'the page shows the new tempo').toHaveAttribute('data-bpm', '90');

  // And it plays again afterwards.
  await button.click();
  await playing('after the changes');
  await button.click();
  await stopped('last press');
  return { firstSoundMs };
}
