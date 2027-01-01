import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady } from '../flows/studio-page';
import { isolated } from './isolated-profile';

/*
 * A save that cannot finish: the app is quit in the middle of one, and the disk is full. Afterwards a project is the
 * old one or the new one, whole, as read back from a fresh start; nothing the app had confirmed is lost, and a change that
 * could not be saved is never given up without a question.
 */

type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }>; getState(): Promise<{ boundProject?: { projectId: string } }>; openProject(id: string): Promise<{ success: boolean; error?: string; cancelled?: boolean }>;
    saveProjectAs(id: string): Promise<{ success: boolean; error?: string; canceled?: boolean }> };
  projectBinding: {
    getCurrentProject(): Promise<{ success: boolean; project: { id: string; active_scene_id: string } }>;
  };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], sceneId: string): Promise<unknown> };
} };
const SYNTH = '@signalsandsorcery/synth-generator';
const NOTES = 48;
const EXT = '.sasproject';

const invoke = (page: Page, sceneId: string, method: string, ...args: unknown[]) => page.evaluate(([p, m, a, s]) =>
  (window as unknown as Studio).electronAPI.pluginHost.invoke(p, m, a, s), [SYNTH, method, args, sceneId] as const);
const projectId = async (page: Page) => (await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.getState())).boundProject?.projectId;
const sceneOf = async (page: Page) => (await page.evaluate(() => (window as unknown as Studio).electronAPI.projectBinding.getCurrentProject())).project.active_scene_id;

/** Take `take` of a part: every note says which take it belongs to, so a mixture of two takes is seen. */
const part = (take: number) => ({ notes: Array.from({ length: NOTES }, (_, i) => ({ pitch: 36 + (take % 60), startBeat: i / 4, durationBeats: 0.25, velocity: 1 + (take % 120) })) });

/** The one take a track holds. Fails when the part is not whole. */
async function takeOf(page: Page, sceneId: string, id: string): Promise<number> {
  const reply = await invoke(page, sceneId, 'readMidiNotes', id) as { clips?: { notes: { velocity: number; pitch: number }[] }[]; notes?: { velocity: number; pitch: number }[] };
  const notes = reply.notes ?? (reply.clips ?? []).flatMap(clip => clip.notes);
  expect(notes, 'every note of one take').toHaveLength(NOTES);
  const takes = [...new Set(notes.map(note => `${note.velocity}/${note.pitch}`))];
  expect(takes, 'one take, not a mixture').toHaveLength(1);
  return notes[0]!.velocity - 1;
}

async function newSong(page: Page): Promise<{ sceneId: string; ids: string[]; project: string }> {
  expect((await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject())).success).toBe(true);
  await page.reload();
  await apiReady(page);
  const sceneId = await sceneOf(page);
  const ids: string[] = [];
  for (const name of ['One', 'Two']) {
    const { id } = await invoke(page, sceneId, 'createTrack', { name, role: 'lead' }) as { id: string };
    await invoke(page, sceneId, 'writeMidiClip', id, part(0));
    ids.push(id);
  }
  return { sceneId, ids, project: (await projectId(page))! };
}

/** The next Save As picks this path in the native window. */
const pick = (app: ElectronApplication, filePath: string) => app.evaluate(({ dialog }, to) => {
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: to });
}, filePath);

const open = async (page: Page, id: string) => {
  const answer = await page.evaluate(p => (window as unknown as Studio).electronAPI.binding.openProject(p), id);
  expect(answer, answer.error).toMatchObject({ success: true });
  await expect.poll(() => projectId(page)).toBe(id);
};

const askToOpen = (page: Page, id: string) => page.evaluate(p => (window as unknown as Studio).electronAPI.binding.openProject(p), id);

/** Presses these buttons in the next questions, one each, and writes down what was asked. A question more is cancelled. */
const press = (app: ElectronApplication, ...buttons: string[]) => app.evaluate(({ dialog }, list) => {
  const asked: string[] = [];
  (globalThis as { asked?: string[] }).asked = asked;
  dialog.showMessageBox = (async (...args: unknown[]) => {
    const { message, detail, buttons: shown = [] } = args[args.length - 1] as { message: string; detail?: string; buttons?: string[] };
    asked.push([message, detail, shown.join(' / ')].join(' | '));
    return { response: shown.indexOf(list.shift() ?? 'Cancel'), checkboxChecked: false };
  }) as typeof dialog.showMessageBox;
}, buttons);
const asked = (app: ElectronApplication) => app.evaluate(() => (globalThis as { asked?: string[] }).asked);

/** `sas`, as a shell would run it. */
const sas = (...args: string[]): Promise<{ code: number; out: string; err: string }> => new Promise(done => {
  execFile(process.execPath, [path.resolve(__dirname, '../../dist/cli/sas.js'), ...args],
    { env: { ...process.env, SAS_API_URL: `http://127.0.0.1:${process.env.SAS_API_PORT}` }, timeout: 60_000 },
    (error, out, err) => done({ code: error ? Number(error.code ?? 1) : 0, out, err }));
});

/**
 * A disk of 8 MB of the test's own, thrown away afterwards. On macOS a disk image. On Linux a part of the memory, which only
 * a runner with mounts of its own can give: `unshare --user --map-current-user --mount --keep-caps <the runner>`.
 */
async function onSmallDisk(info: TestInfo, work: (disk: string, cable: { pull(): void; plug(): void }) => Promise<void>): Promise<void> {
  const linux = process.platform === 'linux';
  test.skip(!linux && process.platform !== 'darwin', 'The small disk is for macOS and Linux');
  const image = info.outputPath(linux ? 'small-kept' : 'small.dmg');
  const disk = info.outputPath('small');
  const run = (command: string, ...args: string[]) => execFileSync(command, args, { stdio: 'pipe' });
  let there = false;
  const plug = (): void => {
    mkdirSync(disk, { recursive: true });
    if (linux) run('mount', '--bind', image, disk); else run('hdiutil', 'attach', '-quiet', '-nobrowse', '-mountpoint', disk, image);
    there = true;
  };
  const pull = (): void => { if (linux) run('umount', '--lazy', disk); else run('hdiutil', 'detach', '-quiet', '-force', disk); there = false; };
  try {
    if (linux) {
      mkdirSync(image);
      run('mount', '-t', 'tmpfs', '-o', 'size=8m', `small${process.pid}`, image);
    } else run('hdiutil', 'create', '-quiet', '-size', '8m', '-fs', 'HFS+', '-volname', `Small${process.pid}`, image);
    plug();
  } catch (error) {
    test.skip(true, `This computer makes no small disk here: ${String(error)}`);
  }
  try { await work(disk, { pull, plug }); } finally {
    if (there) pull();
    if (linux) run('umount', '--lazy', image);
  }
}
/** Nothing fits on it any more. */
const fill = (disk: string): void => {
  const { bavail, bsize } = statfsSync(disk);
  writeFileSync(path.join(disk, 'filler'), Buffer.alloc(bavail * bsize, 1));
};
/** The folder takes no new file and gives none away, or it does again. Windows has rights in the place of modes. */
const setClosed = (folder: string, closed: boolean): void => {
  if (process.platform !== 'win32') return chmodSync(folder, closed ? 0o555 : 0o755);
  const everyone = '*S-1-1-0';
  execFileSync('icacls', [folder, ...(closed ? ['/deny', `${everyone}:(WD,AD,DC)`] : ['/remove:d', everyone])], { stdio: ['ignore', 'ignore', 'inherit'] });
};
const makeRoom = (disk: string): void => rmSync(path.join(disk, 'filler'));

const FULL = /The disk is full\. Your last change is still here, but not saved\./;
const QUESTION = (name: string, why: string, way: string, without: string) =>
  `Your last change is not saved | The last change to "${name}" is not saved, because ${why}.\n\nSave As… keeps it: ${way} | Save As… / ${without} / Cancel`;
const ROOM = 'choose a place with free space. Or make room on this disk first, then Save As… works here too.';

test.describe('A save that cannot finish, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  // A test that ended early may leave a change that is not saved: Studio would ask about it when it is closed, and wait.
  test.afterEach(({ electronApp }) => electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  }).catch(() => undefined));

  test('quit in the middle of many edits: every part is one whole take, and no confirmed take is lost', async ({ page, electronApp }) => {
    const { sceneId, ids, project } = await newSong(page);
    let app = electronApp;
    let window = page;
    let sent = 0;
    let interrupted = 0;
    try {
      for (const [round, enough] of [1, 1, 3].entries()) {
        // Thirty-five takes are on their way, none of them waited for; the page notes each take the app confirms.
        await window.evaluate(([plugin, scene, tracks, start, takes]) => {
          const w = window as unknown as Studio & { confirmed: number[]; refused: string[] };
          w.confirmed = tracks.map(() => 0);
          w.refused = [];
          for (const [n, notes] of takes.entries()) for (const [t, track] of tracks.entries()) {
            void w.electronAPI.pluginHost.invoke(plugin, 'writeMidiClip', [track, notes], scene).then(answer => {
              const text = JSON.stringify(answer ?? null);
              if (text.includes('__sasPluginError')) w.refused.push(text.slice(0, 200)); else w.confirmed[t] = start + n;
            }, (error: unknown) => { w.refused.push(String(error).slice(0, 200)); });
          }
        }, [SYNTH, sceneId, ids, sent + 1, Array.from({ length: 35 }, (_, n) => part(sent + 1 + n))] as const);
        const start = sent;
        sent += 35;
        const state = () => window.evaluate(() => { const w = window as unknown as { confirmed: number[]; refused: string[] }; return { confirmed: [...w.confirmed], refused: [...w.refused] }; });
        await window.waitForFunction(least => Math.min(...(window as unknown as { confirmed: number[] }).confirmed) >= least, start + enough, { polling: 1 });
        const { confirmed, refused } = await state();
        expect(refused, 'no take is refused').toEqual([]);
        if (Math.min(...confirmed) < sent) interrupted++;
        const next = await restartApp(app);
        [app, window] = [next.newApp, next.newPage];
        await apiReady(window);

        await open(window, project);
        const kept: number[] = [];
        for (const [t, id] of ids.entries()) {
          kept[t] = await takeOf(window, sceneId, id);
          expect(kept[t], `track ${t + 1}: a take the app had confirmed is kept`).toBeGreaterThanOrEqual(confirmed[t]!);
          expect(kept[t]).toBeLessThanOrEqual(sent);
        }
        console.log('MEASURED', JSON.stringify({ round, confirmed, kept, sent }));
        // The song can be edited on: the restart left nothing locked.
        await invoke(window, sceneId, 'writeMidiClip', ids[0], part(sent));
        await expect.poll(() => takeOf(window, sceneId, ids[0]!)).toBe(sent);
      }
      // A fast computer may have taken them all before the quit reaches it.
      expect(interrupted, 'the app was quit while takes were still on their way').toBeGreaterThanOrEqual(1);
    } finally {
      await app.close();
    }
  });

  test('quit in the middle of Save As: the copy is whole or not there, and the song is as it was', async ({ page, electronApp }, info) => {
    const { sceneId, ids, project } = await newSong(page);
    const copies = info.outputPath('copies');
    mkdirSync(copies);
    let app = electronApp;
    let window = page;
    let interrupted = 0;
    try {
      for (const [round, wait] of [0, 10, 40].entries()) {
        const target = path.join(copies, `Copy ${round}${EXT}`);
        await pick(app, target);
        await window.evaluate(id => {
          const w = window as unknown as Studio & { answered: unknown };
          w.answered = null;
          void w.electronAPI.binding.saveProjectAs(id).then(answer => { w.answered = answer; }, (error: unknown) => { w.answered = String(error); });
        }, project);
        await window.waitForTimeout(wait);
        const answered = await window.evaluate(() => (window as unknown as { answered: unknown }).answered);
        if (answered === null) interrupted++;
        const next = await restartApp(app);
        [app, window] = [next.newApp, next.newPage];
        await apiReady(window);

        const copied = existsSync(target);
        if (copied) {
          await open(window, `core:${target}`);
          const copyScene = await sceneOf(window);
          const tracks = await invoke(window, copyScene, 'getPluginTracks') as { id: string }[];
          expect(tracks, 'the copy has both tracks').toHaveLength(2);
          for (const { id } of tracks) expect(await takeOf(window, copyScene, id), 'the copy holds what the song holds').toBe(round);
        }
        console.log('MEASURED', JSON.stringify({ round, wait, answered, copied, folder: readdirSync(copies) }));
        await open(window, project);
        for (const id of ids) {
          expect(await takeOf(window, sceneId, id), 'the song is as it was').toBe(round);
          await invoke(window, sceneId, 'writeMidiClip', id, part(round + 1));
          expect(await takeOf(window, sceneId, id), 'and can be edited on').toBe(round + 1);
        }
      }
      expect(interrupted, 'the app was quit before Save As had answered').toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });

  test('disk full during Save As: refused in words, the open project untouched, and it works once there is room', async ({ page, electronApp }, info) => {
    const { sceneId, ids, project } = await newSong(page);
    await onSmallDisk(info, async disk => {
      const filler = path.join(disk, 'filler');
      const { bavail, bsize } = statfsSync(disk);
      writeFileSync(filler, Buffer.alloc(bavail * bsize - 8192, 1));
      console.log('MEASURED free bytes', statfsSync(disk).bavail * statfsSync(disk).bsize);
      const target = path.join(disk, `Copy${EXT}`);
      await pick(electronApp, target);
      const save = () => page.evaluate(id => (window as unknown as Studio).electronAPI.binding.saveProjectAs(id), project);
      const refused = await save();
      console.log('MEASURED refusal', JSON.stringify(refused), readdirSync(disk));
      expect(refused.success).toBe(false);
      expect(refused.error, 'the refusal names the cause').toMatch(/disk|space|full/i);
      expect(refused.error, 'in words, not a code').not.toMatch(/ENOSPC|os error|[A-Z]+_[A-Z]+/);
      expect(readdirSync(disk).filter(name => name.includes('Copy')), 'nothing half-written is left').toEqual([]);

      expect(await projectId(page), 'the open project is still the source').toBe(project);
      for (const id of ids) expect(await takeOf(page, sceneId, id)).toBe(0);
      await invoke(page, sceneId, 'writeMidiClip', ids[0], part(7));
      await expect.poll(() => takeOf(page, sceneId, ids[0]!)).toBe(7);

      rmSync(filler);
      expect(await save(), 'with room it works').toMatchObject({ success: true });
      await expect.poll(() => projectId(page)).toBe(`core:${target}`);
      expect(await takeOf(page, await sceneOf(page), (await invoke(page, await sceneOf(page), 'getPluginTracks') as { id: string }[])[0]!.id)).toBe(7);
      await open(page, project); // let go of the small disk
    });
  });

  test('the disk is full while the song is worked on: another project does not open over the change unasked, and Save As keeps it', async ({ page, electronApp }, info) => {
    const { sceneId, ids: [id], project } = await newSong(page);
    await onSmallDisk(info, async disk => {
      const save = (to: string) => pick(electronApp, to).then(() => page.evaluate(async () => {
        const { electronAPI: api } = window as unknown as Studio;
        return api.binding.saveProjectAs((await api.binding.getState()).boundProject!.projectId);
      }));
      const song = path.join(disk, `Song${EXT}`);
      const kept = path.join(disk, `Kept${EXT}`);
      expect(await save(song)).toMatchObject({ success: true });
      await expect.poll(() => projectId(page)).toBe(`core:${song}`);

      fill(disk);
      await invoke(page, sceneId, 'writeMidiClip', id, part(1));
      await expect(page.getByText(FULL).first()).toBeVisible();

      // Cancel: everything stays, and the question says both ways to keep the change.
      await press(electronApp, 'Cancel');
      expect(await askToOpen(page, project)).toMatchObject({ success: false, cancelled: true });
      expect(await asked(electronApp)).toEqual([QUESTION('Song', 'the disk is full', ROOM, 'Open without the last change')]);
      expect(await projectId(page)).toBe(`core:${song}`);
      expect(await takeOf(page, sceneId, id!)).toBe(1);

      // A command asks nothing: it refuses, with a code.
      const refused = await sas('run', 'project_switch', '-p', `projectId=${project}`);
      expect(refused.code).toBe(1);
      expect(refused.out + refused.err).toContain('OUTGOING_UNSAVED');
      expect(await projectId(page)).toBe(`core:${song}`);

      // With room again Save As works on the same disk, and the other project opens.
      makeRoom(disk);
      await press(electronApp, 'Save As…');
      await pick(electronApp, kept);
      expect(await askToOpen(page, project)).toMatchObject({ success: true });
      await expect.poll(() => projectId(page)).toBe(project);
      expect(await takeOf(page, sceneId, id!)).toBe(0);
      await press(electronApp);
      await open(page, `core:${kept}`);
      expect(await takeOf(page, sceneId, id!), 'the copy has the change').toBe(1);
      await open(page, `core:${song}`);
      expect(await takeOf(page, sceneId, id!), 'the full disk never had it').toBe(0);
      expect(await asked(electronApp), 'nothing is asked when all is saved').toEqual([]);

      // Without the change, when the person says so.
      fill(disk);
      await invoke(page, sceneId, 'writeMidiClip', id, part(2));
      await expect(page.getByText(FULL).first()).toBeVisible();
      await press(electronApp, 'Open without the last change');
      expect(await askToOpen(page, project)).toMatchObject({ success: true, dropped: { projectName: 'Song', changes: 1, cause: 'disk-full' } });
      makeRoom(disk);
      await open(page, `core:${song}`);
      expect(await takeOf(page, sceneId, id!)).toBe(0);
      await open(page, project); // let go of the small disk
    });
  });

  test('Quit with a change that the full disk did not take: Cancel stays, `sas quit` refuses, and Save As keeps it', async ({ page, electronApp }, info) => {
    const { sceneId, ids: [id], project } = await newSong(page);
    await onSmallDisk(info, async disk => {
      const song = path.join(disk, `Song${EXT}`);
      const kept = info.outputPath(`Kept${EXT}`);
      await pick(electronApp, song);
      expect(await page.evaluate(id => (window as unknown as Studio).electronAPI.binding.saveProjectAs(id), project)).toMatchObject({ success: true });
      await expect.poll(() => projectId(page)).toBe(`core:${song}`);
      fill(disk);
      await invoke(page, sceneId, 'writeMidiClip', id, part(1));
      await expect(page.getByText(FULL).first()).toBeVisible();

      await press(electronApp, 'Cancel');
      await electronApp.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
      await expect.poll(() => asked(electronApp)).toEqual([QUESTION('Song', 'the disk is full', ROOM, 'Quit without it')]);
      expect(await takeOf(page, sceneId, id!), 'Studio goes on').toBe(1);

      const refused = await sas('quit');
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('sas quit --discard-unsaved');
      expect(await takeOf(page, sceneId, id!)).toBe(1);

      await press(electronApp, 'Save As…');
      await pick(electronApp, kept);
      const { newApp, newPage } = await restartApp(electronApp);
      try {
        await apiReady(newPage);
        await expect(newPage.getByText('Closed without a last save')).toHaveCount(0);
        await open(newPage, `core:${kept}`);
        expect(await takeOf(newPage, sceneId, id!), 'the copy has the change').toBe(1);
      } finally { await newApp.close(); }
    });
  });

  test('the drive with the song is pulled out: the window asks before another project opens or Studio quits, `sas quit` refuses, and with the drive back the change is saved by itself', async ({ page, electronApp }, info) => {
    const { sceneId, ids: [id], project } = await newSong(page);
    await onSmallDisk(info, async (disk, { pull, plug }) => {
      const song = path.join(disk, `Song${EXT}`);
      await pick(electronApp, song);
      expect(await page.evaluate(id => (window as unknown as Studio).electronAPI.binding.saveProjectAs(id), project)).toMatchObject({ success: true });
      await expect.poll(() => projectId(page)).toBe(`core:${song}`);
      pull();
      await invoke(page, sceneId, 'writeMidiClip', id, part(1));
      await expect(page.getByText(/Your last change is still here, but not saved\./).first()).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText(/^The drive or folder with this project was not there when a change was to be written\./).first()).toBeVisible();
      const question = (without: string) => 'Your last change is not saved | The last change to "Song" is not saved, because the project\'s drive or folder is not there.\n\n' +
        `Connect the drive again, or put the folder back where it was first, then Save As… keeps it. | Save As… / ${without} / Cancel`;

      await press(electronApp, 'Cancel');
      expect(await askToOpen(page, project)).toMatchObject({ success: false, cancelled: true });
      expect(await asked(electronApp)).toEqual([question('Open without the last change')]);
      await press(electronApp, 'Cancel');
      await electronApp.evaluate(({ app }) => { setTimeout(() => app.quit(), 0); });
      await expect.poll(() => asked(electronApp)).toEqual([question('Quit without it')]);
      const refused = await sas('quit');
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('sas quit --discard-unsaved');
      expect([await projectId(page), await takeOf(page, sceneId, id!)], 'Studio goes on with the change').toEqual([`core:${song}`, 1]);

      const kept = info.outputPath(`Kept${EXT}`);
      await press(electronApp, 'Save As…', 'OK', 'Cancel');
      await pick(electronApp, kept);
      expect(await askToOpen(page, project)).toMatchObject({ success: false, cancelled: true });
      expect((await asked(electronApp))![1]).toBe('Save As did not work | Nothing was saved: the drive or folder with this project is not there, and a copy is made of its files too. Connect the drive again, or put the folder back where it was, then try again. | OK');
      expect(existsSync(kept)).toBe(false);
      plug();
      await expect(page.getByText(/Your last change is still here, but not saved\./), 'nobody pressed Save').toHaveCount(0, { timeout: 30_000 });
      await press(electronApp);
      await open(page, project);
      await open(page, `core:${song}`);
      expect(await takeOf(page, sceneId, id!), 'the change is on the drive').toBe(1);
      expect(await asked(electronApp), 'nothing is asked when all is saved').toEqual([]);
      await open(page, project); // let go of the disk
    });
  });

  test('a project folder that takes no file for a moment: the song stays open with its change, and nothing is lost', async ({ page, electronApp }, info) => {
    test.skip(process.getuid?.() === 0, 'A folder can not be closed to root');
    const { sceneId, ids, project } = await newSong(page);
    const id = ids[0]!;
    const other = info.outputPath(`Other${EXT}`);
    await pick(electronApp, other);
    expect(await page.evaluate(id => (window as unknown as Studio).electronAPI.binding.saveProjectAs(id), project)).toMatchObject({ success: true });
    await expect.poll(() => projectId(page)).toBe(`core:${other}`);
    const folder = project.replace(/^core:/, '');
    await open(page, project);
    setClosed(folder, true);
    try {
      await invoke(page, sceneId, 'writeMidiClip', id, part(3));
      await expect(page.getByText(/The project's folder can't be written\. Your last (change is|\d+ changes are) still here, but not saved\./).first()).toBeVisible({ timeout: 20_000 });
      // Nothing more is taken, and nothing that was there goes away.
      expect(await invoke(page, sceneId, 'writeMidiClip', ids[1], part(4))).toMatchObject({ __sasPluginError: { details: { reason: 'read_only_project' } } });
      expect(await takeOf(page, sceneId, id)).toBe(3);
      expect(await takeOf(page, sceneId, ids[1]!)).toBe(0);
      await press(electronApp, 'Cancel');
      expect(await askToOpen(page, `core:${other}`)).toMatchObject({ success: false, cancelled: true });
      expect((await asked(electronApp))![0]).toMatch(/because the project's folder can't be written\.\n\nSave As… keeps (it|them): choose a folder that can be written\. \| Save As… \/ Open without the last .* \/ Cancel$/);
      const refused = await sas('quit');
      expect(refused.code).toBe(1);
      expect(refused.err).toContain('sas quit --discard-unsaved');
      expect([await projectId(page), await takeOf(page, sceneId, id)], 'Studio goes on with the change').toEqual([project, 3]);
      // Before the folder opens again: then the change is saved there by itself, and nothing is asked.
      await press(electronApp, 'Save As…');
      await pick(electronApp, info.outputPath(`Kept${EXT}`));
      expect(await askToOpen(page, `core:${other}`)).toMatchObject({ success: true });
    } finally { setClosed(folder, false); }
    await open(page, `core:${info.outputPath(`Kept${EXT}`)}`);
    expect(await takeOf(page, sceneId, id!)).toBe(3);
    await open(page, project);
    expect(await takeOf(page, sceneId, id), 'its log took the change although the folder took no file').toBe(3);
  });
});
