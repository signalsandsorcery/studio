/** A Desktop project is not opened on Web, under any name and in any wrapping: the reason is on the page and the open song stays. */
import type { Page } from '@playwright/test';
import { deflateRawSync } from 'node:zlib';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { buildSasplayZip } from '../../src/renderer/services/browserSasplayExport';
import { crc32 } from '../../src/shared/utils/crc32';
import { expectProjectTitle } from '../flows/project-menu';
import { openNewProject } from './helpers/page-host';

const REASON = "This is a Desktop project. It can use plug-ins installed on that computer, so it can't be opened in Studio Web.";

/** A ZIP archive of these files, compressed as the system's own "Compress" does it, or not. */
function zip(files: Record<string, string>, compressed: boolean): Buffer {
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text);
    const data = compressed ? deflateRawSync(raw) : raw;
    const fields = Buffer.alloc(26);
    fields.writeUInt16LE(20, 0);
    fields.writeUInt16LE(compressed ? 8 : 0, 4);
    fields.writeUInt32LE(crc32(raw), 10);
    fields.writeUInt32LE(data.length, 14);
    fields.writeUInt32LE(raw.length, 18);
    fields.writeUInt16LE(Buffer.byteLength(name), 22);
    const entry = Buffer.concat([Buffer.from('PK\x03\x04'), fields, Buffer.from(name), data]);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(at, 10);
    list.push(Buffer.concat([Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), fields, rest, Buffer.from(name)]));
    parts.push(entry);
    at += entry.length;
  }
  const names = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(list.length, 8);
  end.writeUInt16LE(list.length, 10);
  end.writeUInt32LE(names.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, names, end]);
}

/** What the folder of a Desktop project holds. Its song reads much like one of Web's. */
const PACKAGE = {
  'manifest.json': JSON.stringify({ schema: 'sas-project/1', files: { 'project.json': {} } }),
  'project.json': JSON.stringify({ id: 'p1', name: 'Night Drive', bpm: 99, scenes: [{ id: 's1', name: 'Verse' }], tracks: [] }),
};
const inFolder = Object.fromEntries(Object.entries({ ...PACKAGE, 'plugin-state/ab': 'x' }).map(([name, text]) => [`Night Drive.sasproject/${name}`, text]));
const FILES: ReadonlyArray<[what: string, name: string, bytes: Buffer]> = [
  ['a .sasproj file', 'Night Drive.sasproj', Buffer.from('<PROJECT/>')],
  ['a .sasproject file', 'Night Drive.sasproject', Buffer.from('{"name":"Night Drive"}')],
  ['a .saspack file', 'Night Drive.saspack', zip({ 'samples/a.wav': 'x' }, false)],
  ['a .sas file', 'Night Drive.sas', Buffer.from('old')],
  ['a zipped project folder', 'Night Drive.sasproject.zip', zip(inFolder, true)],
  ['a zipped project folder named .sasplay', 'Night Drive.sasplay', zip(inFolder, false)],
  ['the files of a project zipped and named .sasplay', 'Night Drive.sasplay', zip(PACKAGE, false)],
];

type Host = { electronAPI: { binding: { openProjectFile(): Promise<{ success: boolean; error?: string }> } } };
/** Everything the page has stored. */
const stored = (page: Page) => page.evaluate(() => JSON.stringify(Object.entries(localStorage).sort()));
const open = async (page: Page, name: string, bytes: Buffer): Promise<{ success: boolean; error?: string }> => {
  const chooser = page.waitForEvent('filechooser');
  const answer = page.evaluate(() => (window as unknown as Host).electronAPI.binding.openProjectFile());
  await (await chooser).setFiles({ name, mimeType: 'application/octet-stream', buffer: bytes });
  return answer;
};

test('desktop-project: no form of it is opened, the reason is shown, and nothing is written @web', async ({ page }) => {
  await openNewProject(page, 'Mine');
  for (const [what, name, bytes] of FILES) {
    let before = '';
    // The page keeps how its panels stand; it is done with that when two looks are the same.
    await expect.poll(async () => before === (before = await stored(page)), { intervals: [500] }).toBe(true);
    const answer = await open(page, name, bytes);
    expect(answer, what).toMatchObject({ success: false, error: expect.stringContaining(REASON) });
    const toast = page.getByTestId('browser-toast-item').filter({ hasText: REASON }).first();
    await expect(toast, what).toBeVisible();
    expect(await stored(page), `nothing is written: ${what}`).toBe(before);
    await page.reload();
    await expect(page.getByTestId('browser-toast-item')).toHaveCount(0);
    await expectProjectTitle(page, 'Mine');
  }
  // A song of Web's own still opens.
  const own = buildSasplayZip({ projectId: 'mine-2', projectName: 'Web song', bpm: 120, activeSceneId: 'scene-1', scenes: [{ id: 'scene-1' }] });
  expect(await open(page, 'Web song.sasplay', Buffer.from(own.bytes))).toMatchObject({ success: true });
});

test('desktop-project: the Project menu says it at Open, before the choice @web', async ({ page }) => {
  await openNewProject(page, 'Mine');
  await page.getByTitle('Project options', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Open...' })).toBeVisible();
  await expect(page.getByTestId('opens-what')).toHaveText('Opens Web Lab .sasplay project backups. Desktop .sasproject files require Desktop Lab.');
});
