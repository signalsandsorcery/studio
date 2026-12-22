import { readFile } from 'node:fs/promises';
import { fromBuffer, type Entry } from 'yauzl';
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { launchStudio } from './helpers/studio-harness';
import { projectCommand, expectProjectTitle } from '../flows/project-menu';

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
  expect(file.suggestedFilename()).toBe('Night-Train-tude-2.sasplay');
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
  expect(result.error).toBeTruthy();
  expect(await binding(page)).toEqual(before);
  expect(await invoke(page, 'readMidiNotes', track)).toMatchObject({ notes });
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
    test.skip(target !== 'archive' && process.env.STUDIO_PARITY !== '1',
      'Check immediate header refresh and note recovery in the parity run');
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
      }
      await importedErrors.assertClean();
    } finally { await fresh.close(); }
    await errors.assertClean();
  });
}
