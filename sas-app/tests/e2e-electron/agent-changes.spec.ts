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
});
