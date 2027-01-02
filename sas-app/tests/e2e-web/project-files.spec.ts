import { readFile } from 'node:fs/promises';
import { fromBuffer, type Entry } from 'yauzl';
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { buildSasplayZip } from '../../src/renderer/services/browserSasplayExport';
import { launchStudio, startArrangement } from './helpers/studio-harness';
import { projectCommand, expectProjectTitle } from '../flows/project-menu';
import { arrangementView } from '../flows/arranger-flow';

const plugin = '@signalsandsorcery/synth-generator';
const notes = [
  { pitch: 62, velocity: 92, startBeat: 0, durationBeats: 0.5 },
  { pitch: 69, velocity: 74, startBeat: 1.25, durationBeats: 1 },
];
const original = 'Night Train';
const renamed = 'Night Train – Étude 2';

type Binding = {
  getState(): Promise<{
    boundProject: { projectId: string; projectName: string };
    projects: { id: string; name: string }[];
  }>;
  newProject(input: { name: string }): Promise<{ success: boolean; projectId: string }>;
  openProject(id: string): Promise<{ success: boolean }>;
  openProjectFile(): Promise<{ success: boolean; error?: string }>;
};
type Host = { electronAPI: {
  binding: Binding;
  arrangement: { enterMode(id: string): Promise<{ ok: boolean }> };
  pluginHost: { invoke(id: string, method: string, args: unknown[]): Promise<unknown> };
  projectBinding: { createScene(name: string): Promise<{ success: boolean; sceneId: string }> };
  engineState: { getState(): Promise<{ scenes: { id: string; name: string }[] }> };
} };

const binding = (page: Page) => page.evaluate(() => (window as unknown as Host).electronAPI.binding.getState());
const scenes = (page: Page) => page.evaluate(async () =>
  (await (window as unknown as Host).electronAPI.engineState.getState()).scenes.map(s => s.name));
const invoke = (page: Page, method: string, ...args: unknown[]) => page.evaluate(
  ({ id, method, args }) => (window as unknown as Host).electronAPI.pluginHost.invoke(id, method, args),
  { id: plugin, method, args },
);

async function start(page: Page) {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const seed = await page.evaluate(name => (window as unknown as Host).electronAPI.binding.newProject({ name }), original);
  expect(seed.success).toBe(true);
  await page.reload();
  await expectProjectTitle(page, original);
  return { errors, id: seed.projectId };
}

async function createClip(page: Page) {
  const track = await invoke(page, 'createTrack', {
    name: 'Opening melody', role: 'lead', meta: { presetId: 'lead-bright-square' },
  }) as { id: string };
  expect(track.id).toBeTruthy();
  await invoke(page, 'writeMidiClip', track.id, { notes });
  expect(await invoke(page, 'readMidiNotes', track.id)).toMatchObject({ notes });
  return track.id;
}

async function saveAs(page: Page, title: string | null) {
  const dialog = page.waitForEvent('dialog').then(async prompt => {
    const initial = prompt.defaultValue();
    if (title === null) await prompt.dismiss();
    else await prompt.accept(title);
    return initial;
  });
  const [, initial] = await Promise.all([projectCommand(page, 'Save As...'), dialog]);
  expect(initial).toBe(original);
}

// Use an independent ZIP reader so writer and reader cannot agree on a broken archive.
function documents(bytes: Buffer) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error);
      const data: Record<string, unknown> = {};
      zip.on('error', reject);
      zip.on('end', () => resolve(data));
      zip.on('entry', (entry: Entry) => {
        if (!['manifest.json', 'project.json'].includes(entry.fileName)) return zip.readEntry();
        if (entry.fileName in data) return reject(Error('Duplicate document ' + entry.fileName));
        zip.openReadStream(entry, (err, stream) => {
          if (err || !stream) return reject(err);
          const chunks: Buffer[] = [];
          stream.on('error', reject);
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('end', () => {
            try { data[entry.fileName] = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
            catch (cause) { reject(cause); return; }
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

async function downloadCopy(page: Page) {
  const [file] = await Promise.all([page.waitForEvent('download'), saveAs(page, '  ' + renamed + '  ')]);
  expect(file.suggestedFilename()).toBe('Night-Train-Étude-2.sasplay');
  return readFile(await file.path());
}

async function importFile(page: Page, buffer: Buffer) {
  const choose = page.waitForEvent('filechooser').then(dialog =>
    dialog.setFiles({ name: 'unrelated-name.sasplay', mimeType: 'application/zip', buffer }));
  const [result] = await Promise.all([
    page.evaluate(() => (window as unknown as Host).electronAPI.binding.openProjectFile()), choose,
  ]);
  return result;
}

test('cancel Save As keeps the name, music and project list without downloading', async ({ page }) => {
  const { errors } = await start(page);
  const track = await createClip(page);
  const before = await binding(page);
  const downloads: string[] = [];
  page.on('download', file => downloads.push(file.suggestedFilename()));
  await saveAs(page, null);
  await expectProjectTitle(page, original);
  expect(await binding(page)).toEqual(before);
  expect(await invoke(page, 'readMidiNotes', track)).toMatchObject({ notes });
  expect(downloads).toEqual([]);
  await errors.assertClean();
});

test('Save As changes the displayed name, retains the original and saves the copy across reload', async ({ page }) => {
  const { id, errors } = await start(page);
  const bridge = await page.evaluate(() => (window as unknown as Host).electronAPI.projectBinding.createScene('Bridge'));
  expect(bridge.success).toBe(true);
  const before = await binding(page);
  const bytes = await downloadCopy(page);
  await expectProjectTitle(page, renamed);
  const copy = await binding(page);
  const copyId = copy.boundProject.projectId;
  expect(copyId).not.toBe(id);
  expect(copy.projects).toHaveLength(before.projects.length + 1);
  expect(copy.projects).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, name: original }), expect.objectContaining({ id: copyId, name: renamed }),
  ]));
  const archive = await documents(bytes);
  expect(archive['manifest.json']).toMatchObject({ projectId: copyId, projectName: renamed, format: 'sasplay', ppq: 960 });
  expect(archive['project.json']).toMatchObject({
    id: copyId, name: renamed, scenes: expect.arrayContaining([expect.objectContaining({ id: bridge.sceneId, name: 'Bridge' })]),
  });
  const added = await page.evaluate(() => (window as unknown as Host).electronAPI.projectBinding.createScene('Outro'));
  expect(added.success).toBe(true);
  await projectCommand(page, 'Save');
  await expect(page.getByText('Project Saved', { exact: true }).first()).toBeVisible();
  await page.reload();
  await expectProjectTitle(page, renamed);
  expect((await binding(page)).boundProject).toMatchObject({ projectId: copyId, projectName: renamed });
  expect(await scenes(page)).toEqual(expect.arrayContaining(['Bridge', 'Outro']));
  expect((await binding(page)).projects).toHaveLength(copy.projects.length);
  const originalOpened = await page.evaluate(id => (window as unknown as Host).electronAPI.binding.openProject(id), id);
  expect(originalOpened.success).toBe(true);
  expect((await binding(page)).boundProject).toMatchObject({ projectId: id, projectName: original });
  expect(await scenes(page)).toContain('Bridge');
  expect(await scenes(page)).not.toContain('Outro');
  await errors.assertClean();
});

test('a damaged archive cannot replace the active project or erase its MIDI', async ({ page }) => {
  const { errors } = await start(page);
  const track = await createClip(page);
  const before = await binding(page);
  const result = await importFile(page, Buffer.from('PK\x03\x04truncated'));
  expect(result.success).toBe(false);
  expect(result.error).toBe('This song file is damaged, so it was not opened. (it is empty or cut short)');
  await expect(page.getByText(result.error)).toBeVisible();
  expect(await binding(page)).toEqual(before);
  expect(await invoke(page, 'readMidiNotes', track)).toMatchObject({ notes });
  await errors.assertClean();
});

const trialId = 'browser-import-trial';
function trialArchive(track: string, pitch?: number): Buffer {
  const zip = buildSasplayZip({
    projectId: trialId, projectName: 'Trial', bpm: 96, activeSceneId: 'scene-1', scenes: [{ id: 'scene-1' }],
    tracks: [{
      id: track, pluginId: plugin, sceneId: 'scene-1', name: 'Replacement',
      ...(pitch !== undefined ? { midiClip: { notes: [{ ...notes[0], pitch }] } } : {}),
    }],
  });
  if (zip.blobUrl) URL.revokeObjectURL(zip.blobUrl);
  return Buffer.from(zip.bytes);
}

test('a legacy archive with matching track IDs does not inherit MIDI from the active project', async ({ page }) => {
  const { id, errors } = await start(page);
  const track = await createClip(page);
  expect(await importFile(page, trialArchive(track))).toMatchObject({ success: true });
  await expectProjectTitle(page, 'Trial');
  expect(await invoke(page, 'getTrackInfo', track)).toMatchObject({ name: 'Replacement' });
  expect(await invoke(page, 'readMidiNotes', track)).toEqual({ notes: [] });
  await page.reload();
  await expectProjectTitle(page, 'Trial');
  expect(await invoke(page, 'readMidiNotes', track)).toEqual({ notes: [] });
  expect(await page.evaluate(projectId =>
    (window as unknown as Host).electronAPI.binding.openProject(projectId), id)).toMatchObject({ success: true });
  await expectProjectTitle(page, original);
  expect(await invoke(page, 'readMidiNotes', track)).toEqual({ notes });
  await errors.assertClean();
});

test('imports with identical project, scene and track IDs keep independent melodies', async ({ page }) => {
  const { id, errors } = await start(page);
  const track = await createClip(page);
  const copies: { projectId: string; expected: typeof notes }[] = [{ projectId: id, expected: notes }];
  for (const pitch of [48, 72]) {
    expect(await importFile(page, trialArchive(track, pitch))).toMatchObject({ success: true });
    const { projectId } = (await binding(page)).boundProject;
    const expected = [{ ...notes[0], pitch }];
    expect(await invoke(page, 'readMidiNotes', track)).toEqual({ notes: expected });
    copies.push({ projectId, expected });
  }
  expect(new Set(copies.map(copy => copy.projectId)).size).toBe(3);
  await page.reload();
  await expectProjectTitle(page, 'Trial');
  for (const { projectId, expected } of copies) {
    expect(await page.evaluate(id =>
      (window as unknown as Host).electronAPI.binding.openProject(id), projectId)).toMatchObject({ success: true });
    expect(await invoke(page, 'readMidiNotes', track)).toEqual({ notes: expected });
  }
  await errors.assertClean();
});

test('refused MIDI or storage writes preserve the original track and notes across reload', async ({ page }) => {
  const { errors } = await start(page);
  const track = await createClip(page);
  const before = await binding(page);
  // Valid ZIP, malformed MIDI. The colliding track and scene IDs must never
  // let a refused import change the existing clip.
  expect(await importFile(page, trialArchive(track, 128))).toMatchObject({ success: false, error: expect.stringMatching(/MIDI/) });
  expect(await binding(page)).toEqual(before);
  expect(await invoke(page, 'readMidiNotes', track)).toEqual({ notes });

  await page.evaluate(id => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (this: Storage, key: string, value: string): void {
      if (key.endsWith('sas_browser_project_state::' + id)) throw new DOMException('Disk full', 'QuotaExceededError');
      write.call(this, key, value);
    };
  }, trialId);
  expect(await importFile(page, trialArchive(track, 48))).toMatchObject({ success: false });
  expect(await binding(page)).toEqual(before);
  expect(await invoke(page, 'readMidiNotes', track)).toEqual({ notes });
  await page.reload();
  await expectProjectTitle(page, original);
  expect(await invoke(page, 'getTrackInfo', track)).toMatchObject({ name: 'Opening melody' });
  expect(await invoke(page, 'readMidiNotes', track)).toEqual({ notes });
  await errors.assertClean();
});

test('Save As exports exact MIDI timing and an independent Arranger document that survive a clean reload', async ({ page, browser }) => {
  const { id, errors } = await start(page);
  const track = await createClip(page);
  const midiClip = {
    startTime: 0, endTime: 4, tempo: 120,
    notes: [{ ...notes[0], channel: 2, slide: true }, notes[1]],
  };
  await invoke(page, 'writeMidiClip', track, midiClip);
  const entered = await page.evaluate(projectId =>
    (window as unknown as Host).electronAPI.arrangement.enterMode(projectId), id);
  expect(entered.ok).toBe(true);
  const source = (await arrangementView(page, id)).doc;
  if (!source) throw Error('Expected an arrangement in the original project');
  const bytes = await downloadCopy(page);
  const copyId = (await binding(page)).boundProject.projectId;
  const copy = (await arrangementView(page, copyId)).doc;
  expect(copy?.projectId).toBe(copyId);
  expect(copy?.id).toBe(`auto-${copyId}`);
  expect(copy?.id).not.toBe(source.id);
  expect(Object.values(copy?.instances ?? {})).toMatchObject(
    Object.values(source.instances).map(({ orderKey }) => ({ orderKey })),
  );
  expect(Object.values(copy?.variants ?? {})).toMatchObject(
    Object.values(source.variants).map(({ sceneId, lengthBars, layers, newLayers }) => ({
      sceneId,
      lengthBars,
      layers,
      newLayers,
    })),
  );
  const archive = await documents(bytes);
  expect(archive['project.json']).toMatchObject({
    tracks: [expect.objectContaining({ id: track, pluginId: plugin, midiClip })],
    arrangement: copy,
  });
  const fresh = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const other = await fresh.newPage();
    const imported = await launchStudio(other, { e2eTestMode: true });
    expect((await importFile(other, bytes)).success).toBe(true);
    await other.reload();
    await expectProjectTitle(other, renamed);
    expect((await arrangementView(other, copyId)).doc).toEqual(copy);
    expect(await invoke(other, 'getSceneData', 'scene-1', `track:${track}:midi`)).toEqual(midiClip);
    await imported.assertClean();
  } finally { await fresh.close(); }
  await errors.assertClean();
});

test('narrow screen Save As preserves a duplicate display name without replacing its source', async ({ page }) => {
  const { errors, id } = await start(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const [download] = await Promise.all([page.waitForEvent('download'), saveAs(page, original)]);
  expect(download.suggestedFilename()).toBe('Night-Train.sasplay');
  const { projects, boundProject } = await binding(page);
  expect(boundProject.projectId).not.toBe(id);
  const ids = projects.filter(p => p.name === original).map(p => p.id);
  expect(ids.sort()).toEqual([id, boundProject.projectId].sort());
  await expectProjectTitle(page, original);
  await errors.assertClean();
});

test('ordinary Save keeps a named clip and its notes across a full page reload', async ({ page }) => {
  const { errors, id } = await start(page);
  const track = await createClip(page);
  await projectCommand(page, 'Save');
  await expect(page.getByText('Project Saved', { exact: true }).first()).toBeVisible();
  await page.reload();
  await expectProjectTitle(page, original);
  expect((await binding(page)).boundProject.projectId).toBe(id);
  expect(await invoke(page, 'getTrackInfo', track)).toMatchObject({ name: 'Opening melody' });
  expect(await invoke(page, 'readMidiNotes', track)).toMatchObject({ notes });
  await errors.assertClean();
});

for (const target of ['archive', 'title', 'MIDI'] as const) {
  test('open a renamed download in a clean profile · ' + target, async ({ page, browser }) => {
    const { errors } = await start(page);
    const track = await createClip(page);
    const bytes = await downloadCopy(page);
    const archive = await documents(bytes);
    expect(archive['project.json']).toMatchObject({
      tracks: [expect.objectContaining({ id: track, name: 'Opening melody', pluginId: plugin })],
    });
    const expectedScenes = await scenes(page);
    expect(expectedScenes.length).toBeGreaterThan(0);
    const fresh = await browser.newContext({ serviceWorkers: 'block' });
    try {
      const other = await fresh.newPage();
      const importedErrors = await launchStudio(other, { e2eTestMode: true });
      expect(await invoke(other, 'getPluginTracks')).toEqual([]);
      const choose = other.waitForEvent('filechooser').then(dialog => dialog.setFiles({
        name: 'another-filename.sasplay', mimeType: 'application/zip', buffer: bytes,
      }));
      await Promise.all([choose, projectCommand(other, 'Open...')]);
      await expect.poll(async () => (await binding(other)).boundProject?.projectName).toBe(renamed);
      expect((await binding(other)).boundProject).toEqual(expect.objectContaining((await binding(page)).boundProject));
      expect(await scenes(other)).toEqual(expectedScenes);
      expect(await invoke(other, 'getTrackInfo', track)).toMatchObject({
        name: 'Opening melody', meta: { presetId: 'lead-bright-square' },
      });
      if (target === 'title') await expectProjectTitle(other, renamed);
      if (target === 'MIDI') expect(await invoke(other, 'readMidiNotes', track)).toMatchObject({ notes });
      if (target === 'archive') {
        await other.reload();
        await expectProjectTitle(other, renamed);
        expect(await invoke(other, 'getTrackInfo', track)).toMatchObject({ name: 'Opening melody' });
        expect(await invoke(other, 'readMidiNotes', track)).toEqual({ notes });
      }
      await importedErrors.assertClean();
    } finally { await fresh.close(); }
    await errors.assertClean();
  });
}

test('a file with alternatives opens with them: one plays per loop, also after a reload', async ({ page }) => {
  const { errors } = await start(page);
  const beat = Array.from({ length: 16 }, (_, i) => ({ pitch: 64, velocity: 100, startBeat: i / 4, durationBeats: 0.25 }));
  const zip = buildSasplayZip({
    projectId: trialId, projectName: 'Trial', bpm: 120, activeSceneId: 'scene-1', scenes: [{ id: 'scene-1', bars: 1, color: '#ff8800' }],
    tracks: [-1, 1].map((pan, i) => ({
      id: `side-${i}`, pluginId: plugin, sceneId: 'scene-1', name: `Side ${i}`, pan, altGroupId: 'group', altGroupOrder: i, midiClip: { notes: beat },
    })),
  });
  if (zip.blobUrl) URL.revokeObjectURL(zip.blobUrl);
  expect(await importFile(page, Buffer.from(zip.bytes))).toMatchObject({ success: true });
  // One alternative is hard left, the other hard right. Without the group both sides sound all the time.
  const heard = () => page.evaluate(async id => {
    const lab = window as unknown as Host & { __SAS_BROWSER_AUDIO__: {
      play(): Promise<{ success: boolean }>; stop(): void; setMuted(muted: boolean): void;
    } };
    lab.__SAS_BROWSER_AUDIO__.setMuted(false);
    if (!(await lab.__SAS_BROWSER_AUDIO__.play()).success) throw new Error('Play refused');
    const count = { left: 0, right: 0, both: 0 };
    for (let i = 0; i < 200; i += 1) {
      const bus = (await lab.electronAPI.pluginHost.invoke(id, 'getPanelBusLevels', ['scene-1'])) as { leftDb: number; rightDb: number };
      const [left, right] = [bus.leftDb > -50, bus.rightDb > -50];
      if (left && right) count.both += 1; else if (left) count.left += 1; else if (right) count.right += 1;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    lab.__SAS_BROWSER_AUDIO__.stop();
    return count;
  }, plugin);
  for (const when of ['opened', 'reloaded']) {
    const count = await heard();
    expect(count.left, when).toBeGreaterThan(30);
    expect(count.right, when).toBeGreaterThan(30);
    expect(count.both, when).toBeLessThan(30);
    if (when === 'opened') {
      await page.reload();
      await expectProjectTitle(page, 'Trial');
    }
  }
  await errors.assertClean();
});

test('a save that waits for another tab says so until it is done, and a quick one shows nothing', async ({ page }) => {
  const { errors } = await start(page);
  await page.evaluate(() => {
    const shown: string[] = [];
    (window as unknown as { __saveTexts: string[] }).__saveTexts = shown;
    new MutationObserver(() => {
      const text = document.querySelector('[data-testid="project-save-progress-modal"]')?.textContent ?? '';
      const title = /^(Saving Project…|Project Saved)/.exec(text)?.[0];
      if (title && shown.at(-1) !== title) shown.push(title);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  const texts = () => page.evaluate(() => (window as unknown as { __saveTexts: string[] }).__saveTexts);
  await projectCommand(page, 'Save');
  await expect(page.getByText('Project Saved', { exact: true }).first()).toBeVisible();
  await page.waitForTimeout(600);
  expect(await texts()).toEqual([]);

  // Another writer holds the project storage until it is told to let go, as a second tab does during a long edit.
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('sas-studio-writers', 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const store = open.result.transaction('writers', 'readwrite').objectStore('writers');
      const lab = window as unknown as { __letGo?: boolean };
      const hold = () => { store.get('held').onsuccess = () => { if (!lab.__letGo) hold(); else open.result.close(); }; };
      hold();
      resolve();
    };
  }));
  await projectCommand(page, 'Save');
  await expect(page.getByTestId('project-save-progress-modal')).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __letGo?: boolean }).__letGo = true; });
  await expect(page.getByTestId('project-save-progress-modal')).toHaveCount(0, { timeout: 8000 });
  expect(await texts()).toEqual(['Saving Project…', 'Project Saved']);
  await errors.assertClean();
});

test('Save As says what the file leaves out, leaves it out, and the copy in this browser keeps it', async ({ page }) => {
  await start(page);
  const invoke = (method: string, ...args: unknown[]): Promise<unknown> => page.evaluate(([panel, name, list]) =>
    (window as unknown as { electronAPI: { pluginHost: { invoke(p: string, m: string, a: unknown[]): Promise<unknown> } } })
      .electronAPI.pluginHost.invoke(panel, name, list), [method === 'createTrack' ? plugin : '@signalsandsorcery/animate', method, args] as const);
  const track = await invoke('createTrack', { name: 'Lead' }) as { id: string; sceneId: string };
  await startArrangement(page);
  await invoke('setSongDescription', 'a late confession');
  await invoke('setAnimation', track.sceneId, { id: 'pan', type: 'autopan', enabled: true, targets: [track.id], params: { amount: 1 } });

  const project = JSON.stringify((await documents(await downloadCopy(page)))['project.json']);
  // Once: the page has two kinds of notices, and only one of them shows this.
  await expect(page.getByText('The saved file does not hold the lyrics and the description of the song. The saved file does not hold what Animate does.')).toBeVisible();
  expect(project).toContain(track.id);
  expect(project).not.toContain('a late confession');
  expect(project).not.toContain('autopan');
  await expectProjectTitle(page, renamed);
  expect(await invoke('getSongLyrics')).toMatchObject({ description: 'a late confession' });
  expect(await invoke('getAnimateState', track.sceneId)).toMatchObject({ animations: [{ spec: { type: 'autopan' }, targets: [{ missing: false }] }] });
});
