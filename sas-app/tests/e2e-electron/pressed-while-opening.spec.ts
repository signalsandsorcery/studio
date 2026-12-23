import { expect, test } from './fixtures/electron-fixture';
import { project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, master, PARTS, tool } from './tones';

const OPENING = 'The project was still opening. Press Play again.';

test.describe('Buttons pressed while a project opens in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('Play is heard or says that the project was still opening; so does a scene chosen then', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]!]);
    const empty = String((await tool(page, 'scene_create', { name: 'Empty' })).sceneId);
    await tool(page, 'scene_activate', { sceneId, nonce: Math.random() });
    await tool(page, 'project_save', {});
    const { path } = await project(page) as unknown as { path: string };
    /** Open the project and press this `wait` ms later, whether it is open by then or not. */
    const reopenAndPress = async (selector: string, wait: number) => {
      await tool(page, 'deck_stop_all', { nonce: Math.random() });
      await tool(page, 'project_close', { nonce: Math.random() });
      await expect.poll(() => master(page)).toBeLessThan(-60);
      await page.evaluate(async ([p, target, ms]) => {
        const seen = (window as unknown as { __said: string[] }).__said = [];
        new MutationObserver(all => all.forEach(({ addedNodes }) => addedNodes.forEach(node => { if (node instanceof HTMLElement) seen.push(node.innerText); }))).observe(document.body, { childList: true, subtree: true });
        const open = (window as unknown as { electronAPI: { tools: { execute(m: string, a: unknown): Promise<unknown> } } }).electronAPI.tools.execute('project_open', { path: p, nonce: Math.random() });
        await new Promise(next => setTimeout(next, ms as number));
        document.querySelector<HTMLElement>(target as string)?.click();
        await open;
      }, [path, selector, wait] as const);
    };
    const said = () => page.evaluate(() => (window as unknown as { __said: string[] }).__said.join('\n'));
    for (const wait of [1, 5, 10, 20, 30, 45, 60, 90, 150]) {
      await reopenAndPress('[data-testid="deck-play-button"]', wait);
      await expect.poll(async () => (await master(page)) > -60 ? 'heard' : (await said()).includes(OPENING) ? 'said' : 'nothing', { message: `Play ${wait} ms after opening began`, timeout: 4_000 }).not.toBe('nothing');
      expect(await said()).not.toContain('Playback Failed');
    }

    for (const wait of [1, 10, 20, 45, 90]) {
      await reopenAndPress(`[data-scene-id="${empty}"]`, wait);
      await page.waitForTimeout(1_500);
      const shown = await page.locator('[data-scene-id][data-active="true"]').first().getAttribute('data-scene-id');
      expect(shown, `page and engine agree, pressed at ${wait} ms`).toBe((await project(page)).active_scene_id);
      if (shown !== empty) expect(await said(), `a lost choice at ${wait} ms is said`).toMatch(/Choose the scene again|Scene change failed/i);
    }
  });
});
