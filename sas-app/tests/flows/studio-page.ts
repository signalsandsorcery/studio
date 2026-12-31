import { expect, type Locator, type Page } from '@playwright/test';

// What both hosts' pages have in common, for the flows that started as the agent parity specs.
// A flow makes its edits through a small host adapter and reads the result here: Desktop's adapter calls
// the agent tools; Web has no tool door, so its adapter calls the page's own API. On both hosts the page follows
// by itself: a flow asserts that with `loadedOnce`, which fails when the page was loaded again on the way.

type Scene = {
  id: string; length_bars: number; time_signature?: string; genre?: string | null; contract_prompt?: string | null;
  chord_progression?: { key?: { tonic: string; mode: string }; chords?: unknown[] } | null;
};
type Project = { id: string; tempo: number; active_scene_id: string; scenes: Scene[] };
export type Studio = { electronAPI: {
  projectBinding: { getCurrentProject(): Promise<{ success: boolean; project: Project }> };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId?: string): Promise<unknown> };
} };

export const SYNTH = '@signalsandsorcery/synth-generator';

/** After a load or reload the page's API arrives a moment after the load event (seen on WebKit). */
export const apiReady = (page: Page) =>
  page.waitForFunction(() => !!(window as unknown as Partial<Studio>).electronAPI?.projectBinding);

/** The open project as the document has it. */
export const project = (page: Page) => page.evaluate(async () => {
  const { success, project } = await (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject();
  if (!success) throw Error('Expected a bound project');
  return project;
});

/** The active scene's tracks of one panel as the document has them, in order. */
export const tracks = (page: Page, plugin = SYNTH) => page.evaluate(async plugin => {
  const api = (window as unknown as Studio).electronAPI;
  const { project } = await api.projectBinding.getCurrentProject();
  const list = await api.pluginHost.invoke(plugin, 'getPluginTracks', [], project.active_scene_id);
  return (list as { id: string; name: string }[]).map(({ id, name }) => ({ id, name }));
}, plugin);

/** The musician's view: one entry per track row, top to bottom, with what its Mute and Solo buttons say. */
export const rows = (page: Page) => page.getByTestId('sdk-track-row-wrapper').evaluateAll(all => all.map(row => ({
  id: row.getAttribute('data-track-id'),
  // The row writes its name in a span that carries the same text as its title.
  name: [...row.querySelectorAll('[data-testid="sdk-track-content"] span[title]')]
    .find(span => span.getAttribute('title') === span.textContent)?.textContent ?? '',
  muted: row.querySelector('[data-testid="sdk-mute-button"]')?.getAttribute('title') === 'Unmute track',
  soloed: row.querySelector('[data-testid="sdk-solo-button"]')?.getAttribute('title') === 'Unsolo track',
})));

/**
 * Marks the document that is loaded now. The returned check fails when the page was loaded again since, so a flow
 * that passes it has seen its edits shown without a reload.
 */
export async function loadedOnce(page: Page): Promise<() => Promise<void>> {
  type Marked = { sasFlowLoadedOnce?: true };
  await page.evaluate(() => { (window as unknown as Marked).sasFlowLoadedOnce = true; });
  return async () => {
    if (!await page.evaluate(() => (window as unknown as Marked).sasFlowLoadedOnce === true)) {
      throw new Error('shown without a reload: the page was loaded again during the flow');
    }
  };
}

/**
 * Wait until a control has stayed in one place for a while. A panel moves its controls while it unfolds, and a hand that
 * takes hold of one then lands beside it.
 */
export async function standsStill(control: Locator): Promise<void> {
  let place = '';
  let since = Date.now();
  await expect.poll(async () => {
    const now = JSON.stringify(await control.boundingBox());
    if (now !== place) [place, since] = [now, Date.now()];
    return now !== 'null' && Date.now() - since >= 600;
  }, { message: 'the control stands still', intervals: [100] }).toBe(true);
}

/** On a phone the Web shows one panel at a time, behind a row of tabs. Anywhere else there are no tabs, and this does nothing. */
export async function showStage(page: Page, id: string): Promise<void> {
  const tab = page.getByTestId(`mobile-stage-tab-${id}`);
  if (await tab.isVisible()) await tab.click();
}

/**
 * Open one panel and wait until it has stopped sliding. A closed panel keeps its rows in the page, where a test can
 * read them, but a hand cannot reach them; and a row taken hold of while the panel moves is let go beside its target.
 */
export async function openPanel(page: Page, id: string): Promise<void> {
  await showStage(page, id);
  const panel = page.getByTestId(`accordion-section-${id}`);
  const header = panel.locator('[aria-expanded]').first();
  // Just after a load the page still moves: a press can go down on the header and come up beside it, and a scene without
  // chords opens its Contract panel in place of the one that was open. So: open, still, and still open.
  await expect(async () => {
    if ((await header.getAttribute('aria-expanded')) === 'false') await header.click();
    let last = '';
    await expect.poll(async () => {
      const was = last;
      last = JSON.stringify(await panel.boundingBox());
      return last !== 'null' && last === was;
    }, { message: `${id} is still`, intervals: [150] }).toBe(true);
    expect(await header.getAttribute('aria-expanded'), `${id} is open`).toBe('true');
  }).toPass({ timeout: 15_000 });
}
