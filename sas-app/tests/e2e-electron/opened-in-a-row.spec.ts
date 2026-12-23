import type { ElectronApplication, Page } from '@playwright/test';
import { project, SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated, isolatedWithPlugins } from './isolated-profile';
import { compose, heard, panel, PARTS, play, silent, tool } from './tones';

/** Two songs opened one right after the other: the second one is open, and nothing of the first is left in it. */

type Doors = { electronAPI: {
  binding: { openProject(id: string): Promise<{ success?: boolean; error?: string }> };
  tools: { execute(method: string, params: unknown): Promise<{ error?: string; result?: { success: boolean; error?: string } }> };
  undo: { undo(): Promise<{ ok: boolean; error?: string }>; redo(): Promise<{ ok: boolean }> };
} };
type Song = { id: string; path: string; sceneId: string; name: string; tracks: string[] };

/** Two double-clicks in Finder. */
const finder = (app: ElectronApplication, gap: number, paths: string[]) => app.evaluate(async ({ app }, [gap, paths]) => {
  for (const path of paths) { app.emit('open-file', { preventDefault: () => undefined }, path); await new Promise(resolve => setTimeout(resolve, gap)); }
}, [gap, paths] as const);

async function song(page: Page, fileFor: (name: string) => string, name: string, parts: typeof PARTS | readonly [typeof PARTS[1]], withPlugin: boolean): Promise<Song> {
  const { sceneId, ids } = await compose(page, file => fileFor(`${name}-${file}`), [...parts]);
  if (withPlugin) {
    await expect.poll(async () => ((await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[]).map(({ name }) => name), { timeout: 60_000 }).toContain('Surge XT');
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: `${name} Surge`, role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }] });
    ids.push(id);
  }
  await tool(page, 'scene_rename', { sceneId, newName: `${name} scene` }); // the song's last step
  await tool(page, 'project_save', { nonce: Math.random() });
  const { id, path } = await project(page) as unknown as { id: string; path: string };
  return { id, path, sceneId, name, tracks: ids };
}

for (const withPlugin of [false, true]) {
  test.describe(`Two songs opened in a row${withPlugin ? ', the first with Surge XT' : ''}`, () => {
    test.skip(!(withPlugin ? isolatedWithPlugins : isolated), withPlugin ? 'Needs the installed Surge XT' : 'Dedicated isolated native runner required');
    test.setTimeout(170_000);

    test('the second is open, sounds, undoes and looks as if the first had never been asked for', async ({ page, electronApp }, info) => {
      const first = await song(page, name => info.outputPath(name), 'Alpha', PARTS, withPlugin);
      const second = await song(page, name => info.outputPath(name), 'Beta', [PARTS[1]], false);
      const names = () => page.locator('[data-scene-id] input[aria-label="Scene name"]').evaluateAll(fields => fields.map(field => (field as HTMLInputElement).value).join(', '));
      await tool(page, 'scene_activate', { sceneId: second.sceneId, nonce: Math.random() });
      await play(page);
      const alone = (await heard(page, 1)).level;
      expect(alone).toBeGreaterThan(-60);
      await play(page);

      for (const door of ['finder', 'page', 'tool'] as const) for (const gap of withPlugin ? [0, 400] : [0, 30, 120, 400, 1000]) {
        const where = `${door}, ${gap} ms apart`;
        await tool(page, 'project_close', { nonce: Math.random() });
        if (door === 'finder') await finder(electronApp, gap, [first.path, second.path]);
        // Studio's own list takes no second press while a song opens, and a tool is told so: both ask again.
        else expect(await page.evaluate(async ([door, gap, a, b]) => {
          const { binding, tools } = (window as unknown as Doors).electronAPI;
          const open = async (song: Song): Promise<string> => {
            const reply = door === 'page' ? await binding.openProject(song.id) : await tools.execute('project_open', { path: song.path, nonce: Math.random() });
            return JSON.stringify(reply);
          };
          const one = open(a);
          await new Promise(resolve => setTimeout(resolve, gap));
          let two = await open(b);
          for (let i = 0; i < 200 && /still opening/i.test(two); i++) { await new Promise(resolve => setTimeout(resolve, 20)); two = await open(b); }
          await one;
          return two;
        }, [door, gap, first, second] as const), where).toContain('"success":true');
        await expect.poll(async () => (await project(page).catch(() => null) as unknown as Song | null)?.path, `${where}: the second is open`).toBe(second.path);
        await page.waitForTimeout(700);
        expect((await project(page) as unknown as Song).path, `${where}: the second is open`).toBe(second.path);
        await tool(page, 'scene_activate', { sceneId: second.sceneId, nonce: Math.random() });
        await expect.poll(names, `${where}: its scenes`).toContain('Beta scene');
        expect(await names(), `${where}: and only its`).not.toContain('Alpha');
        const tracks = await panel(page, '@signalsandsorcery/bass-generator', second.sceneId, 'getPluginTracks') as { id: string }[];
        expect(tracks.map(({ id }) => id), where).toEqual(second.tracks);
        await silent(page, `${where}: nothing plays by itself`);
        await play(page);
        expect(Math.abs((await heard(page, 1)).level - alone), `${where}: it sounds as it does alone`).toBeLessThan(0.3);
        await play(page);
        const undone = await page.evaluate(() => (window as unknown as Doors).electronAPI.undo.undo());
        expect(undone, where).toMatchObject({ ok: true });
        await expect.poll(names, `${where}: Undo takes back its own last step`).not.toContain('Beta scene');
        expect((await project(page) as unknown as Song).path).toBe(second.path);
        expect(await page.evaluate(() => (window as unknown as Doors).electronAPI.undo.redo())).toMatchObject({ ok: true });
        await expect.poll(names).toContain('Beta scene');
        await tool(page, 'project_save', { nonce: Math.random() });
      }
      // The first one is as it was saved.
      await tool(page, 'project_open', { path: first.path, nonce: Math.random() });
      await expect.poll(names).toContain('Alpha scene');
      expect(await names()).not.toContain('Beta');
    });
  });
}
