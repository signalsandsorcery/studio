/**
 * A song saved to a file and opened in an emptied browser sounds as it did: each scene in Compose, and the whole song in
 * the Arranger. With the bundled sample library its drums and its sampled instrument are compared too: the drums in the
 * song as it is exported, sample by sample, because level messages read a short hit now louder and now quieter.
 */
import type { Page } from '@playwright/test';
import type { ArrangementLevelsEvent } from '../../src/shared/types/arrangement-editor.types';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { projectCommand } from '../flows/project-menu';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
type Track = { id: string; name: string; sceneId: string };
type Folder = { categoryId: string; subdir: string; manifest: { zones: { sample: string }[] } };
type Lab = {
  electronAPI: {
    projectBinding: {
      getCurrentProject(): Promise<{ project: { id: string; scenes: { id: string }[]; activeSceneId: string } }>;
      duplicateScene(project: string, scene: string): Promise<{ success: boolean }>;
      switchActiveScene(scene: string): Promise<boolean>;
    };
    pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
    scene: { setLevel(scene: string, db: number): Promise<{ success: boolean }> };
    deck: { setGlobalBPM(bpm: number): Promise<{ success: boolean }> };
    arrangement: {
      enterMode(id: string): Promise<Reply<unknown>>;
      exitMode?(): Promise<unknown>;
      play(): Promise<Reply<unknown>>;
      stop(): Promise<unknown>;
      export(params: object): Promise<{ success: boolean }>;
      setLevelStreaming(on: boolean): Promise<unknown>;
      on(channel: 'engine:arrangementLevels', cb: (event: ArrangementLevelsEvent) => void): () => void;
    };
  };
  __SAS_BROWSER_AUDIO__: {
    play(): Promise<{ success: boolean }>;
    stop(): void;
    setMuted(muted: boolean): void;
    getLevels(): { leftDb: number; rightDb: number };
  };
  savedSong?: Blob;
  exported?: Blob;
};
/** The mean power of each track and of the output, in dB. */
type Heard = Record<string, number>;

const PANELS = ['synth', 'bass', 'drum', 'instrument'].map((name) => `@signalsandsorcery/${name}-generator`);

/** Two scenes that differ in level, tracks that differ in volume and pan. Returns the names of the tracks that must sound. */
const compose = (page: Page, sampled: boolean): Promise<string[]> => page.evaluate(async ([withSamples, panels]) => {
  const { projectBinding, pluginHost, scene, deck } = (window as unknown as Lab).electronAPI;
  const [synth, bass, drum, instrument] = panels;
  const { project } = await projectBinding.getCurrentProject();
  const [{ id: first }] = project.scenes;
  const add = async (plugin: string, name: string, role: string, volume: number, pan: number, pitch: number, every: number): Promise<string> => {
    const { id } = await pluginHost.invoke<{ id: string }>(plugin, 'createTrack', [{ name, role }], first);
    const notes = Array.from({ length: 16 / every }, (_, i) => ({
      pitch: pitch + (plugin === drum ? 0 : i % 5), velocity: 70 + 3 * (i % 16), startBeat: i * every, durationBeats: every * 0.9,
    }));
    await pluginHost.invoke(plugin, 'writeMidiClip', [id, { notes }], first);
    await pluginHost.invoke(plugin, 'setTrackVolume', [id, volume], first);
    await pluginHost.invoke(plugin, 'setTrackPan', [id, pan], first);
    return id;
  };
  const names = ['Lead', 'Low'];
  await add(synth, 'Lead', 'lead', 0.5, -0.6, 64, 1);
  await add(bass, 'Low', 'bass', 0.8, 0, 33, 1);
  if (withSamples) {
    const root = 'opfs://browser-packs';
    const files = await pluginHost.invoke<string[]>(drum, 'listAudioFiles', [root]);
    for (const [name, role, volume, pan] of [['Kick', 'kick', 0.8, 0], ['Snare', 'snare', 0.6, 0.3]] as const) {
      const path = files.filter((file) => file.includes(`/${role}/`)).pop();
      if (!path) throw new Error(`No ${role} in the sample library`);
      const id = await add(drum, name, role, volume, pan, 60, role === 'kick' ? 1 : 2);
      await pluginHost.invoke(drum, 'setTrackDrumKit', [id, { samplePath: path }], first);
      names.push(name);
    }
    const { folders } = await pluginHost.invoke<{ folders: Folder[] }>(instrument, 'scanInstrumentLibrary', [root]);
    const folder = folders[folders.length - 1];
    if (!folder) throw new Error('No instrument in the sample library');
    const id = await add(instrument, 'Sampled', folder.categoryId, 0.7, 0.5, 60, 1);
    const samplePath = [root, folder.categoryId, folder.subdir, folder.manifest.zones[0].sample].join('/');
    await pluginHost.invoke(instrument, 'setTrackInstrumentSampler', [id, { zones: [{ samplePath }] }], first);
    names.push('Sampled');
  }
  await deck.setGlobalBPM(140);
  if (!(await projectBinding.duplicateScene(project.id, first)).success) throw new Error('No second scene');
  const { project: { scenes } } = await projectBinding.getCurrentProject();
  await scene.setLevel(first, -3);
  await scene.setLevel(scenes[1].id, -12);
  // An arrangement of both scenes, as the Arranger makes it when it is first opened.
  const view = await (window as unknown as Lab).electronAPI.arrangement.enterMode(project.id);
  if (!view.ok) throw new Error(view.error);
  return names;
}, [sampled, PANELS] as const);

/** Each scene as Compose loops it, over two passes. */
const scenesHeard = (page: Page): Promise<Heard> => page.evaluate(async (panels) => {
  const lab = window as unknown as Lab;
  const { projectBinding, pluginHost } = lab.electronAPI;
  const audio = lab.__SAS_BROWSER_AUDIO__;
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const power: Record<string, { sum: number; count: number }> = {};
  const add = (key: string, db: number): void => {
    const at = power[key] ??= { sum: 0, count: 0 };
    at.sum += 10 ** (db / 10);
    at.count += 1;
  };
  audio.setMuted(false);
  const { project } = await projectBinding.getCurrentProject();
  for (const [index, { id }] of project.scenes.entries()) {
    if (id !== (await projectBinding.getCurrentProject()).project.activeSceneId && !(await projectBinding.switchActiveScene(id))) {
      throw new Error(`Scene ${index + 1} was not opened`);
    }
    const names = new Map<string, string>();
    for (const plugin of panels) {
      for (const track of await pluginHost.invoke<Track[]>(plugin, 'getPluginTracks', [], id)) names.set(track.id, track.name);
    }
    if (!(await audio.play()).success) throw new Error('Play refused');
    await wait(1000);
    const passes = 2 * 16 * 60_000 / 140;
    for (const end = performance.now() + passes; performance.now() < end; await wait(30)) {
      for (const plugin of panels) {
        for (const { trackId, peakDb } of await pluginHost.invoke<{ trackId: string; peakDb: number }[]>(plugin, 'getTrackLevels', [], id)) {
          if (names.has(trackId)) add(`scene ${index + 1}, ${names.get(trackId)}`, peakDb);
        }
      }
      const { leftDb, rightDb } = audio.getLevels();
      add(`scene ${index + 1}, left`, leftDb);
      add(`scene ${index + 1}, right`, rightDb);
    }
    audio.stop();
    await wait(400);
  }
  return Object.fromEntries(Object.entries(power).map(([key, { sum, count }]) => [key, 10 * Math.log10(sum / count)]));
}, PANELS);

/** The whole song once, from its start, as the Arranger plays it. */
const songHeard = (page: Page): Promise<Heard> => page.evaluate(async (panels) => {
  const { projectBinding, pluginHost, arrangement } = (window as unknown as Lab).electronAPI;
  const { project } = await projectBinding.getCurrentProject();
  const names = new Map<string, string>();
  for (const [index, { id }] of project.scenes.entries()) {
    for (const plugin of panels) {
      for (const track of await pluginHost.invoke<Track[]>(plugin, 'getPluginTracks', [], id)) names.set(`${id}|${track.id}`, `section ${index + 1}, ${track.name}`);
    }
  }
  const view = await arrangement.enterMode(project.id);
  if (!view.ok) throw new Error(view.error);
  const power: Record<string, { sum: number; count: number }> = {};
  let last = -1;
  const add = (key: string, db: number): void => {
    const at = power[key] ??= { sum: 0, count: 0 };
    at.sum += 10 ** (db / 10);
    at.count += 1;
  };
  const off = arrangement.on('engine:arrangementLevels', ({ master, tracks, positionSeconds }) => {
    last = Math.max(last, positionSeconds ?? 0);
    const section = (positionSeconds ?? 0) < 16 * 60 / 140 ? 1 : 2;
    add(`section ${section}, left`, master.leftDb);
    add(`section ${section}, right`, master.rightDb);
    for (const [key, { peakDb }] of Object.entries(tracks)) add(names.get(key) ?? key, peakDb);
  });
  await arrangement.setLevelStreaming(true);
  try {
    const play = await arrangement.play();
    if (!play.ok) throw new Error(play.error);
    // Two scenes of four bars at 140 BPM.
    await new Promise((resolve) => setTimeout(resolve, 2 * 16 * 60_000 / 140 - 300));
  } finally {
    off();
    await arrangement.stop();
    await arrangement.setLevelStreaming(false);
  }
  if (last < 12) throw new Error(`The song only reached ${last} s`);
  return Object.fromEntries(Object.entries(power).map(([key, { sum, count }]) => [key, 10 * Math.log10(sum / count)]));
}, PANELS);

/** Saves the open song through the menu; the page keeps the file it makes. project-files.spec.ts has the real dialog and download. */
async function saveToFile(page: Page): Promise<Buffer> {
  await page.evaluate(() => {
    const make = URL.createObjectURL.bind(URL);
    window.prompt = () => 'By sound';
    URL.createObjectURL = (made: Blob | MediaSource) => {
      if (made instanceof Blob && made.type === 'application/vnd.sasplay') (window as unknown as Lab).savedSong = made;
      return make(made);
    };
  });
  await projectCommand(page, 'Save As...');
  await page.waitForFunction(() => 'savedSong' in window);
  return Buffer.from(await page.evaluate(async () =>
    Array.from(new Uint8Array(await (window as unknown as { savedSong: Blob }).savedSong.arrayBuffer()))));
}

/** The Arranger's song as it is exported: each stem's bytes, by its name. The files of a ZIP without compression, by the list at its end. */
async function stems(page: Page): Promise<Map<string, Buffer>> {
  await page.evaluate(async () => {
    const lab = window as unknown as Lab;
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (made: Blob | MediaSource) => {
      if (made instanceof Blob) lab.exported = made;
      return make(made);
    };
    const { arrangement, projectBinding } = lab.electronAPI;
    await arrangement.enterMode((await projectBinding.getCurrentProject()).project.id);
    if (!(await arrangement.export({ name: 'Stems', outputs: ['mix', 'stems'] })).success) throw new Error('No export');
  });
  await page.waitForFunction(() => 'exported' in window, undefined, { timeout: 60_000 });
  const zip = Buffer.from(await page.evaluate(async () => {
    const reader = new FileReader();
    await new Promise((done) => { reader.onload = done; reader.readAsDataURL((window as unknown as Lab).exported!); });
    return String(reader.result).split(',')[1];
  }), 'base64');
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  const files = new Map<string, Buffer>();
  let at = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n -= 1) {
    const [size, title, local] = [zip.readUInt32LE(at + 20), zip.readUInt16LE(at + 28), zip.readUInt32LE(at + 42)];
    const from = local + 30 + zip.readUInt16LE(local + 26);
    files.set(zip.toString('utf8', at + 46, at + 46 + title).split(' ').pop()!, zip.subarray(from, from + size));
    at += 46 + title;
  }
  return files;
}

/** A sound whose hits are short and rare: compared in the exported song. */
const HITS = /, (Kick|Snare)$/;

test('a saved song sounds the same from its file: every scene, and the song in the Arranger @web', async ({ page }) => {
  test.setTimeout(300_000);
  await bootstrapWorkstation(page);
  const names = await compose(page, process.env.WEB_STUDIO_SAMPLER === '1');
  const open = { ...(await songHeard(page)), ...(await scenesHeard(page)) };
  for (const name of names) {
    for (const part of ['scene 1', 'scene 2', 'section 1', 'section 2']) expect(open[`${part}, ${name}`], `${part}, ${name}`).toBeGreaterThan(-60);
  }
  // The scene levels are heard, so a file that lost them could not pass below.
  expect(open['scene 1, left'] - open['scene 2, left']).toBeGreaterThan(5);
  expect(open['section 1, left'] - open['section 2, left'], 'the Arranger plays the scene levels').toBeGreaterThan(5);

  const drawn = await stems(page);
  const buffer = await saveToFile(page);
  await page.evaluate(() => localStorage.clear());
  await bootstrapWorkstation(page);
  const choose = page.waitForEvent('filechooser')
    .then((dialog) => dialog.setFiles({ name: 'by-sound.sasplay', mimeType: 'application/zip', buffer }));
  await Promise.all([choose, projectCommand(page, 'Open...')]);
  await expect.poll(() => page.evaluate(async () =>
    (await (window as unknown as Lab).electronAPI.projectBinding.getCurrentProject()).project.scenes.length)).toBe(2);
  const file = { ...(await songHeard(page)), ...(await scenesHeard(page)) };

  const again = await stems(page);
  const table = Object.keys(open).map((key) => `${key}: ${open[key].toFixed(1)} open, ${file[key]?.toFixed(1)} from the file`);
  console.log(table.join('\n'));
  expect(Object.keys(file).sort()).toEqual(Object.keys(open).sort());
  // Two readings of the same sound differ by up to half a dB.
  const apart = Object.keys(open).filter((key) => !HITS.test(key) && Math.abs(open[key] - file[key]) > 1);
  expect(apart, table.join('\n')).toEqual([]);
  // Every stem is the same bytes, the drums with them. The Mix is their sum, in an order that is not kept.
  expect([...again.keys()]).toEqual([...drawn.keys()]);
  expect([...drawn.keys()]).toEqual(expect.arrayContaining(['Mix.wav', 'Synths.wav', 'Bass.wav', ...(process.env.WEB_STUDIO_SAMPLER === '1' ? ['Drums.wav', 'Instruments.wav'] : [])]));
  for (const [name, bytes] of drawn) if (name !== 'Mix.wav') expect(again.get(name)!.equals(bytes), `${name} is the same from the file`).toBe(true);
});
