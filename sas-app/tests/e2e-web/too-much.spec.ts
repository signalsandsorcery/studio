/** What the page says when this computer cannot make the sound in time, and when one track's sound cannot start. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openPanel } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const LINE = 'This computer cannot play all of this at once. Freeze some tracks to make room.';

test('too-much: a line comes while the sound is late and goes with it @web', async ({ page }) => {
  test.setTimeout(90_000);
  // A node that wastes time in the audio thread stands for too many notes: no test can know how fast its computer is.
  await page.addInitScript(() => {
    const Real = window.AudioContext;
    window.AudioContext = class extends Real {
      constructor(...args: ConstructorParameters<typeof AudioContext>) { super(...args); Object.assign(window, { sasContext: this }); }
    };
  });
  const { plugin } = await openNewProject(page, 'Too much');
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Low' }]);
  await plugin('writeMidiClip', [id, { notes: [{ pitch: 45, velocity: 110, startBeat: 0, durationBeats: 16 }] }]);
  await page.evaluate(async ([from, until]) => {
    if (!(await window.electronAPI.deck.play('loop-a')).success) throw new Error('Play was refused');
    const ctx = (window as unknown as { sasContext: AudioContext }).sasContext;
    const url = URL.createObjectURL(new Blob([`registerProcessor('test-waster', class extends AudioWorkletProcessor {
      constructor() { super(); this.made = Date.now(); }
      process() {
        const now = Date.now(), since = now - this.made;
        if (since > ${from} && since < ${until}) while (Date.now() < now + 4);
        return true;
      } });`], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    new AudioWorkletNode(ctx, 'test-waster').connect(ctx.destination);
  }, [3500, 10_000] as const); // by the clock: a message to a thread that is behind may never arrive
  await page.waitForTimeout(3000);
  await expect(page.getByTestId('load-notice')).toHaveCount(0);
  await expect(page.getByTestId('load-notice')).toContainText(LINE, { timeout: 8000 });
  await expect(page.getByTestId('load-notice')).toHaveCount(0, { timeout: 20_000 });
});

test('too-much: a track whose sound cannot start says so in its row, and no longer once it sounds @web', async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    const Real = window.AudioWorkletNode;
    let made = 0;
    Object.assign(window, { sasRefuse: true });
    window.AudioWorkletNode = class extends Real {
      constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
        super(context, name, options);
        // The first track's: every other one that is made, for a Play may ask twice.
        const refuse = (window as unknown as { sasRefuse: boolean }).sasRefuse && name === 'wasm-instrument-synth' && made++ % 2 === 0;
        if (refuse) queueMicrotask(() => this.onprocessorerror?.(new ErrorEvent('processorerror')));
      }
    };
  });
  const { plugin } = await openNewProject(page, 'Too much');
  for (const name of ['One', 'Two']) {
    const { id } = await plugin<{ id: string }>('createTrack', [{ name }]);
    await plugin('writeMidiClip', [id, { notes: [{ pitch: 45, velocity: 110, startBeat: 0, durationBeats: 4 }] }]);
  }
  await openPanel(page, 'synths');
  const line = page.getByTestId('sdk-track-sound-notice');
  await expect(line).toHaveCount(0);
  const play = (): Promise<boolean> => page.evaluate(async () => (await window.electronAPI.deck.play('loop-a')).success);
  expect(await play()).toBe(true);
  await expect(line).toHaveCount(1);
  await expect(line).toContainText('Silent: Simulacrum stopped unexpectedly on this track.');
  await page.evaluate(() => { Object.assign(window, { sasRefuse: false }); return window.electronAPI.deck.stop('loop-a'); });
  expect(await play()).toBe(true);
  await expect(line).toHaveCount(0);
});
