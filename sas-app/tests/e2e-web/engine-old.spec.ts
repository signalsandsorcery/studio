/** The sound engine's second file is missing, or older than the page, as after a publish: Play says so in words and works once it is there. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';

/** Drums play from samples, through the Grimoire engine; a synth track plays the built-in synth. */
const DRUMS = '@signalsandsorcery/drum-generator';

type Answer = { success: boolean; error?: string };
const play = (page: Page): Promise<Answer> => page.evaluate(() => window.electronAPI.deck.play('loop-a') as Promise<Answer>);

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');

/** An engine file from before the page and the engine agreed on a transport. */
const OLD = `registerProcessor('grimoire-sampler', class extends AudioWorkletProcessor {
  constructor() { super(); this.port.postMessage({ type: 'ready' }); }
  process() { return true; }
});`;

for (const [what, code, words] of [
  ['missing', null, 'The audio engine could not be loaded. Check your connection, then press Play again.'],
  ['older than the page', OLD, 'The page is older than its audio engine. Reload the page.'],
] as const) {
  test(`engine-old: the engine's second file is ${what} @web`, async ({ page, diagnostics }) => {
    test.setTimeout(60_000);
    // The browser fetches this file past the test's routes, so the page asks for another one.
    await page.addInitScript((old) => {
      const add = AudioWorklet.prototype.addModule;
      Object.assign(window, { sasOldEngine: true });
      AudioWorklet.prototype.addModule = function (this: AudioWorklet, url: string | URL, options?: WorkletOptions) {
        const swap = (window as unknown as { sasOldEngine: boolean }).sasOldEngine && String(url).includes('/sampler/worklet.js');
        const other = old === null ? 'data:text/html,none' : URL.createObjectURL(new Blob([old], { type: 'text/javascript' }));
        return add.call(this, swap ? other : url, options);
      };
    }, code);
    const { plugin } = await openNewProject(page, 'Engine', DRUMS);
    const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Low', role: 'kick' }]);
    await plugin('writeMidiClip', [id, { notes: [{ pitch: 36, velocity: 110, startBeat: 0, durationBeats: 16 }] }]);
    const refused = await play(page);
    expect(refused.success).toBe(false);
    expect(refused.error).toContain(words);
    if (code === null) {
      // The connection is back: the next Play asks for the file again.
      await page.evaluate(() => { Object.assign(window, { sasOldEngine: false }); });
      expect(await play(page)).toMatchObject({ success: true });
    }
    // The refused file is this test's own doing.
    diagnostics.consoleErrors.splice(0, diagnostics.consoleErrors.length, ...diagnostics.consoleErrors.filter((line) => !/worklet|data:text/i.test(line)));
  });
}
