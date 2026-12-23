import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { apiReady, openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, panel, reopen, tool } from './tones';

const ARP = '@signalsandsorcery/arp-generator';
type Api = { electronAPI: { undo: { undo(): Promise<{ ok: boolean; label?: string }> } } };
const controls = (page: Page) => page.getByTestId('accordion-section-arp');
const shown = async (page: Page) => ({
  prompt: await controls(page).getByTestId('arp-group-prompt').inputValue(),
  rate: await controls(page).getByTestId('arp-rate').inputValue(),
  voices: await controls(page).getByTestId('arp-voice-count').inputValue(),
});

test.describe('The words and controls of a panel\'s row, by tools', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('the open panel shows what a tool has set, also after a reopen, and Undo takes it back', async ({ page }) => {
    const { sceneId } = await compose(page, name => name, []);
    const { id } = await panel(page, ARP, sceneId, 'createTrack', { name: 'Bells', role: 'arp' }) as { id: string };
    await panel(page, ARP, sceneId, 'setSceneData', sceneId, `track:${id}:arpVoice`, { groupId: id, voiceIndex: 0, label: 'arp line' });
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'arp');
    const first = await shown(page);
    expect(first).toEqual({ prompt: '', rate: '1/16', voices: '2' });

    await tool(page, 'panel_settings_set', { track: 'Bells', rate: '1/8', voiceCount: 3, prompt: 'slow bells' });
    const set = { prompt: 'slow bells', rate: '1/8', voices: '3' };
    await expect.poll(() => shown(page), 'the page follows the tool').toEqual(set);

    // And the tool follows the page.
    await controls(page).getByTestId('arp-split').selectOption('horizontal');
    await expect.poll(async () => (await tool(page, 'panel_settings_get', { track: 'Bells', nonce: Math.random() })).settings)
      .toEqual({ voiceCount: 3, rate: '1/8', split: 'horizontal', linkSounds: false });
    await reopen(page, sceneId);
    await openPanel(page, 'arp');
    await expect.poll(() => shown(page), 'after a reopen').toEqual(set);

    await tool(page, 'panel_settings_set', { track: 'Bells', rate: '1/4' });
    await expect.poll(async () => (await shown(page)).rate).toBe('1/4');
    expect(await page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo())).toMatchObject({ ok: true, label: 'Change settings' });
    await expect.poll(async () => (await shown(page)).rate, 'one Undo').toBe('1/8');
  });
});
