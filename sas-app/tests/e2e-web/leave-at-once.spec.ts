/** The page is loaded again or closed in the same moment as the last change, also with a second tab on the song: the change is in the song. */
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, openPanel, project, tracks } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { launchStudio } from './helpers/studio-harness';

const row = (page: Page) => page.getByTestId('accordion-section-synths').getByTestId('sdk-track-row-wrapper').first();
const grid = (page: Page) => row(page).getByTestId('sdk-pr-grid');
const prompt = (page: Page) => row(page).getByTestId('sdk-prompt-input');
const sceneName = (page: Page) => page.getByTestId('vertical-scene-nav-scene').first().getByPlaceholder('Scene Name');
const synths = (page: Page) => openPanel(page, 'synths');
const drawer = async (page: Page): Promise<void> => {
  await synths(page);
  if (await grid(page).isVisible()) return;
  await row(page).getByTestId('sdk-plugin-button').click();
  await row(page).getByTestId('sdk-drawer-tab-edit').click();
  await expect(grid(page)).toBeVisible();
  await expect.poll(() => row(page).getByTestId('sdk-pr-note').count()).toBeGreaterThan(0);
};
/** The fader is pulled down by a hand that has not let go for long when the page is gone. */
const pull = async (page: Page): Promise<void> => {
  const slider = row(page).locator('input[type="range"]').first();
  await slider.hover(); // waits until the panel has unfolded; before, its rows still move
  const box = (await slider.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
  await page.mouse.down();
  // Two moves, further apart than the slider waits for the next: the first is stored at once, the last half a second later.
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2);
  await page.waitForTimeout(100);
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height / 2);
  await page.mouse.up();
};

type Calls = Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>;

const CHANGES = [
  { what: 'words', open: synths, change: (page: Page) => prompt(page).pressSequentially('warm'), shown: (page: Page) => prompt(page).inputValue() as Promise<unknown> },
  { what: 'a note', open: drawer, change: (page: Page) => grid(page).click({ position: { x: 160, y: 60 } }), shown: (page: Page) => row(page).getByTestId('sdk-pr-note').count() as Promise<unknown> },
  {
    what: 'a scene name',
    open: (page: Page) => openPanel(page, 'scenes'),
    change: async (page: Page) => { await sceneName(page).click(); await sceneName(page).fill('Evening'); },
    shown: (page: Page) => sceneName(page).inputValue() as Promise<unknown>,
  },
  { what: 'a volume', open: synths, change: pull, shown: (page: Page) => row(page).locator('input[type="range"]').first().inputValue() as Promise<unknown> },
];

async function song(page: Page): Promise<void> {
  const { plugin } = await openNewProject(page, 'Leave at once');
  const { id } = await plugin<{ id: string }>('createTrack', [{ name: 'Lead', role: 'lead' }]);
  await plugin('writeMidiClip', [id, { notes: [{ pitch: 64, startBeat: 0, durationBeats: 1, velocity: 100 }] }]);
}

/** Makes each change, leaves in the same moment, and lists what the next page does not have. */
async function lostBy(first: Page, leave: (page: Page) => Promise<Page>): Promise<string[]> {
  let page = first;
  const lost: string[] = [];
  for (const { what, open, change, shown } of CHANGES) {
    await open(page);
    const was = await shown(page);
    await change(page);
    const wanted = await shown(page);
    expect(wanted, `${what} on the page`).not.toEqual(was);
    page = await leave(page);
    await open(page);
    let after: unknown;
    for (let round = 0; round < 15 && (after = await shown(page).catch(() => undefined)) !== wanted; round++) await page.waitForTimeout(200);
    if (after !== wanted) lost.push(`${what}: ${JSON.stringify(after)} for ${JSON.stringify(wanted)}`);
  }
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('late-write'))), 'nothing is left waiting').toEqual([]);
  expect((await tracks(page)).length).toBe(1);
  return lost;
}

const again = async (page: Page): Promise<Page> => { await page.reload(); await apiReady(page); return page; };

test('leaving at once: the last words, note, name and volume are there after a reload @web', async ({ page }) => {
  test.setTimeout(120_000);
  await song(page);
  expect(await lostBy(page, again), 'changes that were lost').toEqual([]);
});

test('leaving at once: they are there after the tab was closed, also beside a second tab on the song @web', async ({ webContext, browserName }) => {
  test.skip(browserName === 'webkit', 'Playwright closes a WebKit page without telling it');
  test.setTimeout(180_000);
  const beside = await webContext.newPage();
  await launchStudio(beside, { e2eTestMode: true });
  await song(beside);
  const opened = async (): Promise<Page> => {
    const page = await webContext.newPage();
    await launchStudio(page, { e2eTestMode: true });
    return page;
  };
  expect(await lostBy(await opened(), async (page) => {
    // The page is told that it goes, as by a hand on the tab's cross. The next one opens a moment later: another process sees the notes then.
    const closed = page.waitForEvent('close');
    await page.close({ runBeforeUnload: true });
    await closed;
    await beside.waitForTimeout(500);
    return opened();
  }), 'changes that were lost').toEqual([]);
  // The tab that stayed open is behind now, and says so before it is edited.
  await expect(beside.getByTestId('other-tab-notice')).toContainText('This project changed in another tab');
});

/** Ends the page's process at once: the page is told nothing. */
const end = async (page: Page, browserName: string): Promise<void> => {
  const ended = page.waitForEvent('crash');
  // Playwright has no call for this in WebKit: the browser's own command.
  if (browserName === 'webkit') void (page as unknown as { _connection: { toImpl(of: Page): { delegate: { _session: { send(command: string): Promise<unknown> } } } } })._connection.toImpl(page).delegate._session.send('Page.crash').catch(() => undefined);
  else void page.goto('chrome://crash').catch(() => undefined);
  await ended;
  if (browserName !== 'webkit') await page.close(); // in WebKit an ended page cannot be closed: Playwright waits for its answer
};

test('leaving at once: they are there after the browser ended the page a moment later, each one Undo step; Escape in a name leaves nothing @web', async ({ webContext, browserName }) => {
  test.setTimeout(180_000);
  const beside = await webContext.newPage();
  await launchStudio(beside, { e2eTestMode: true });
  await song(beside);
  /** Ends the page and opens the next. WebKit makes no new tab for a while after a page's process ended, so that one is there before. */
  const afterEnd = async (page: Page): Promise<Page> => {
    const next = await webContext.newPage();
    await end(page, browserName);
    const from = Date.now();
    await launchStudio(next, { e2eTestMode: true, dismissModal: false });
    await apiReady(next);
    const took = Date.now() - from;
    console.log(`MEASURED ${browserName}: the next page was ready after ${took} ms`);
    expect(took, 'the ended page keeps the next one from nothing').toBeLessThan(4000); // a page waits 5 s at most for the edits of another open one
    return next;
  };
  let page = await webContext.newPage();
  await launchStudio(page, { e2eTestMode: true });
  expect(await lostBy(page, async (left) => { await left.waitForTimeout(300); return page = await afterEnd(left); }), 'changes that were lost').toEqual([]);

  // A note drawn and not stored yet: the next page draws it, as one step that Undo takes back. The steps before went with the page.
  const undo = () => page.evaluate(() => (window.electronAPI as unknown as Calls).undo.undo());
  const notes = () => row(page).getByTestId('sdk-pr-note').count();
  await drawer(page);
  const before = await notes();
  await grid(page).click({ position: { x: 220, y: 60 } });
  await expect.poll(notes).toBe(before + 1);
  page = await afterEnd(page);
  await drawer(page);
  await expect.poll(notes).toBe(before + 1);
  const volume = await row(page).locator('input[type="range"]').first().inputValue();
  expect(await undo()).toMatchObject({ ok: true });
  await expect.poll(notes).toBe(before);
  expect(await undo(), 'one step').toMatchObject({ ok: false });
  expect(await row(page).locator('input[type="range"]').first().inputValue(), 'nothing else went back').toBe(volume);

  await openPanel(page, 'scenes');
  await sceneName(page).click();
  await sceneName(page).fill('Night');
  await sceneName(page).press('Escape');
  page = await afterEnd(page);
  await openPanel(page, 'scenes');
  await expect(sceneName(page)).toHaveValue('Evening');
});

test('the notes of changes on their way are no Undo steps: words, a drawn phrase, a pull and a name leave the steps they always did @web', async ({ page }) => {
  await song(page);
  const undo = () => page.evaluate(() => (window.electronAPI as unknown as Calls).undo.undo()) as Promise<{ ok: boolean; label?: string }>;
  /** The names of the steps that the last change left, newest first. All before it are taken back already. */
  const steps = async (): Promise<unknown[]> => {
    await page.waitForTimeout(1000); // everything is stored
    const all: unknown[] = [];
    for (let step = await undo(); step.ok; step = await undo()) all.push(step.label ?? 'a step');
    return all;
  };
  await again(page); // the history of a song ends with its page
  const left: Record<string, unknown[]> = {};
  for (const { what, open, change } of CHANGES) {
    await open(page);
    if (what === 'a note') for (const x of [100, 130]) await grid(page).click({ position: { x, y: 60 } });
    await change(page);
    if (what === 'a scene name') await sceneName(page).press('Enter');
    left[what] = await steps();
  }
  expect(left).toEqual({ words: [], 'a note': ['Write notes'], 'a scene name': ['Rename scene'], 'a volume': ['Change track volume'] });
});

test('leaving at once: they are there when the last write of the closed page arrives after the next one has read the song @web', async ({ page }) => {
  // Between two processes that is a matter of luck. Here the project's mark changes at the moment of the next page's first own write.
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('arrives-late')) return;
    sessionStorage.removeItem('arrives-late');
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (this: IDBFactory, ...args: Parameters<typeof open>) {
      const mark = Object.keys(localStorage).find((key) => key.includes('writer-revision'));
      if (args[0] === 'sas-studio-writers' && mark) {
        IDBFactory.prototype.open = open;
        localStorage.setItem(mark, crypto.randomUUID());
        sessionStorage.setItem('arrived-late', 'yes');
      }
      return open.apply(this, args);
    };
  });
  await song(page);
  await synths(page);
  await prompt(page).pressSequentially('warm');
  await page.evaluate(() => sessionStorage.setItem('arrives-late', 'yes'));
  await again(page);
  await synths(page);
  await expect(prompt(page)).toHaveValue('warm');
  expect(await page.evaluate(() => sessionStorage.getItem('arrived-late')), 'it did arrive late').toBe('yes');
  await expect(page.getByTestId('other-tab-notice')).toHaveCount(0);
});

/** Asks for the edits in one moment, waits for none, and loads the page again in the same moment. */
const askAndGo = async (page: Page, edits: Array<[path: string, ...args: unknown[]]>): Promise<void> => {
  const gone = page.waitForEvent('load');
  await page.evaluate((all) => {
    for (const [path, ...args] of all) {
      const [area, call] = path.split('.');
      void (window.electronAPI as unknown as Calls)[area][call](...args).catch(() => undefined);
    }
    location.reload();
  }, edits);
  await gone;
  await apiReady(page);
};
const SYNTHS = '@signalsandsorcery/synth-generator';
interface Song { tempo: number; scenes: Array<{ id: string; bars: number; timeSignature?: string; chords?: string }>; tracks: Array<{ id: string; name: string; fx: number }> }
const songNow = (page: Page): Promise<Song> => page.evaluate(async (synth) => {
  const api = window.electronAPI as unknown as Calls;
  const { project } = await api.projectBinding.getCurrentProject() as { project: { id: string; tempo: number; activeSceneId: string; scenes: Array<{ id: string; bars: number; chordProgression?: { key?: { tonic: string } } }> } };
  const tracks = await api.pluginHost.invoke(synth, 'getPluginTracks', []) as Array<{ id: string; name: string }>;
  const fx = await Promise.all(tracks.map(({ id }) => api.pluginHost.invoke(synth, 'getTrackExternalFx', [id]) as Promise<unknown>));
  return {
    tempo: project.tempo,
    scenes: project.scenes.map(({ id, bars, chordProgression }) => ({ id, bars, chords: chordProgression?.key?.tonic })),
    tracks: tracks.map(({ id, name }, i) => ({ id, name, fx: (JSON.stringify(fx[i]).match(/"enabled"/g) ?? []).length })),
  };
}, SYNTHS);

test('leaving at once: tempo, length, chords, scenes, tracks, effects and the arrangement @web', async ({ page, browserName, diagnostics }) => {
  test.setTimeout(120_000);
  await song(page);
  const { scenes: [scene], tracks: [lead] } = await songNow(page);
  const panel = (method: string, ...args: unknown[]): [string, ...unknown[]] => ['pluginHost.invoke', SYNTHS, method, args];

  await askAndGo(page, [
    ['projectBinding.saveTempo', 97],
    ['projectBinding.saveSceneChordProgression', { sceneId: scene.id, chordProgression: { key: { tonic: 'E', mode: 'minor' }, chords: ['E:min', 'C:maj'] } }],
    ['projectBinding.createScene', 'Chorus'],
    panel('createTrack', { name: 'Pluck' }),
    panel('loadTrackExternalFx', lead.id, 'web-reverb'),
  ]);
  let now = await songNow(page);
  expect(now).toMatchObject({ tempo: 97, scenes: [{ id: scene.id, chords: 'E' }, {}], tracks: [{ id: lead.id, fx: 1 }, { name: 'Pluck' }] });
  expect(now.tracks).toHaveLength(2);

  const view = () => page.evaluate(async () => {
    const api = window.electronAPI as unknown as Calls;
    const { project } = await api.projectBinding.getCurrentProject() as { project: { id: string } };
    const { data: { doc } } = await api.arrangement.enterMode(project.id) as { data: { doc: { id: string; instances: Record<string, unknown> } } };
    return { id: doc.id, sections: Object.keys(doc.instances) };
  });
  const before = await view();
  expect(before.sections).toHaveLength(2);
  await askAndGo(page, [
    ['arrangement.applyOps', before.id, [{ op: 'delete_instance', instanceId: before.sections[0] }], 'Delete'],
    panel('deleteTrack', now.tracks[1].id),
  ]);
  expect((await view()).sections, 'the arrangement').toEqual([before.sections[1]]);
  now = await songNow(page);
  expect(now.tracks.map(({ id }) => id)).toEqual([lead.id]);

  await askAndGo(page, [['scene.setBars', scene.id, 8], ['projectBinding.deleteScene', now.scenes[1].id]]);
  now = await songNow(page);
  expect(now.scenes).toMatchObject([{ id: scene.id, bars: 8 }]);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((key) => key.includes('late-write'))), 'nothing is left waiting').toEqual([]);
  // WebKit refuses what a page still waits for when it goes, sometimes in these words and without a line of ours. Every change is there all the same.
  if (browserName === 'webkit') diagnostics.pageErrors.splice(0, Infinity, ...diagnostics.pageErrors.filter((text) => !/^(InvalidStateError: )?Context is stopped\.?$/.test(text)));
});

test('leaving at once: the last value chosen in an effect\'s window is there after a reload, for a panel and for a track @web', async ({ page, webLabUrl }) => {
  test.setTimeout(120_000);
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const synth = '@signalsandsorcery/synth-generator';
  const call = (method: string, ...args: unknown[]): Promise<unknown> => page.evaluate(([plugin, name, given]) =>
    (window as unknown as { electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> } } }).electronAPI.pluginHost.invoke(plugin, name, given),
  [synth, method, args] as const);
  const { active_scene_id: scene } = await project(page);
  const { id } = await call('createTrack', { name: 'Low', meta: { presetId: 'bass-sub-sine' } }) as { id: string };
  await call('loadPanelBusFx', scene, 'web-delay');
  await call('loadTrackExternalFx', id, 'web-delay');
  const length = page.getByTestId('web-fx-editor').getByRole('combobox', { name: 'Length' });
  for (const [show, about] of [['showPanelBusFxEditor', scene], ['showTrackExternalFxEditor', id]] as const) {
    await call(show, about, 0);
    await expect(length.locator('option:checked')).toHaveText('1/8 dotted');
    // Three choices and the reload in one go: none of them can be stored before the page is left.
    await Promise.all([page.waitForNavigation(), length.evaluate((select: HTMLSelectElement) => {
      for (const label of ['1/4', '1/32', '1/16 triplet']) {
        select.value = [...select.options].find((option) => option.text === label)!.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      window.location.reload();
    })]);
    await apiReady(page);
    await call(show, about, 0);
    await expect(length.locator('option:checked'), show).toHaveText('1/16 triplet');
  }
});
