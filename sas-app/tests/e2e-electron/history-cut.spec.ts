import { expect, test } from './fixtures/electron-fixture';
import { engine } from './engine-call';
import { isolated } from './isolated-profile';
import { compose, PARTS, tool } from './tones';

test.describe('A history longer than the project keeps in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(280_000);

  test('Undo goes back through every step that is kept, and then the page says that the older ones are gone', async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]!]);
    // The engine shortens the history when it holds twice what it keeps (1,000 steps), at the next save.
    const refused = await page.evaluate(async () => {
      const { tools } = (window as unknown as { electronAPI: { tools: { execute(name: string, params: object): Promise<{ result?: { success: boolean } }> } } }).electronAPI;
      const begun = performance.now();
      for (let edit = 0; edit < 2_300; edit++) {
        const reply = await tools.execute('dsl_set_tempo', { bpm: 100 + (edit % 40), nonce: Math.random() });
        if (!reply.result?.success) return `edit ${edit}: ${JSON.stringify(reply)}`;
      }
      console.log(`2,300 edits took ${Math.round(performance.now() - begun)} ms`);
      return '';
    });
    expect(refused).toBe('');
    await tool(page, 'project_save', { nonce: Math.random() });
    const { firstSeq, undoDepth } = await engine('intent.history', { limit: 1 }) as { firstSeq: number; undoDepth: number };
    expect(firstSeq, 'the history was cut').toBeGreaterThan(1);
    const undone = await page.evaluate(async () => {
      const { undo } = (window as unknown as { electronAPI: { undo: { undo(): Promise<{ ok: boolean }> } } }).electronAPI.undo;
      let steps = 0;
      while (steps < 5_000 && (await undo()).ok) steps++;
      return steps;
    });
    expect(undone).toBe(undoDepth);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.getByText('The older steps are no longer kept.')).toBeVisible();
  });
});
