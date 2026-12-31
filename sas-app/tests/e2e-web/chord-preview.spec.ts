import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

for (const trailingSlash of [false, true]) {
  test(`generated minor funk contract previews with missing sample (slash=${trailingSlash})`, async ({ webContext, webLabUrl }) => {
    const page = await webContext.newPage();
    const url = new URL(webLabUrl);
    url.pathname = url.pathname.replace(/\/$/, '') + (trailingSlash ? '/' : '');
    url.hash = '/workstation';
    await page.route('**/*', route => new URL(route.request().url()).origin === url.origin
      ? route.continue() : route.abort());
    await page.route('**/s/_/config.json', route => route.fulfill({ json: {} }));
    await page.route('**/chord-preview/piano-c4.mp3', route => route.fulfill({
      status: trailingSlash ? 200 : 404,
      contentType: trailingSlash ? 'text/html' : 'application/json',
      body: trailingSlash ? '<html>Missing sample</html>' : '{}',
    }));
    // Tap the actual destination signal without replacing the audio renderer.
    await page.addInitScript(() => {
      const taps: AnalyserNode[] = [];
      const connect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (this: AudioNode, destination: AudioNode | AudioParam, ...args: number[]) {
        if (destination instanceof AudioDestinationNode) {
          const tap = (this.context as AudioContext).createAnalyser();
          Reflect.apply(connect, this, [tap]);
          taps.push(tap);
        }
        return Reflect.apply(connect, this, [destination, ...args]);
      } as typeof connect;
      const drawn = { count: 0 };
      const oscillator = BaseAudioContext.prototype.createOscillator;
      BaseAudioContext.prototype.createOscillator = function () { drawn.count += 1; return oscillator.call(this); };
      Object.assign(window, { drawn, previewPeak: () => Math.max(0, ...taps.map(tap => {
        const samples = new Float32Array(tap.fftSize);
        tap.getFloatTimeDomainData(samples);
        return samples.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0);
      })) });
    });
    const errors = await launchStudio(page, { url: url.href, e2eTestMode: true });
    expect(page.url()).toBe(url.href);
    const prompt = page.getByTestId('contract-description-input');
    await expect(prompt).toBeVisible();
    await prompt.fill('8 bars minor funk in E minor 108 bpm');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display').locator('[data-testid^="chord-bar-"]')).toHaveCount(8);
    const expected = ['E:min', 'C:maj', 'G:maj', 'D:maj', 'E:min', 'C:maj', 'G:maj', 'D:maj'];
    for (let bar = 0; bar < expected.length; bar++) {
      for (let beat = 0; beat < 4; beat++) {
        await expect(page.getByTestId(`chord-beat-${bar}-${beat}`)).toHaveText(expected[bar]);
      }
    }
    // The picker offers the chords of E minor, with its major V, not those of E major.
    await page.getByTestId('chord-beat-0-0').click();
    await expect(page.locator('[data-testid^="chord-option-"]')).toHaveText(['E:min', 'F#:dim', 'G:maj', 'A:min', 'B:min', 'B:maj', 'C:maj', 'D:maj']);
    await page.keyboard.press('Escape');
    await page.mouse.click(2, 2);
    await expect(page.getByTestId('chord-picker-0')).toHaveCount(0);
    const preview = page.getByTestId('chord-preview-button');
    const peak = () => page.evaluate(() => (window as unknown as { previewPeak: () => number }).previewPeak());
    await expect.poll(peak).toBeLessThan(0.0001);
    for (let attempt = 0; attempt < 2; attempt++) {
      await preview.click();
      await expect(preview).toHaveAccessibleName('Stop chord preview');
      await expect(page.getByTestId('chord-preview-error')).toHaveCount(0);
      await expect.poll(peak).toBeGreaterThan(0.001);
      await expect(page.getByTestId('chord-bar-0')).toHaveAttribute('data-bar-playing', 'true');
      // At 108 BPM the second 4/4 bar begins after about 2.22 seconds.
      await expect(page.getByTestId('chord-bar-1')).toHaveAttribute('data-bar-playing', 'true', { timeout: 3500 });
      await preview.click();
      await expect(preview).toHaveAccessibleName('Play chord preview');
      await expect.poll(peak).toBeLessThan(0.0001);
    }
    expect(await page.evaluate(() => (window as unknown as { drawn: { count: number } }).drawn.count), 'the engine plays it, no oscillator of the browser').toBe(0);
    await errors.assertClean();
    await page.close();
  });
}

test('chord-preview: the chord grid follows the bar that plays, and no bar is lit after Stop @web', async ({ page }) => {
  await launchStudio(page, { e2eTestMode: true });
  await page.getByTestId('contract-description-input').fill('4 bars minor funk in E minor 120 bpm');
  await page.getByTestId('contract-description-submit').click();
  await expect(page.locator('[data-testid^="chord-bar-"]')).toHaveCount(4);
  const lit = page.locator('[data-bar-playing="true"]');
  await expect(lit).toHaveCount(0);
  const deck = (action: 'play' | 'stop') => page.evaluate(action => (window as unknown as { electronAPI: { deck: Record<string, (id: string) => Promise<unknown>> } })
    .electronAPI.deck[action]('loop-a'), action);
  await deck('play');
  for (const bar of [1, 2, 3, 0]) {
    await expect(page.getByTestId(`chord-bar-${bar}`), `bar ${bar + 1} is lit when it plays`).toHaveAttribute('data-bar-playing', 'true', { timeout: 12_000 });
    await expect(lit).toHaveCount(1);
  }
  await deck('stop');
  await expect(lit).toHaveCount(0);
});
