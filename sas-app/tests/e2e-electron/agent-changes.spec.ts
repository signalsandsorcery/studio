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

  test('an agent finds a track by its exact name beside a longer one, and a track named Muted', async ({ page }) => {
    const app = await workstation(page);
    await app.create('Names');
    const ids: Record<string, string> = {};
    for (const name of ['Synth Lead', 'Synth Lead 2', 'Muted']) {
      const made = await agent.execute('dsl_track_create', { name, role: 'lead' });
      expect(made, `create ${name}`).toMatchObject({ success: true });
      ids[name] = String(made.guid ?? made.changes?.trackId);
    }
    expect(new Set(Object.values(ids)).size, 'three tracks, three ids').toBe(3);
    const row = (name: string) => page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${ids[name]}"]`);
    const muted = (name: string) => row(name).getByTestId('sdk-mute-button');

    // The whole name of one track, while another track's name contains it.
    expect(await agent.execute('dsl_track_mute', { trackId: 'Synth Lead', mute: true }), 'Synth Lead by name')
      .toMatchObject({ success: true, changes: { trackId: ids['Synth Lead'], muted: true } });
    // Case and outer spaces are ignored.
    expect(await agent.execute('dsl_track_solo', { trackId: '  synth lead 2 ', solo: true }), 'Synth Lead 2 by name')
      .toMatchObject({ success: true, changes: { trackId: ids['Synth Lead 2'], soloed: true } });
    // A name that is also a state word.
    expect(await agent.execute('dsl_track_mute', { trackId: 'Muted', mute: true }), 'Muted by name')
      .toMatchObject({ success: true, changes: { trackId: ids['Muted'], muted: true } });
    expect(await agent.execute('dsl_track_rename', { trackId: 'muted', name: 'Loud' }), 'Muted renamed by name')
      .toMatchObject({ success: true, changes: { trackId: ids['Muted'], oldName: 'Muted', newName: 'Loud' } });
    // The id still wins, and an unknown name is refused.
    expect(await agent.execute('dsl_track_mute', { trackId: ids['Synth Lead'], mute: false }), 'by id')
      .toMatchObject({ success: true, changes: { trackId: ids['Synth Lead'], muted: false } });
    expect((await agent.execute('dsl_track_mute', { trackId: 'Synth Lead 3', mute: true })).success, 'an unknown name').toBe(false);

    // What the musician sees: the right rows changed.
    await expect(muted('Synth Lead'), 'Synth Lead is unmuted again').toHaveAttribute('title', 'Mute track');
    await expect(muted('Muted'), 'the renamed track stays muted').toHaveAttribute('title', 'Unmute track');
    await expect(row('Synth Lead 2').getByTestId('sdk-solo-button'), 'Synth Lead 2 is soloed').toHaveAttribute('title', 'Unsolo track');
    const listed = (await agent.execute('dsl_list_tracks')).changes?.tracks as { name: string }[];
    expect(listed.map(t => t.name).sort()).toEqual(['Loud', 'Synth Lead', 'Synth Lead 2']);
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
