import { writeFileSync } from 'node:fs';
import { keepCalls, whySilent } from './engine-calls';
import { expect, test } from './fixtures/electron-fixture';
import { project, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { allow, compose, panel, PARTS, type Studio, tone, tool } from './tones';

/** An agent makes a scene and chooses it. The musician presses Play before the page has read the song again. */
test.describe('Play in a scene that was just made, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('it is heard, pressed once or twice; without any scene the page says to choose one', async ({ page, electronApp }, info) => {
    await keepCalls(electronApp);
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const notice = page.getByRole('status').filter({ hasText: 'Choose a scene first' });
    const heard: string[] = [];
    for (const presses of [1, 1, 2]) {
      const scene = String((await tool(page, 'scene_create', { name: `New ${heard.length}` })).sceneId);
      const file = info.outputPath(`new-${heard.length}.wav`);
      writeFileSync(file, tone(480, 0.1));
      const { id } = await panel(page, SYNTH, scene, 'createTrack', { name: 'pad', role: 'pads' }) as { id: string };
      await panel(page, SYNTH, scene, 'setTrackInstrumentSampler', id, { name: 'pad', zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
      await panel(page, SYNTH, scene, 'writeMidiClip', id, { notes: [{ pitch: 60, velocity: 100, startBeat: 0, durationBeats: 16 }] });
      await tool(page, 'deck_stop_all', { nonce: Math.random() });
      await expect(page.getByTestId('deck-play-button').first()).not.toHaveAttribute('title', /stop/i);
      // In the page itself, so that nothing else happens between the choice and the press. The press comes as soon as the
      // deck was told to show the scene; the page can still be without the scene's own data then.
      const wait = await page.evaluate(async ([sceneId, count]) => {
        const { tools, masterMonitor } = (window as unknown as Studio).electronAPI;
        await tools.execute('scene_activate', { sceneId, nonce: Math.random() });
        const button = document.querySelector<HTMLElement>('[data-testid="deck-play-button"]')!;
        for (const end = performance.now() + 300; !/scene first/i.test(button.title) && performance.now() < end;) await new Promise(next => setTimeout(next, 1));
        const from = performance.now();
        for (let i = 0; i < count; i++) button.click();
        while (performance.now() - from < 3_000 && Math.max(...Object.values(await masterMonitor.getLevels()).filter(value => typeof value === 'number')) < -60) await new Promise(next => setTimeout(next, 10));
        return Math.round(performance.now() - from);
      }, [scene, presses] as const);
      heard.push(wait < 1_500 ? 'heard' : `${wait} ms\n${await whySilent(electronApp, page)}`);
      expect((await project(page)).active_scene_id).toBe(scene);
    }
    expect(heard).toEqual(['heard', 'heard', 'heard']);
    await expect(notice).toHaveCount(0);

    await tool(page, 'deck_stop_all', { nonce: Math.random() });
    await allow(electronApp); // a scene's deletion asks first
    for (const { id } of (await project(page)).scenes) await tool(page, 'scene_delete', { sceneId: id });
    expect((await project(page)).scenes).toEqual([]);
    await page.getByTestId('deck-play-button').first().click();
    await expect(notice).toBeVisible();
  });
});
