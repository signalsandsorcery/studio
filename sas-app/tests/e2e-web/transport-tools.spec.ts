import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseTransportTools } from '../flows/transport-tools';
import { openNewProject } from './helpers/page-host';

type Web = { electronAPI: {
  projectBinding: { saveTempo(bpm: number): Promise<{ success: boolean }> };
  deck: { getPhase(): Promise<{ playing: boolean }> };
} };

test('transport-tools: tempo through the page API, Play and Stop through the button @web', async ({ page }) => {
  const web = await openNewProject(page, 'Transport');
  const playButton = page.getByTestId('deck-play-button').first();
  await exerciseTransportTools(page, {
    addTrack: async name => { await web.plugin('createTrack', [{ name, role: 'lead' }]); },
    setTempo: async bpm => {
      expect(await page.evaluate(bpm => (window as unknown as Web).electronAPI.projectBinding.saveTempo(bpm), bpm))
        .toMatchObject({ success: true });
    },
    // Web's door to the transport is the button itself; a browser starts audio only from a gesture.
    play: () => playButton.click(),
    stop: async () => { if (await playButton.getAttribute('title') === 'Stop') await playButton.click(); },
    playing: () => page.evaluate(async () => (await (window as unknown as Web).electronAPI.deck.getPhase()).playing),
    shows: async () => {},
  });
});
