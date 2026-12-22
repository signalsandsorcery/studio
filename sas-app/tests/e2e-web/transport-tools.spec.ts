import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseAddSceneWhilePlaying, exerciseTransportTools, type TransportHost } from '../flows/transport-tools';
import { openNewProject } from './helpers/page-host';

type Web = { electronAPI: {
  projectBinding: { saveTempo(bpm: number): Promise<{ success: boolean }> };
  deck: { getPhase(): Promise<{ playing: boolean }> };
} };

const host = async (page: Page, name: string): Promise<TransportHost> => {
  const web = await openNewProject(page, name);
  const playButton = page.getByTestId('deck-play-button').first();
  return {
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
  };
};

test('transport-tools: tempo through the page API, Play and Stop through the button @web', async ({ page }) => {
  await exerciseTransportTools(page, await host(page, 'Transport'));
});

test('transport-tools: Add Scene while it plays lists the scene and leaves what is heard @web', async ({ page }) => {
  await exerciseAddSceneWhilePlaying(page, await host(page, 'Add while playing'));
});
