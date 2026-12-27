/** The other sound tests listen to whatever plays. This one says what it is. See require-engine.ts. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest } from './helpers/speakers';

type Lab = { processors: string[]; electronAPI: { deck: { play(deck: string): Promise<{ success: boolean; error?: string }> } } };

test('engine-is-real: a played note comes from the Grimoire engine, not from the fallback synth @web', async ({ page }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER === '0', 'The page without the engine is meant');
  await listenAtSpeakers(page);
  await page.addInitScript(() => {
    const processors: string[] = [];
    Object.assign(window, { processors });
    window.AudioWorkletNode = new Proxy(AudioWorkletNode, {
      construct(target, args: ConstructorParameters<typeof AudioWorkletNode>) {
        processors.push(args[1]);
        return new target(...args);
      },
    });
  });
  const { plugin } = await openNewProject(page, 'Engine');
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Low' }]);
  await plugin('writeMidiClip', [id, { notes: [{ pitch: 45, velocity: 110, startBeat: 0, durationBeats: 16 }] }]);
  const played = await page.evaluate(() => (window as unknown as Lab).electronAPI.deck.play('loop-a'));
  expect(played, 'Play').toMatchObject({ success: true });
  expect((await loudest(page, 1500))[0], 'the note is heard').toBeGreaterThan(-40);
  const processors = await page.evaluate(() => (window as unknown as Lab).processors);
  expect(
    processors.some((p) => p === 'grimoire-sampler' || p === 'surge-xt-synth' || p === 'wasm-instrument-synth'),
    `The page plays WITHOUT a real WebAssembly audio engine (${JSON.stringify(processors)}): it was built without VITE_STUDIO_SAMPLER=1. No sound test of this run says how Studio sounds`,
  ).toBe(true);
});
