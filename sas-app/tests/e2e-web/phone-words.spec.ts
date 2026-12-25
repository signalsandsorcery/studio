/** What the page says to do is something that a finger can do: on a phone nobody looks for Enter. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';

for (const [width, height, key, screen] of [[390, 844, 'Send', ''], [844, 390, 'Send', ' of a touch screen'], [1280, 844, 'Enter', '']] as const) {
  test(`at ${width} px${screen} the Contract field says to press ${key}, also after a failure @web @mobile`, async ({ page, diagnostics }) => {
    if (screen) await page.addInitScript(() => {
      const ask = window.matchMedia.bind(window);
      window.matchMedia = (query) => ask(query.replace('(pointer: coarse)', 'all'));
    });
    await launchStudio(page, { viewport: { width, height }, e2eTestMode: true });
    await page.evaluate(() => {
      (window as unknown as { electronAPI: { contractPrompt: { generate: unknown } } }).electronAPI.contractPrompt.generate = async () => ({ success: false });
    });
    const contract = page.getByTestId('accordion-section-chords');
    const says = () => contract.innerText();
    await expect.poll(says).toContain(`then press ${key} to set the key`);
    await page.getByTestId('contract-description-input').fill('something slow');
    await page.getByTestId('contract-description-submit').click();
    await expect(contract.getByRole('alert')).toContainText(`ress ${key}`);
    // The failure is this test's own, and the page writes it down once.
    expect(diagnostics.consoleErrors.splice(0)).toEqual(['[LoopWorkstation] Contract generation failed: undefined']);
    if (key === 'Send') {
      // Nothing that is on the screen names a key or a mouse. ("Click" is the metronome.)
      expect((await page.locator('body').innerText()).match(/.*(\bEnter\b|⌘|Ctrl|\bEsc\b|\bclick\b|\bhover).*/g)).toBeNull();
    }
  });
}
