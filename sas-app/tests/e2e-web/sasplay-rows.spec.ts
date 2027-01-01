/** A song saved to a file opens elsewhere with its rows as they were: their order, and voices as one group. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, openPanel, project, rows } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

const BASS = '@signalsandsorcery/bass-generator';
type Lab = { __saved?: number[]; electronAPI: {
  binding: { saveProjectAs(): Promise<{ success: boolean }>; openProjectFile(): Promise<{ success: boolean }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> };
} };

test('a saved file keeps the order of the rows and a group of voices, also after a reload @web', async ({ page }) => {
  await page.addInitScript(() => {
    window.prompt = () => 'Rows copy';
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob) => {
      if (blob.type === 'application/vnd.sasplay') void blob.arrayBuffer().then((b) => { (window as unknown as Lab).__saved = Array.from(new Uint8Array(b)); });
      return make(blob);
    };
  });
  const { plugin } = await openNewProject(page, 'Rows');
  const bass = <T>(method: string, ...args: unknown[]) => page.evaluate(({ id, method, args }) =>
    (window as unknown as Lab).electronAPI.pluginHost.invoke(id, method, args) as Promise<T>, { id: BASS, method, args });
  const ids: string[] = [];
  for (const name of ['One', 'Two', 'Three']) ids.push((await plugin<{ id: string }>('createTrack', [{ name, role: 'lead' }])).id);
  await plugin('reorderTracks', [[ids[2], ids[0], ids[1]]]);
  const scene = (await project(page)).active_scene_id;
  const low = await bass<{ id: string }>('createTrack', { name: 'Low', role: 'bass' });
  const high = await bass<{ id: string }>('createTrack', { name: 'High', role: 'bass' });
  for (const [i, track] of [low, high].entries()) {
    await bass('setSceneData', scene, `track:${track.id}:bassVoice`, { groupId: low.id, voiceIndex: i, partition: 'split', label: `voice ${i}` });
  }

  expect(await page.evaluate(() => (window as unknown as Lab).electronAPI.binding.saveProjectAs())).toMatchObject({ success: true });
  await expect.poll(() => page.evaluate(() => (window as unknown as Lab).__saved?.length ?? 0)).toBeGreaterThan(0);
  const file = Buffer.from(await page.evaluate(() => (window as unknown as Lab).__saved!));

  // A browser that never saw the song.
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload();
  await apiReady(page);
  await openNewProject(page, 'Empty');
  expect(await rows(page)).toEqual([]);
  const chosen = page.waitForEvent('filechooser').then((dialog) => dialog.setFiles({ name: 'rows.sasplay', mimeType: 'application/zip', buffer: file }));
  const [opened] = await Promise.all([page.evaluate(() => (window as unknown as Lab).electronAPI.binding.openProjectFile()), chosen]);
  expect(opened).toMatchObject({ success: true });

  for (const when of ['opened', 'reloaded']) {
    await openPanel(page, 'synths');
    await expect.poll(async () => (await rows(page)).map((row) => row.name).filter((name) => ['One', 'Two', 'Three'].includes(name)), when)
      .toEqual(['Three', 'One', 'Two']);
    // The Bass panel is not on the Web, but a song that comes from Desktop keeps what belongs to it.
    for (const [i, track] of [low, high].entries()) {
      expect(await bass('getSceneData', scene, `track:${track.id}:bassVoice`), `${when}: the voices are one group`).toMatchObject({ groupId: low.id, voiceIndex: i });
    }
    if (when === 'opened') await page.reload();
  }
});
