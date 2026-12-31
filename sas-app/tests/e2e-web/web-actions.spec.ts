/** Calls of the page's own API that had no test of what they change: judged by the page, by the sound, and after a reload. */
import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { apiReady, openPanel, project, rows, SYNTH } from '../flows/studio-page';
import { expectProjectTitle } from '../flows/project-menu';
import { pulseLoop } from '../flows/sample-track';
import { answerFileChooser } from './helpers/file-chooser';
import { openNewProject } from './helpers/page-host';
import { launchStudio, startArrangement } from './helpers/studio-harness';
import { onlyOnDesktop } from './helpers/web-surface';

type Reply = { success: boolean; error?: string };
type Lab = { electronAPI: {
  arrangement: { clipboardGet(): Promise<unknown> };
  binding: { newProject(o: { name: string }): Promise<Reply & { projectId: string }>; listProjects(): Promise<unknown>; openProject(id: string): Promise<Reply>; removeProject(id: string): Promise<Reply>; openProjectFile(): Promise<Reply> };
  connection: { reconnect(): Promise<unknown> };
  deck: { play(): Promise<Reply>; stop(): Promise<Reply>; unmute(): Promise<Reply>; releaseAudioFocus(): Promise<Reply> };
  masterMonitor: { captureState(): Promise<{ fx: unknown[] }>; applyPersisted(snapshot?: unknown): Promise<Reply>; getLevels(): Promise<{ peakLeft: number; peakRight: number }> };
  pluginHost: { invoke(plugin: string, method: string, args?: unknown[]): Promise<unknown> };
  pluginManager: { list(): Promise<{ id: string }[]>; reorder(ids: string[]): Promise<Reply> };
  projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string } }>; saveSceneExtractionAudit(sceneId: string, audit: object): Promise<Reply> };
  scene: { acquireLevelStream(): Promise<Reply>; releaseLevelStream(): Promise<Reply>; onLevels(cb: () => void): () => void };
  setup: { restartAudioEngine(): Promise<Reply>; startAudioEngine(): Promise<Reply> };
  shell: { openExternal(url: string): Promise<Reply> };
  store: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; delete(key: string): Promise<void>; clear(): Promise<void> };
  undo: { undo(): Promise<unknown> };
  toast: { show(toast: { type: string; title: string; message: string }): Promise<Reply> };
} };

/** Runs in the page; `arg` is all it can see of the test. */
const api = <T, A = null>(page: Page, run: (lab: Lab, arg: A) => Promise<T>, arg: A = null as A): Promise<T> =>
  page.evaluate(`(${run.toString()})(window, ${JSON.stringify(arg)})`) as Promise<T>;

/** The loudest the master reads over a second, once the change before it has settled. */
const loudest = (page: Page) => api(page, async (lab) => {
  await new Promise((resolve) => setTimeout(resolve, 1000));
  let peak = 0;
  for (let i = 0; i < 25; i += 1) {
    const now = await lab.electronAPI.masterMonitor.getLevels();
    peak = Math.max(peak, now.peakLeft, now.peakRight);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return peak;
});

/** One synth track that sounds all the time. */
async function tone(page: Page): Promise<string> {
  return api(page, async (lab, synth) => {
    const { pluginHost } = lab.electronAPI;
    const { id } = (await pluginHost.invoke(synth, 'createTrack', [{ name: 'Tone', role: 'lead' }])) as { id: string };
    const notes = Array.from({ length: 64 }, (_, i) => ({ pitch: 40, velocity: 100, startBeat: i / 4, durationBeats: 0.25 }));
    await pluginHost.invoke(synth, 'writeMidiClip', [id, { notes }]);
    return id;
  }, SYNTH);
}
const play = (page: Page) => api(page, async (lab) => {
  await lab.electronAPI.deck.unmute();
  if (!(await lab.electronAPI.deck.play()).success) throw new Error('Play refused');
});

test('settings: a deleted one stays gone, and clearing them all leaves the songs and their tracks @web', async ({ page }) => {
  await openNewProject(page, 'Kept song');
  const id = await tone(page);
  const before = await project(page);
  const settings = () => api(page, async (lab) => Promise.all(['one', 'two', 'three'].map((key) => lab.electronAPI.store.get(key))));
  await api(page, async ({ electronAPI: { store } }) => {
    for (const key of ['one', 'two', 'three']) await store.set(key, key);
    await store.delete('one');
  });
  await page.reload();
  await apiReady(page);
  expect(await settings()).toEqual([null, 'two', 'three']);

  await api(page, async (lab) => lab.electronAPI.store.clear());
  await page.reload();
  await apiReady(page);
  expect(await settings()).toEqual([null, null, null]);
  expect((await project(page)).id, 'the same song is open').toBe(before.id);
  await expect.poll(async () => (await rows(page)).map((row) => row.id), 'with its track').toEqual([id]);
  expect(await api(page, async (lab, [synth, track]) => ((await lab.electronAPI.pluginHost
    .invoke(synth, 'readMidiNotes', [track])) as { notes: unknown[] }).notes.length, [SYNTH, id] as const)).toBe(64);
});

test('a removed song is gone after a reload, and the other one opens with its tracks @web', async ({ page }) => {
  await openNewProject(page, 'Stays');
  const [kept, id] = [await project(page), await tone(page)];
  await openNewProject(page, 'Goes');
  const gone = await project(page);
  expect(gone.id).not.toBe(kept.id);
  expect(JSON.stringify(await api(page, (lab) => lab.electronAPI.binding.listProjects()))).toContain(gone.id);
  expect(await api(page, (lab, song) => lab.electronAPI.binding.removeProject(song), gone.id)).toMatchObject({ success: true });
  await page.reload();
  await apiReady(page);
  const listed = JSON.stringify(await api(page, (lab) => lab.electronAPI.binding.listProjects()));
  expect(listed).not.toContain(gone.id);
  expect(listed).toContain(kept.id);
  expect((await project(page)).id).toBe(kept.id);
  await expect.poll(async () => (await rows(page)).map((row) => row.id)).toEqual([id]);
});

test('a new order of the panels is the order on the page, at once and after a reload @web', async ({ page }) => {
  await openNewProject(page, 'Order');
  const shown = () => page.locator('[data-testid^="accordion-section-"]').evaluateAll((all) =>
    all.map((panel) => panel.getAttribute('data-testid')?.replace('accordion-section-', '')));
  // The panels are drawn one after the other: read the order once it no longer grows.
  let before = await shown();
  await expect(async () => {
    const last = before;
    before = await shown();
    expect(before).toContain('synths');
    expect(before).toEqual(last);
  }).toPass({ intervals: [300], timeout: 15_000 });
  const synths = before.indexOf('synths');
  const drums = before.indexOf('drums');
  expect(drums).toBeGreaterThan(-1);
  expect(synths).toBeGreaterThan(drums);
  await api(page, async ({ electronAPI: { pluginManager } }) => {
    const ids = (await pluginManager.list()).map((panel) => panel.id);
    const first = '@signalsandsorcery/synth-generator';
    return pluginManager.reorder([first, ...ids.filter((id) => id !== first)]);
  });
  const expected = before.filter((id) => id !== 'synths');
  expected.splice(drums, 0, 'synths');
  await expect.poll(shown).toEqual(expected);
  await page.reload();
  await apiReady(page);
  await expect.poll(shown).toEqual(expected);
});

test('a message of the app and one of a panel are shown with their words @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Messages');
  await api(page, (lab) => lab.electronAPI.toast.show({ type: 'error', title: 'From the app', message: 'The first words' }));
  await plugin('showToast', ['success', 'From a panel', 'The second words']);
  const toast = (title: string) => page.getByTestId('browser-toast-item').filter({ hasText: title });
  await expect(toast('From the app')).toContainText('The first words');
  await expect(toast('From the app')).toHaveAttribute('role', 'alert');
  await expect(toast('From a panel')).toContainText('The second words');
  await expect(toast('From a panel')).toHaveAttribute('role', 'status');
  await toast('From the app').getByRole('button', { name: 'Dismiss notification' }).click();
  await expect(toast('From the app')).toHaveCount(0);
  await expect(toast('From a panel')).toBeVisible();
});

test('a web link opens in its own tab, and an address that is not a web page opens nothing @web', async ({ page }) => {
  await openNewProject(page, 'Links');
  await page.evaluate(() => {
    const seen: unknown[][] = [];
    Object.assign(window, { sasOpened: seen, open: (...args: unknown[]) => { seen.push(args); return null; } });
  });
  const open = (url: string) => api(page, (lab, to) => lab.electronAPI.shell.openExternal(to), url);
  expect(await open('javascript:alert(1)')).toMatchObject({ success: false });
  expect(await open('file:///etc/hosts')).toMatchObject({ success: false });
  expect(await open('https://example.com/help')).toMatchObject({ success: true });
  expect(await page.evaluate(() => (window as unknown as { sasOpened: unknown[][] }).sasOpened))
    .toEqual([['https://example.com/help', '_blank', 'noopener,noreferrer']]);
});

test('a restart of the audio engine stops the song, and Play brings the sound back @web', async ({ page }) => {
  await openNewProject(page, 'Engine');
  await tone(page);
  await play(page);
  expect(await loudest(page)).toBeGreaterThan(0.01);
  expect(await api(page, (lab) => lab.electronAPI.setup.restartAudioEngine())).toMatchObject({ success: true });
  expect(await loudest(page), 'a restart stops the song').toBeLessThan(0.001);
  await play(page);
  expect(await loudest(page)).toBeGreaterThan(0.01);
});

test('sound the browser stopped comes back when the page starts it or connects again @web', async ({ page }) => {
  await page.addInitScript(() => {
    const Real = window.AudioContext;
    window.AudioContext = class extends Real {
      constructor(...args: ConstructorParameters<typeof AudioContext>) {
        super(...args);
        Object.assign(window, { sasContext: this });
      }
    };
  });
  await openNewProject(page, 'Stopped');
  await tone(page);
  await play(page);
  const running = () => page.evaluate(async () => {
    const { sasContext } = window as unknown as { sasContext: AudioContext };
    const from = sasContext.currentTime;
    await new Promise((resolve) => setTimeout(resolve, 400));
    return sasContext.currentTime > from;
  });
  for (const start of [(lab: Lab) => lab.electronAPI.setup.startAudioEngine(), (lab: Lab) => lab.electronAPI.connection.reconnect()]) {
    await page.evaluate(() => (window as unknown as { sasContext: AudioContext }).sasContext.suspend());
    expect(await running()).toBe(false);
    await api<unknown>(page, start);
    expect(await running()).toBe(true);
    await play(page);
    expect(await loudest(page)).toBeGreaterThan(0.01);
  }
});

test('the instrument picker offers the synths Web has, and another one is refused with the sound kept @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Picker');
  const id = await tone(page);
  await openPanel(page, 'synths');
  const row = page.locator(`[data-track-id="${id}"]`).first();
  await row.getByTestId('sdk-plugin-button').click();
  await row.getByTestId('sdk-drawer-tab-pick').click();
  const own = row.getByRole('button', { name: /Web Poly Synth/ });
  await expect(row.getByRole('button', { name: /Simulacrum/ })).toHaveText(/✓ SimulacrumDefault/);
  await expect(own).toBeVisible();
  await expect(row).not.toContainText('Surge XT');
  await own.click();
  await expect(row.getByText('Open Plugin Editor')).toHaveCount(0);
  await expect(page.getByTestId('browser-toast-item')).toHaveCount(0);

  const sound = () => plugin('getTrackSound', [id]);
  await expect.poll(sound, 'the picked synth is on the track').toMatchObject({ instrumentId: 'web-synth' });
  const was = await sound();
  for (const [method, args] of [['setTrackInstrument', ['Diva']], ['loadSynthPlugin', ['Diva']], ['setSynthParameters', [{ Cutoff: 1 }]]] as const) {
    await expect(plugin(method, [id, ...args]), method).rejects.toThrow('not available in Web Studio');
    expect(await sound(), method).toEqual(was);
  }
  await play(page);
  expect(await loudest(page)).toBeGreaterThan(0.01);
});

test('master effects: a saved chain put back is heard at the output, and still after a reload @web', async ({ page }) => {
  // The master meter listens before these effects, on Desktop too: it shows the mix. So this listens where the speakers do.
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect as (this: AudioNode, ...args: unknown[]) => unknown;
    let tap: AnalyserNode | null = null;
    AudioNode.prototype.connect = function (this: AudioNode, ...args: unknown[]) {
      if (args[0] instanceof AudioDestinationNode && this !== tap) {
        if (tap?.context !== this.context) {
          tap = (this.context as AudioContext).createAnalyser();
          Object.assign(window, { sasOutput: tap });
        }
        connect.call(this, tap);
      }
      return connect.apply(this, args);
    } as typeof AudioNode.prototype.connect;
  });
  const output = () => page.evaluate(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const { sasOutput } = window as unknown as { sasOutput: AnalyserNode };
    const data = new Float32Array(sasOutput.fftSize);
    let peak = 0;
    for (let i = 0; i < 25; i += 1) {
      sasOutput.getFloatTimeDomainData(data);
      for (const x of data) peak = Math.max(peak, Math.abs(x));
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    return peak;
  });
  await openNewProject(page, 'Master');
  await tone(page);
  await play(page);
  const plain = await output();
  expect(plain).toBeGreaterThan(0.01);
  const chain = { version: 1, fx: [{ id: 'web-eq-3band', pluginId: 'web-eq-3band', enabled: true,
    params: { lowGainDb: -24, midGainDb: -24, highGainDb: -24 } }] };
  expect(await api(page, (lab, snapshot) => lab.electronAPI.masterMonitor.applyPersisted(snapshot), chain)).toMatchObject({ success: true, restored: 1 });
  expect(await output()).toBeLessThan(plain * 0.5);
  // What the page takes down of the chain is the chain: without it the sound is loud again, with it quiet.
  const held = await api(page, (lab) => lab.electronAPI.masterMonitor.captureState());
  expect(await api(page, (lab, snapshot) => lab.electronAPI.masterMonitor.applyPersisted(snapshot), { version: 1, fx: [] })).toMatchObject({ success: true });
  expect(await output()).toBeGreaterThan(plain * 0.7);
  expect(await api(page, (lab, snapshot) => lab.electronAPI.masterMonitor.applyPersisted(snapshot), held)).toMatchObject({ success: true, restored: 1 });
  expect(await output()).toBeLessThan(plain * 0.5);
  await page.reload();
  await apiReady(page);
  await play(page);
  const reopened = await output();
  expect(reopened).toBeGreaterThan(0.0005);
  expect(reopened, 'the reopened page plays through it').toBeLessThan(plain * 0.5);
});

test("what the AI read from a scene's words is kept with the scene, also after a reload @web", async ({ page }) => {
  await openNewProject(page, 'Audit');
  const kept = () => page.evaluate(() => Object.values(localStorage).filter((text) => text.includes('read-by-the-ai')).length);
  expect(await kept()).toBe(0);
  await api(page, async ({ electronAPI: { projectBinding } }) => {
    const { project: open } = await projectBinding.getCurrentProject();
    return projectBinding.saveSceneExtractionAudit(open.active_scene_id, { genre: 'read-by-the-ai' });
  });
  expect(await kept()).toBeGreaterThan(0);
  await page.reload();
  await apiReady(page);
  expect(await kept()).toBeGreaterThan(0);
});

test('master effects: Refresh in the drawer lists the effects again, and one of them can be added @web', async ({ page }) => {
  await openNewProject(page, 'Refresh');
  await page.getByTestId('master-fx-toggle').click();
  const search = page.getByTestId('master-fx-search');
  await search.fill('Reverb');
  await page.getByTestId('master-fx-refresh').click();
  await expect(page.getByTestId('master-fx-refresh')).toHaveText('Refresh');
  await page.getByTestId('master-fx-pick-web-reverb').click();
  await expect(page.getByTestId('master-fx-chip-0')).toContainText('Reverb');
});

test("a scene's own meter on the page moves while the scene plays, and rests when the page lets it go @web", async ({ page }) => {
  await openNewProject(page, 'Scene meter');
  await tone(page);
  const lit = page.locator('[data-testid$="-level-meter"]').first().getByTestId(/-segments$/).first()
    .locator('xpath=preceding-sibling::div[1]'); // the cover over the unlit part
  await expect(lit).toHaveCSS('left', '0px');
  await play(page);
  await expect(lit).not.toHaveCSS('left', '0px');
  const pushes = () => api(page, async ({ electronAPI: { scene } }) => {
    let count = 0;
    const off = scene.onLevels(() => { count += 1; });
    await new Promise((resolve) => setTimeout(resolve, 800));
    off();
    return count;
  });
  expect(await pushes()).toBeGreaterThan(2);
  await api(page, async ({ electronAPI: { scene } }) => scene.releaseLevelStream());
  expect(await pushes()).toBe(0);
  await api(page, async ({ electronAPI: { scene } }) => scene.acquireLevelStream());
  expect(await pushes()).toBeGreaterThan(2);
});

test('a track deleted while its notes are still being saved comes back with them @web', async ({ page }) => {
  await openNewProject(page, 'Turns');
  const id = await tone(page);
  const pitches = () => api(page, async ({ electronAPI: { pluginHost } }, [synth, track]) =>
    ((await pluginHost.invoke(synth, 'readMidiNotes', [track])) as { notes: { pitch: number }[] }).notes.map(({ pitch }) => pitch), [SYNTH, id]);
  await api(page, async ({ electronAPI: { pluginHost } }, [synth, track]) => {
    const notes = [{ pitch: 72, velocity: 100, startBeat: 0, durationBeats: 1 }];
    await Promise.all([pluginHost.invoke(synth, 'writeMidiClip', [track, { notes }]), pluginHost.invoke(synth, 'deleteTrack', [track])]);
  }, [SYNTH, id]);
  await expect.poll(async () => (await rows(page)).length).toBe(0);
  await api(page, async ({ electronAPI: { undo } }) => undo.undo());
  await expect.poll(async () => (await rows(page)).length).toBe(1);
  expect(await pitches()).toEqual([72]);
});

test("a panel's raw sound state changes what a track plays, undoes, and is saved @web", async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Sound');
  const id = await tone(page);
  const preset = () => plugin<{ label: string }>('getTrackSound', [id]);
  const was = await preset();
  const state = Buffer.from(JSON.stringify({ format: 'sas-web-synth', version: 1, presetId: 'lead-bright-square' })).toString('base64');
  await plugin('setRawPluginState', [id, 0, state]);
  const now = await preset();
  expect(now.label).not.toBe(was.label);
  await page.getByRole('button', { name: /^Undo/ }).first().click();
  await expect.poll(preset).toEqual(was);
  await page.getByRole('button', { name: /^Redo/ }).first().click();
  await expect.poll(preset).toEqual(now);
  await page.reload();
  await apiReady(page);
  expect(await preset()).toEqual(now);
});

test('a section copied in the Arranger can still be pasted after another song was open @web', async ({ page }) => {
  onlyOnDesktop('The timeline', 'menus-and-keys.spec.ts');
  await openNewProject(page, 'Other song');
  const other = (await project(page)).id;
  await openNewProject(page, 'Copy a section');
  const song = (await project(page)).id;
  await tone(page);
  await startArrangement(page);
  const sections = page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]');
  await expect(sections).toHaveCount(1);
  await sections.first().click();
  await page.keyboard.press('ControlOrMeta+c');
  // The page forgets its own copy with the song; what the app holds stays.
  const open = async (id: string) => {
    expect(await api(page, (lab, to) => lab.electronAPI.binding.openProject(to), id)).toMatchObject({ success: true });
    expect((await project(page)).id).toBe(id);
  };
  await open(other);
  await expect(sections).toHaveCount(0);
  expect(await api(page, (lab) => lab.electronAPI.arrangement.clipboardGet()), 'a copy is no use to another song').toEqual({ ok: true, data: null });
  await open(song);
  await expect(sections).toHaveCount(1);
  await sections.first().click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(sections).toHaveCount(2);
  await page.reload();
  await apiReady(page);
  await page.getByRole('button', { name: 'Show arranger' }).click();
  await expect(sections, 'the pasted section is saved').toHaveCount(2);
});

const title = (page: Page) => page.getByTitle('Project options', { exact: true });

test('a song renamed in the menu keeps its tracks and its place in the list, also after a reload @web', async ({ page }) => {
  await openNewProject(page, 'Working title');
  const [{ id }, track] = [await project(page), await tone(page)];
  const rename = async (name: string) => {
    await title(page).click();
    await page.getByTestId('project-menu-rename').click();
    await expect(page.getByTestId('rename-project-name-input')).toHaveValue('Working title');
    await page.getByTestId('rename-project-name-input').fill(name);
  };
  await rename('Never');
  await page.getByTestId('rename-project-cancel-button').click();
  await expectProjectTitle(page, 'Working title');
  await rename('  Lantern \u2013 \u00c9tude  ');
  await page.getByTestId('rename-project-submit-button').click();
  for (const when of ['at once', 'after a reload']) {
    await expectProjectTitle(page, 'Lantern \u2013 \u00c9tude');
    expect((await project(page)).id, when).toBe(id);
    const listed = JSON.stringify(await api(page, (lab) => lab.electronAPI.binding.listProjects()));
    expect(listed, when).toContain('Lantern \u2013 \u00c9tude');
    expect(listed, when).not.toContain('Working title');
    await expect.poll(async () => (await rows(page)).map((row) => row.id), when).toEqual([track]);
    await page.reload();
    await apiReady(page);
  }
});

test('an exported song file opens as the same song: its scenes, their chords, and the notes @web', async ({ page }) => {
  await openNewProject(page, 'Backup');
  const { active_scene_id: scene } = await project(page);
  await page.evaluate(async (at) => {
    const { projectBinding } = (window as unknown as { electronAPI: { projectBinding: {
      saveSceneChordProgression(params: object): Promise<Reply>;
    } } }).electronAPI;
    const chords = Array.from({ length: 16 }, (_, position) => ({ root: position < 8 ? 'D' : 'A', quality: 'min', position }));
    const saved = await projectBinding.saveSceneChordProgression({ sceneId: at, chordProgression: { key: { tonic: 'D', mode: 'minor' }, chords } });
    if (!saved.success) throw Error(saved.error);
  }, scene);
  await tone(page);
  expect(await api(page, (lab) => (lab.electronAPI.projectBinding as unknown as { createScene(name: string): Promise<Reply> }).createScene('Bridge'))).toMatchObject({ success: true });
  const facts = async () => (await project(page)).scenes.map(({ length_bars, chord_progression, contract_prompt }) => ({
    bars: length_bars, words: contract_prompt, key: chord_progression?.key, chords: chord_progression?.chords,
  }));
  const before = await facts();
  expect(before).toHaveLength(2);
  expect(JSON.stringify(before[0])).toContain('"tonic":"D"');

  await title(page).click();
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByTestId('project-menu-export-sasplay').click()]);
  expect(file.suggestedFilename()).toBe('Backup.sasplay');
  const bytes = await readFile(await file.path());
  await openNewProject(page, 'Something else');
  await answerFileChooser(page)([{ name: 'Backup.sasplay', bytes }], async () => {
    await title(page).click();
    await page.getByTestId('project-menu-import-sasplay').click();
  });
  await expectProjectTitle(page, 'Backup');
  await expect.poll(facts).toEqual(before);
  await page.reload();
  await apiReady(page);
  expect(await facts()).toEqual(before);
  const notes = await page.evaluate(async ([synth, at]) => {
    const { pluginHost } = (window as unknown as { electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene: string): Promise<unknown> } } }).electronAPI;
    const [track] = (await pluginHost.invoke(synth, 'getPluginTracks', [], at)) as { id: string }[];
    return ((await pluginHost.invoke(synth, 'readMidiNotes', [track!.id], at)) as { notes: unknown[] }).notes.length;
  }, [SYNTH, (await project(page)).scenes[0]!.id] as const);
  expect(notes).toBe(64);
});

test('leaving the sound to another page puts the browser\u2019s audio to rest, never while a song plays @web', async ({ page }) => {
  await page.addInitScript(() => {
    const Real = window.AudioContext;
    window.AudioContext = class extends Real {
      constructor(...args: ConstructorParameters<typeof AudioContext>) {
        super(...args);
        Object.assign(window, { sasContext: this });
      }
    };
  });
  await openNewProject(page, 'Rest');
  await tone(page);
  await play(page);
  const state = () => page.evaluate(() => (window as unknown as { sasContext: AudioContext }).sasContext.state);
  await api(page, (lab) => lab.electronAPI.deck.releaseAudioFocus());
  expect(await loudest(page), 'the song goes on').toBeGreaterThan(0.01);
  expect(await state()).toBe('running');
  await api(page, (lab) => lab.electronAPI.deck.stop());
  await api(page, (lab) => lab.electronAPI.deck.releaseAudioFocus());
  await expect.poll(state, { timeout: 2000 }).toBe('suspended');
  await play(page);
  expect(await loudest(page)).toBeGreaterThan(0.01);
});

test('a panel opens the sounds of the synth for the track it names, and closes them @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'Editor');
  const [first, second] = [await tone(page), await tone(page)];
  await openPanel(page, 'synths');
  const sounds = page.getByTestId('web-synth-category-browser');
  await expect(sounds).toHaveCount(0);
  for (const id of [second, first]) {
    await plugin('showInstrumentEditor', [id]);
    await expect(sounds).toBeVisible();
    await expect(page.getByTestId('web-synth-track-select')).toHaveValue(id);
    await plugin('hideInstrumentEditor', [id]);
    await expect(sounds).toHaveCount(0);
  }
});

test('audio made from words by the account\u2019s service is kept, heard on a track, and there after a reload @web', async ({ page, webLabUrl }) => {
  const asked: Record<string, unknown>[] = [];
  await page.route(/\/v1\//, (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/v1/me') return route.fulfill({ json: { id: 'tester', plan: 'free' } });
    if (pathname !== '/v1/lyria/generate') return route.fulfill({ json: {} });
    expect(route.request().headers().authorization).toBe('Bearer generated-session');
    asked.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { audio_content: pulseLoop(120, 4, 440).toString('base64'), generation: 'clip', model: 'stand-in' } });
  });
  await page.addInitScript(() => { Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async () => 'generated-session' }); });
  await launchStudio(page, { url: webLabUrl, e2eTestMode: true });
  const LOOPS = '@signalsandsorcery/loops';
  const call = <T>(method: string, ...args: unknown[]) => api(page, (lab, [plugin, name, given]) =>
    lab.electronAPI.pluginHost.invoke(plugin, name, given as unknown[]), [LOOPS, method, args] as const) as Promise<T>;
  const made = await call<{ filePath: string; durationSeconds: number }>('generateAudioTexture', { prompt: '  rain on a tin roof ', generation: 'clip', barCount: 4 });
  expect(asked).toEqual([expect.objectContaining({ description: 'rain on a tin roof', generation: 'clip', bar_count: 4, bpm: (await project(page)).tempo })]);
  expect(made.durationSeconds).toBeCloseTo(8, 1);
  const { id } = await call<{ id: string }>('createTrack', { name: 'Rain' });
  await call('writeAudioClip', id, made.filePath);
  await play(page);
  expect(await loudest(page)).toBeGreaterThan(0.01);
  await page.reload();
  await apiReady(page);
  await play(page);
  expect(await loudest(page), 'the audio is kept').toBeGreaterThan(0.01);
});
