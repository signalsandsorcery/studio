import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady } from '../flows/studio-page';
import { isolated } from './isolated-profile';

/*
 * A save that cannot finish: the app is quit in the middle of one, and the disk is full. Afterwards a project is the
 * old one or the new one, whole, as read back from a fresh start; nothing the app had confirmed is lost.
 */

type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }>; getState(): Promise<{ boundProject?: { projectId: string } }>; openProject(id: string): Promise<{ success: boolean; error?: string }>;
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

test.describe('A save that cannot finish, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  test('quit in the middle of many edits: every part is one whole take, and no confirmed take is lost', async ({ page, electronApp }) => {
    const { sceneId, ids, project } = await newSong(page);
    let app = electronApp;
    let window = page;
    let sent = 0;
    let interrupted = 0;
    try {
      for (const [round, enough] of [1, 5, 12].entries()) {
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
        await expect.poll(async () => Math.min(...(await state()).confirmed), { intervals: [5] }).toBeGreaterThanOrEqual(start + enough);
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
      expect(interrupted, 'the app was quit while takes were still on their way').toBe(3);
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
    test.skip(process.platform !== 'darwin', 'The small disk is a macOS disk image');
    const { sceneId, ids, project } = await newSong(page);
    const image = info.outputPath('small.dmg');
    const disk = info.outputPath('small');
    execFileSync('hdiutil', ['create', '-quiet', '-size', '8m', '-fs', 'HFS+', '-volname', 'SmallDisk', image]);
    mkdirSync(disk);
    execFileSync('hdiutil', ['attach', '-quiet', '-nobrowse', '-mountpoint', disk, image]);
    try {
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
    } finally {
      execFileSync('hdiutil', ['detach', '-quiet', '-force', disk]);
    }
  });
});
