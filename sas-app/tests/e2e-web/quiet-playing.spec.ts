import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { openNewProject } from './helpers/page-host';

type Api = { deck: { play(): Promise<{ success: boolean }>; stop(): Promise<unknown>; onPhaseUpdate(cb: (p: { phase: number }) => void): () => void } };

test('a song that plays moves its playhead, and writes nothing to the console', async ({ page }) => {
  await openNewProject(page, 'Quiet');
  const play = (): Promise<number> => page.evaluate(async () => {
    const { deck } = (window as unknown as { electronAPI: Api }).electronAPI;
    const places = new Set<number>();
    const off = deck.onPhaseUpdate(({ phase }) => places.add(phase));
    if (!(await deck.play()).success) throw Error('It does not play');
    await new Promise(done => setTimeout(done, 1000)); // what Play itself has to say
    places.clear();
    await new Promise(done => setTimeout(done, 3000));
    off();
    return places.size;
  });
  const said: Array<{ at: number; text: string }> = [];
  page.on('console', message => said.push({ at: Date.now(), text: message.text() }));
  expect(await play()).toBeGreaterThan(10);
  const last = Date.now() - 2900;
  expect(said.filter(({ at }) => at > last).map(({ text }) => text)).toEqual([]);
});
