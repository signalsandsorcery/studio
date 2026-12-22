import { expect, test } from './fixtures/electron-fixture';
import CliHttpHelper from './fixtures/http-helper';
import { workstation } from '../flows/edit-history';
import { isolated } from './isolated-profile';

const agent = new CliHttpHelper();

test.describe('What an agent changes, the musician sees and hears', () => {
  test.skip(!isolated, 'Dedicated isolated native CI runner required');

  test('the tempo display follows an agent, Undo and Redo', async ({ page }) => {
    const app = await workstation(page);
    await app.create('Tempo');
    const shows = (bpm: string, when: string) =>
      expect(page.getByTestId('bpm-display'), when).toHaveAttribute('data-bpm', bpm, { timeout: 5000 });
    await shows('120', 'a new project');
    expect((await agent.execute('dsl_set_tempo', { bpm: 123 })).success).toBe(true);
    await shows('123', 'after an agent sets the tempo');
    await app.tempo(137);
    await shows('137', 'after a second change');
    expect(await app.step('undo')).toBe(true);
    await shows('123', 'after Undo');
    expect(await app.step('redo')).toBe(true);
    await shows('137', 'after Redo');
  });

  test('play_scene plays the scene it is given by id, and refuses an unknown one', async ({ page }) => {
    const app = await workstation(page);
    const first = await app.create('Two scenes');
    await app.add('First kick');
    const second = await app.secondScene();
    await app.add('Second kick');
    expect(await agent.execute('play_scene', { sceneId: first.scene })).toMatchObject({ success: true, changes: { sceneId: first.scene } });
    expect(await agent.execute('play_scene', { sceneId: second })).toMatchObject({ success: true, changes: { sceneId: second } });
    expect((await agent.execute('play_scene', { sceneId: 'Nowhere' })).success).toBe(false);
  });

  test('a scene an agent makes active stays active: the deck follows it and sends nothing', async ({ page, electronApp }) => {
    const app = await workstation(page);
    await app.create('Agent scenes');
    // From here on, every deck:setActiveScene the page sends is recorded, then handled as usual.
    await electronApp.evaluate(({ ipcMain }) => {
      type Handler = (event: unknown, request: { contentId: string }) => unknown;
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Handler> })._invokeHandlers;
      const handle = handlers.get('deck:setActiveScene');
      if (!handle) throw new Error('deck:setActiveScene has no handler');
      const sent: string[] = [];
      (globalThis as unknown as { deckWrites: string[] }).deckWrites = sent;
      handlers.set('deck:setActiveScene', (event, request) => {
        sent.push(request.contentId);
        return handle(event, request);
      });
    });
    const deckWrites = () => electronApp.evaluate(() => (globalThis as unknown as { deckWrites: string[] }).deckWrites);
    const deckShows = (scene: string, when: string) =>
      expect(page.locator(`[data-testid="vertical-scene-nav-scene"][data-scene-id="${scene}"]`), when).toHaveAttribute('data-active', 'true', { timeout: 5000 });

    // The page reacts to a new scene for a moment (it used to send the old scene 150 ms later): the agent activates
    // at several points of that moment, and its next command must land in the scene it activated.
    for (const [name, gap] of [['Verse', 0], ['Chorus', 100], ['Bridge', 140], ['Outro', 180]] as const) {
      const made = await agent.execute('scene_create', { name });
      expect(made, `create ${name}`).toMatchObject({ success: true });
      const scene = made.changes?.sceneId as string;
      await page.waitForTimeout(gap);
      expect(await agent.execute('scene_activate', { sceneId: scene }), `activate ${name}`).toMatchObject({ success: true });
      await deckShows(scene, `the deck follows the agent to ${name}`);
      expect(await agent.execute('dsl_track_create', { name: `${name} lead`, role: 'lead' }), `the agent's track lands in ${name}`)
        .toMatchObject({ success: true, changes: { sceneId: scene } });
      expect((await app.read()).scene, `${name} is still the project's scene`).toBe(scene);
    }
    // A deck write is sent 150 ms after its cause: leave room for a late one before counting.
    await page.waitForTimeout(600);
    expect(await deckWrites(), 'a deck that only follows sends no deck:setActiveScene').toEqual([]);
  });
});
