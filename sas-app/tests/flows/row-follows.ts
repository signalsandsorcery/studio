import { expect, type Page } from '@playwright/test';
import { loadedOnce, openPanel, rows, SYNTH, type Studio } from './studio-page';

/** How one host makes a track of the active scene. */
export interface RowHost {
  create(name: string): Promise<string>;
}

/**
 * Start from a new project with one empty scene. Something other than the row's own controls changes a track's volume,
 * pan, Mute and Solo; the row on the page follows each one, without a reload, and the other track's row stays.
 */
export async function exerciseRowFollows(page: Page, host: RowHost): Promise<void> {
  const [one] = [await host.create('One'), await host.create('Two')];
  await expect.poll(async () => (await rows(page)).map(row => row.name)).toEqual(['One', 'Two']);
  await openPanel(page, 'synths');
  const withoutReload = await loadedOnce(page);
  const set = (method: string, value: number | boolean) => page.evaluate(async ([plugin, name, id, to]) => {
    const api = (window as unknown as Studio).electronAPI;
    const { project } = await api.projectBinding.getCurrentProject();
    const reply = await api.pluginHost.invoke(plugin, name, [id, to], project.active_scene_id);
    if (JSON.stringify(reply ?? null).includes('__sasPluginError')) throw Error(`${name}: ${JSON.stringify(reply)}`);
  }, [SYNTH, method, one, value] as const);
  const row = (at: number) => page.getByTestId('sdk-track-row-wrapper').nth(at);
  const slider = (at: number, title: string) => row(at).locator(`[title^="${title}:"] input[type=range]`).first();
  const other = async () => [(await rows(page))[1], await slider(1, 'Volume').inputValue(), await slider(1, 'Pan').inputValue()];
  const untouched = await other();
  const follow = { timeout: 5_000 };

  await set('setTrackVolume', 0.5);
  await expect.poll(async () => Number(await slider(0, 'Volume').inputValue()), { ...follow, message: 'the volume slider follows' }).toBeCloseTo(0.5, 2);
  await set('setTrackPan', -0.5);
  await expect.poll(async () => Number(await slider(0, 'Pan').inputValue()), { ...follow, message: 'the pan slider follows' }).toBeCloseTo(-0.5, 2);
  for (const [method, field] of [['setTrackMute', 'muted'], ['setTrackSolo', 'soloed']] as const) {
    for (const on of [true, false]) {
      await set(method, on);
      await expect.poll(async () => (await rows(page))[0]?.[field], { ...follow, message: `${field} ${on} is shown` }).toBe(on);
    }
  }
  // Each change left the others as they were.
  expect(Number(await slider(0, 'Volume').inputValue())).toBeCloseTo(0.5, 2);
  expect(Number(await slider(0, 'Pan').inputValue())).toBeCloseTo(-0.5, 2);
  expect(await other(), 'the other track is untouched').toEqual(untouched);
  await withoutReload();
}
