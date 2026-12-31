/** The musician's own samples: chosen as a folder in the import window, played by a drum track and by an instrument. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import type { Page, TestInfo } from '@playwright/test';
import { FlacFileWriter } from '../../src/main/services/arranger/flac-encoder';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { deck, pulseLoop, sampleTracks } from '../flows/sample-track';
import { apiReady, openPanel, project, type Studio } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { onlyOnDesktop } from './helpers/web-surface';

const DRUMS = '@signalsandsorcery/drum-generator';
const INSTRUMENTS = '@signalsandsorcery/instrument-generator';
type Lab = Studio & {
  electronAPI: { undo: Record<'undo' | 'redo', () => Promise<unknown>>; masterMonitor: { getLevels(): Promise<{ leftDb: number }> } };
};
const call = <T>(page: Page, plugin: string, method: string, ...args: unknown[]): Promise<T> => page.evaluate(
  ([p, name, list]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, name, list), [plugin, method, args] as const) as Promise<T>;

/** The track's loudest reading over two seconds, in dB. */
const loudest = (page: Page, plugin: string, id: string): Promise<number> => page.evaluate(async ([p, track]) => {
  let peak = -120;
  for (const end = performance.now() + 2200; performance.now() < end;) {
    const levels = await (window as unknown as Lab).electronAPI.pluginHost.invoke(p, 'getTrackLevels', []) as { trackId: string; peakDb: number }[];
    peak = Math.max(peak, levels.find(one => one.trackId === track)?.peakDb ?? -120);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return peak;
}, [plugin, id] as const);

async function folder(info: TestInfo, name: string, files: Record<string, Buffer>): Promise<string> {
  const root = info.outputPath(name);
  for (const [file, bytes] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), bytes);
  }
  return root;
}

async function importFolder(page: Page, button: string, root: string, count: number): Promise<void> {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId(button).click();
  await (await chooser).setFiles(root);
  await page.getByRole('button', { name: `Import ${count}`, exact: true }).click();
  await expect(page.getByText(/^Imported .* into/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Use only my imported samples')).toHaveCount(0);
  await page.getByRole('button', { name: 'Done' }).click();
}

/** The same stereo sound in 32-bit float, as many sample packs have it. */
function asFloat(wav: Buffer): Buffer {
  const values = (wav.length - 44) / 2;
  const out = Buffer.alloc(44 + values * 4);
  wav.copy(out, 0, 0, 44);
  out.writeUInt32LE(out.length - 8, 4);
  out.writeUInt16LE(3, 20);
  out.writeUInt32LE(wav.readUInt32LE(24) * 8, 28);
  out.writeUInt16LE(8, 32);
  out.writeUInt16LE(32, 34);
  out.writeUInt32LE(values * 4, 40);
  for (let i = 0; i < values; i++) out.writeFloatLE(wav.readInt16LE(44 + i * 2) / 32768, 44 + i * 4);
  return out;
}

const beats = { notes: Array.from({ length: 8 }, (_, i) => ({ pitch: 60, velocity: 110, startBeat: i, durationBeats: 0.5 })) };

test('own samples: a folder of drums is imported, played by a track, undone, and still plays after a reload without its pack @web', async ({ page }, info) => {
  test.setTimeout(150_000);
  await openNewProject(page, 'Own drums');
  const root = await folder(info, 'My Kit', { 'Kicks/Thump.wav': asFloat(pulseLoop(240, 1, 220)), 'Zorp/Notes.txt': Buffer.from('x') });
  await importFolder(page, 'import-own-samples-drums-button', root, 1);

  const roots = await call<string[]>(page, DRUMS, 'getUserSampleRoots', 'drums');
  const files = (await Promise.all(roots.map(r => call<string[]>(page, DRUMS, 'listAudioFiles', r, { extensions: ['.wav'], recursive: true })))).flat();
  const mine = files.find(f => f.endsWith('/kick/Thump.wav'))!;
  expect(mine, JSON.stringify(files)).toBeTruthy();

  const { id } = await call<{ id: string }>(page, DRUMS, 'createTrack', { name: 'Kick', role: 'kick' });
  await call(page, DRUMS, 'writeMidiClip', id, beats);
  await call(page, DRUMS, 'setTrackDrumKit', id, { samplePath: mine });
  const preset = () => call<{ meta?: { presetId?: string } }>(page, DRUMS, 'getTrackInfo', id).then(t => t.meta?.presetId);
  const own = await preset();
  expect(own).toMatch(/^own:drum:[a-f0-9]{64}$/);
  await deck(page, 'play');
  await expect.poll(() => loudest(page, DRUMS, id), { timeout: 20_000 }).toBeGreaterThan(-20);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo());
  expect(await preset()).not.toBe(own);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.redo());
  expect(await preset()).toBe(own);
  await deck(page, 'stop');

  const packs = await page.evaluate(async () => {
    const api = (window as unknown as { electronAPI: { invoke(channel: string, ...args: unknown[]): Promise<{ packs: { packId: string }[] }> } }).electronAPI;
    const { packs } = await api.invoke('user-samples:list-packs');
    await api.invoke('user-samples:remove-pack', packs[0].packId);
    return packs.length;
  });
  expect(packs).toBe(1);
  await page.reload();
  await apiReady(page);
  await deck(page, 'play');
  await expect.poll(() => loudest(page, DRUMS, id), { timeout: 20_000 }).toBeGreaterThan(-20);
  await deck(page, 'stop');
});

test('own samples: an instrument takes its key from the file name and plays; one whose file is gone is named @web', async ({ page }, info) => {
  onlyOnDesktop('The Instruments panel', 'own-samples.spec.ts');
  test.setTimeout(150_000);
  await openNewProject(page, 'Own instrument');
  const root = await folder(info, 'My Keys', { 'Piano/Tone A3.wav': pulseLoop(60, 1, 220) });
  await importFolder(page, 'import-own-samples-instruments-button', root, 1);
  const [mine] = (await call<string[]>(page, INSTRUMENTS, 'getUserSampleRoots', 'instruments')).filter(r => r.startsWith('browser-own:'));
  const { folders } = await call<{ folders: { categoryId: string; subdir: string; manifest: { zones: { sample: string; root_midi: number }[] } }[] }>(page, INSTRUMENTS, 'scanInstrumentLibrary', mine);
  const [{ categoryId, subdir, manifest: { zones: [zone] } }] = folders;
  expect([categoryId, zone.root_midi]).toEqual(['pianos', 57]);
  const { id } = await call<{ id: string }>(page, INSTRUMENTS, 'createTrack', { name: 'Keys', role: 'keys' });
  await call(page, INSTRUMENTS, 'writeMidiClip', id, beats);
  const zones = [{ samplePath: `${mine}/${categoryId}/${subdir}/${zone.sample}`, rootKey: zone.root_midi, minKey: 0, maxKey: 127 }];
  await call(page, INSTRUMENTS, 'setTrackInstrumentSampler', id, { displayName: 'Tone', zones });
  expect((await call<{ meta: { presetId: string } }>(page, INSTRUMENTS, 'getTrackInfo', id)).meta.presetId).toBe(`own:57:${subdir}`);
  await deck(page, 'play');
  await expect.poll(() => loudest(page, INSTRUMENTS, id), { timeout: 20_000 }).toBeGreaterThan(-20);
  await deck(page, 'stop');

  // The site's files are cleared, the song is not.
  await page.evaluate(async () => {
    const files = await navigator.storage.getDirectory().catch(() => null);
    if (files) return files.removeEntry('sas-samples-v1', { recursive: true });
    // A private window without files keeps them in a database.
    const open = indexedDB.open('sas-samples-v1');
    await new Promise((resolve, reject) => { open.onsuccess = resolve; open.onerror = () => reject(open.error); });
    const cleared = open.result.transaction('wav', 'readwrite');
    cleared.objectStore('wav').clear();
    await new Promise((resolve, reject) => { cleared.oncomplete = resolve; cleared.onabort = () => reject(cleared.error); });
    open.result.close();
  });
  await page.reload();
  await apiReady(page);
  const play = () => page.evaluate(() => (window as unknown as { electronAPI: { deck: { play(d: string): Promise<unknown> } } }).electronAPI.deck.play('loop-a'));
  // Alone, it either refuses Play in these words or plays silence and says so; beside a sound that works it is named.
  const answer = JSON.stringify(await play());
  if (!answer.includes('import the file again')) await expect(page.getByText(/import the file again/).locator('visible=true').first()).toBeVisible({ timeout: 15_000 });
  await deck(page, 'stop');
  const beside = await call<{ id: string }>(page, DRUMS, 'createTrack', { name: 'Kick', role: 'kick' });
  await call(page, DRUMS, 'writeMidiClip', beside.id, beats);
  await deck(page, 'play');
  await expect(page.getByText(/One track is silent/).locator('visible=true').first(), 'on top of the page').toBeVisible({ timeout: 15_000 });
  await openPanel(page, 'instruments');
  await expect(page.getByTestId('sdk-track-sound-notice').filter({ visible: true }), 'and in its row').toContainText('import the file again');
  await expect.poll(() => loudest(page, DRUMS, beside.id), { timeout: 20_000 }).toBeGreaterThan(-30);
  await deck(page, 'stop');
});

/** A ZIP as everyone makes them: its files are packed smaller, so the browser has to unpack them. */
function zipOf(files: Record<string, Buffer>): Buffer {
  const [bodies, list]: Buffer[][] = [[], []];
  let at = 0;
  for (const [name, whole] of Object.entries(files)) {
    const body = deflateRawSync(whole);
    const [head, row] = [Buffer.alloc(30), Buffer.alloc(46)];
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(8, 8);
    head.writeUInt16LE(name.length, 26);
    row.writeUInt32LE(0x02014b50, 0);
    row.writeUInt16LE(8, 10);
    row.writeUInt32LE(body.length, 20);
    row.writeUInt32LE(whole.length, 24);
    row.writeUInt16LE(name.length, 28);
    row.writeUInt32LE(at, 42);
    bodies.push(head, Buffer.from(name), body);
    list.push(row, Buffer.from(name));
    at += 30 + name.length + body.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(list.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(list).length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...bodies, ...list, end]);
}

/** Half a second of a tone, as a FLAC file. */
async function flacTone(file: string): Promise<Buffer> {
  const [sampleRate, totalFrames] = [44_100, 22_050];
  const writer = new FlacFileWriter(file, { sampleRate, channels: 2, totalFrames });
  writer.write(Float32Array.from({ length: totalFrames * 2 }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 330 * (i >> 1)) / sampleRate)));
  writer.close();
  return readFile(file);
}

test('own samples on a tablet: WAV, FLAC and a ZIP instead of a folder, and two of them play @web @mobile', async ({ page }, info) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 820, height: 1180 });
  // What a page on a tablet or a phone is told about its pointer.
  await page.addInitScript(() => {
    const ask = window.matchMedia.bind(window);
    window.matchMedia = query => (query === '(pointer: coarse)' ? { ...ask(query), matches: true } : ask(query)) as MediaQueryList;
  });
  await openNewProject(page, 'Phone drums');
  const open = async (files: { name: string; mimeType: string; buffer: Buffer }[]) => {
    const waiting = page.waitForEvent('filechooser');
    await page.getByTestId('import-own-samples-drums-button').click();
    const chooser = await waiting;
    expect(chooser.isMultiple()).toBe(true);
    expect(await chooser.element().evaluate(input => (input as HTMLInputElement).webkitdirectory)).toBe(false);
    await chooser.setFiles(files);
  };
  await open([{ name: 'song.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('x') }]);
  await expect(page.getByText('Choose WAV or FLAC files, or a ZIP with them in it.')).toBeVisible();
  await page.getByRole('button', { name: 'Close' }).last().click();

  await open([
    { name: 'Big Kick.wav', mimeType: 'audio/wav', buffer: pulseLoop(240, 1, 220) },
    { name: 'Low Tom.flac', mimeType: 'audio/flac', buffer: await flacTone(info.outputPath('Low Tom.flac')) },
    { name: 'Pack.zip', mimeType: 'application/zip', buffer: zipOf({ 'Kit/Snares/Crack.wav': pulseLoop(240, 1, 440), '__MACOSX/Kit/._Crack.wav': Buffer.from('x') }) },
  ]);
  const start = page.getByRole('button', { name: 'Import 3', exact: true });
  await expect(start).toBeVisible();
  const at = await start.boundingBox();
  expect(at && at.x >= 0 && at.x + at.width <= 820 && at.y + at.height <= 1180, 'the button is on the screen').toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(820);
  await start.click();
  await expect(page.getByText(/^Imported .* into/)).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Done' }).click();

  const roots = await call<string[]>(page, DRUMS, 'getUserSampleRoots', 'drums');
  const files = (await Promise.all(roots.map(r => call<string[]>(page, DRUMS, 'listAudioFiles', r, { extensions: ['.wav'], recursive: true })))).flat();
  const snare = files.find(f => f.endsWith('/snare/Crack.wav'))!;
  expect([snare, files.some(f => f.endsWith('/kick/Big Kick.wav'))], JSON.stringify(files)).toEqual([expect.any(String), true]);
  const { id } = await call<{ id: string }>(page, DRUMS, 'createTrack', { name: 'Snare', role: 'snare' });
  await call(page, DRUMS, 'writeMidiClip', id, beats);
  const tom = files.find(f => /\/Low Tom\.\w+$/.test(f))!;
  expect(tom, JSON.stringify(files)).toBeTruthy();
  for (const samplePath of [snare, tom]) {
    await call(page, DRUMS, 'setTrackDrumKit', id, { samplePath });
    await deck(page, 'play');
    await expect.poll(() => loudest(page, DRUMS, id), { message: samplePath, timeout: 20_000 }).toBeGreaterThan(-20);
    await deck(page, 'stop');
  }
});

test('a ZIP of loops is taken by Loops, and they play @web', async ({ page }) => {
  onlyOnDesktop('The Loops panel', 'library-tools.spec.ts');
  test.setTimeout(90_000);
  await openNewProject(page, 'Loops in a ZIP');
  const { tempo } = await project(page);
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('import-sample-button').click();
  await (await chooser).setFiles([{ name: 'Loops.zip', mimeType: 'application/zip',
    buffer: zipOf({ [`Set/one_${tempo}bpm.wav`]: pulseLoop(tempo, 1, 440), [`Set/two_${tempo}bpm.wav`]: pulseLoop(tempo, 1, 660), 'Set/Read me.txt': Buffer.from('x') }) }]);
  await expect.poll(async () => (await sampleTracks(page)).length, { timeout: 30_000 }).toBe(2);
  await deck(page, 'play');
  await expect.poll(() => page.evaluate(async () => (await (window as unknown as Lab).electronAPI.masterMonitor.getLevels()).leftDb), { timeout: 20_000 }).toBeGreaterThan(-30);
  await deck(page, 'stop');
});
