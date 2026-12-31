/** The other sound tests listen to whatever plays. This one says what it is. See require-engine.ts. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest } from './helpers/speakers';

/** Drums play from samples, through the Grimoire engine; a synth track plays the built-in synth. */
const DRUMS = '@signalsandsorcery/drum-generator';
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
  const { plugin } = await openNewProject(page, 'Engine', DRUMS);
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Low', role: 'kick' }]);
  await plugin('writeMidiClip', [id, { notes: [{ pitch: 36, velocity: 110, startBeat: 0, durationBeats: 16 }] }]);
  const played = await page.evaluate(() => (window as unknown as Lab).electronAPI.deck.play('loop-a'));
  expect(played, 'Play').toMatchObject({ success: true });
  expect((await loudest(page, 1500))[0], 'the note is heard').toBeGreaterThan(-40);
  expect(await page.evaluate(() => (window as unknown as Lab).processors),
    'The page plays WITHOUT the Grimoire engine: it was built without VITE_STUDIO_SAMPLER=1. No sound test of this run says how Studio sounds').toContain('grimoire-sampler');
});
