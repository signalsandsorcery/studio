/** A stopped scene costs next to nothing: its voices are let go 20 seconds after Stop, and Play makes them again. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest } from './helpers/speakers';

type Lab = {
  voices: { made: number; gone: number };
  electronAPI: { deck: Record<'play' | 'stop', (deck: string) => Promise<{ success: boolean }>> };
};

test('voices-rest: voices are let go after Stop, not while the song plays, and Play sounds as before @web', async ({ page }) => {
  test.skip(process.env.WEB_STUDIO_SAMPLER === '0', 'The voices of the Grimoire engine');
  test.setTimeout(150_000);
  await listenAtSpeakers(page);
  await page.addInitScript(() => {
    const voices = { made: 0, gone: 0 };
    Object.assign(window, { voices });
    window.AudioWorkletNode = new Proxy(AudioWorkletNode, {
      construct(target, args: ConstructorParameters<typeof AudioWorkletNode>) {
        const node = new target(...args);
        if (
          args[1] !== 'grimoire-sampler' &&
          args[1] !== 'surge-xt-synth' &&
          args[1] !== 'wasm-instrument-synth'
        ) {
          return node;
        }
        voices.made++;
        const post = node.port.postMessage.bind(node.port);
        node.port.postMessage = (message: { type?: string }) => {
          if (message.type === 'dispose') voices.gone++;
          post(message);
        };
        return node;
      },
    });
  });
  const { plugin } = await openNewProject(page, 'Rest');
  for (const pitch of [45, 52]) {
    const { id } = await plugin<{ id: string }>('createTrack', [{ name: `Note ${pitch}` }]);
    await plugin('writeMidiClip', [id, { notes: [{ pitch, velocity: 110, startBeat: 0, durationBeats: 16 }] }]);
  }
  const deck = async (call: 'play' | 'stop') =>
    expect(await page.evaluate((name) => (window as unknown as Lab).electronAPI.deck[name]('loop-a'), call), call).toMatchObject({ success: true });
  const voices = () => page.evaluate(() => (window as unknown as Lab).voices);

  await deck('play');
  const [first] = await loudest(page, 1500);
  expect(first, 'the notes are heard').toBeGreaterThan(-40);
  expect(await voices()).toEqual({ made: 2, gone: 0 });

  // Stop and Play again: the time that ran from Stop must not take the voices away from the song.
  await deck('stop');
  await deck('play');
  await page.waitForTimeout(21_000);
  expect(await voices(), 'playing').toEqual({ made: 2, gone: 0 });
  expect((await loudest(page, 1500))[0], 'still heard').toBeGreaterThan(-40);

  await deck('stop');
  await expect.poll(voices, { timeout: 30_000 }).toEqual({ made: 2, gone: 2 });
  await deck('play');
  const [again] = await loudest(page, 1500);
  expect(Math.abs(again - first), `${first.toFixed(1)} dB, then ${again.toFixed(1)} dB`).toBeLessThan(1.5);
  expect(await voices()).toEqual({ made: 4, gone: 2 });
});
