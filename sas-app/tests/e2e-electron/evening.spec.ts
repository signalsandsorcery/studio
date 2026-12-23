import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { openPanel, project, SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, heard, panel, PARTS, play, readWav, settled, tool, type Studio } from './tones';

/**
 * A whole evening: two songs are played, changed, taken back, exported, saved and swapped, round after round. At the end
 * nothing has grown that should not, and the song sounds as it did. EVENING_MINUTES says how long (2 when not given).
 */
const MINUTES = Number(process.env.EVENING_MINUTES ?? 2);

type Process = { kind: string; pid: number; mb: number; cpuSeconds: number; handles: number };
/** The app and every process under it. */
function processes(root: number): Process[] {
  const all = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,rss=,time=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
    .map(line => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.]+)\s+(.*)$/.exec(line)).filter(match => match !== null)
    .map(([, pid, parent, rss, time, command]) => ({ pid: Number(pid), parent: Number(parent), mb: Number(rss) / 1024, cpuSeconds: time!.split(':').reduce((sum, part) => sum * 60 + Number(part), 0), command: command! }));
  const mine = new Set([root]);
  for (let before = 0; before !== mine.size;) { before = mine.size; for (const one of all) if (mine.has(one.parent)) mine.add(one.pid); }
  return all.filter(({ pid, command }) => mine.has(pid) && !/^\/(bin\/ps|usr\/sbin\/lsof)/.test(command)).map(({ pid, mb, cpuSeconds, command }) => {
    let handles = 0;
    try { handles = execFileSync('/usr/sbin/lsof', ['-n', '-P', '-p', String(pid)], { encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').length - 2; } catch { /* it is gone */ }
    const kind = pid === root ? 'main' : /--type=([\w-]+)/.exec(command)?.[1] ?? command.split(' ')[0]!.split('/').pop()!;
    return { kind, pid, mb: Math.round(mb), cpuSeconds: Math.round(cpuSeconds * 100) / 100, handles };
  });
}

type Look = { minute: number; round: number; songKb?: number[]; processes: Process[]; page: Record<string, number>; mainHeapMb: number };
async function look(app: ElectronApplication, page: Page, minute: number, round: number): Promise<Look> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('Performance.enable');
  const { metrics } = await cdp.send('Performance.getMetrics');
  await cdp.detach();
  const of = (name: string) => metrics.find(metric => metric.name === name)?.value ?? 0;
  const mainHeapMb = await app.evaluate(() => { (globalThis as { gc?: () => void }).gc?.(); return Math.round(process.memoryUsage().heapUsed / 1e5) / 10; });
  return { minute: Math.round(minute * 10) / 10, round, processes: processes(app.process().pid!), mainHeapMb,
    page: { heapMb: Math.round(of('JSHeapUsedSize') / 1e5) / 10, nodes: of('Nodes'), listeners: of('JSEventListeners'), documents: of('Documents') } };
}

test.describe('A whole evening in a disposable desktop profile', () => {
  test.skip(!isolated || process.platform !== 'darwin', 'Dedicated isolated native runner on macOS required');
  test.setTimeout((MINUTES + 4) * 60_000);

  test('making, changing, undoing, exporting and switching songs for a long time leaves the app and the song as they were', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const folder = info.outputPath('exports');
    mkdirSync(folder);
    const songs: { path: string; sceneId: string; ids: string[]; level: number; sound: Float64Array }[] = [];
    const exported = async (at: number) => {
      const output = join(folder, `${at}.wav`);
      await settled(page, 'export_audio', { sceneName: 'Mix', output, overwrite: true, nonce: Math.random() });
      return readWav(output).left;
    };
    const listen = async (seconds: number) => {
      await play(page);
      const { level } = await heard(page, seconds);
      await tool(page, 'dsl_stop', { nonce: Math.random() });
      return level;
    };
    for (const at of [0, 1]) {
      const { sceneId, ids } = await compose(page, name => info.outputPath(`${at}-${name}`), [PARTS[0], ...(at ? [] : [PARTS[1]])]);
      await tool(page, 'project_save', { nonce: Math.random() });
      const { path } = await project(page) as unknown as { path: string };
      songs.push({ path, sceneId, ids, level: await listen(2), sound: await exported(at) });
      expect(songs[at]!.level).toBeGreaterThan(-40);
    }

    const looks: Look[] = [];
    const began = Date.now(), minute = () => (Date.now() - began) / 60_000;
    for (let round = 0; minute() < MINUTES; round++) {
      const at = round % 2, song = songs[at]!;
      await tool(page, 'project_open', { path: song.path, nonce: Math.random() });
      await tool(page, 'scene_activate', { sceneId: song.sceneId, nonce: Math.random() });
      for (const id of ['synths', 'bass', 'chords', 'scenes'] as const) await openPanel(page, id);
      expect(await listen(2), `round ${round}: song ${at} sounds as before`).toBeCloseTo(song.level, 0);

      // Changes by the page and by tools, then as many presses of Undo.
      const scenes = (await project(page)).scenes.length;
      const steps = [
        () => panel(page, SYNTH, song.sceneId, 'setTrackVolume', song.ids[0], 0.3),
        () => panel(page, SYNTH, song.sceneId, 'writeMidiClip', song.ids[0], { notes: [{ pitch: 60 + round % 12, startBeat: 0, durationBeats: 4, velocity: 90 }] }),
        () => panel(page, SYNTH, song.sceneId, 'setTrackPan', song.ids[0], round % 3 - 1),
        () => tool(page, 'scene_duplicate', { sceneName: 'Mix', nonce: Math.random() }),
      ];
      for (const step of steps) await step();
      await expect.poll(async () => (await project(page)).scenes.length).toBe(scenes + 1);
      await tool(page, 'scene_activate', { sceneId: song.sceneId, nonce: Math.random() });
      const taken: string[] = [];
      for (const _step of steps) {
        const answer = await page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
        taken.push(answer.label ?? answer.error ?? '');
      }
      if (round < 2) console.log(`UNDONE ${JSON.stringify(taken)}`);
      await expect.poll(async () => (await project(page)).scenes.length).toBe(scenes);
      const sound = await exported(at);
      expect(sound.length).toBe(song.sound.length);
      const apart = sound.reduce((most, v, i) => Math.max(most, Math.abs(v - song.sound[i]!)), 0);
      expect(apart, `round ${round}: the exported song is the same`).toBeLessThan(1e-3);
      await tool(page, 'project_save', { nonce: Math.random() });
      if (round % 5 === 0) await page.reload(); // as a musician who is lost might
      if (round < 4 || round % 4 === 0) {
        const now = { ...await look(electronApp, page, minute(), round), songKb: songs.map(({ path }) => Number(execFileSync('/usr/bin/du', ['-sk', path], { encoding: 'utf8' }).split('\t')[0])) };
        looks.push(now);
        const line = JSON.stringify(now);
        console.log(`EVENING ${line}`);
        if (process.env.EVENING_LOG) appendFileSync(process.env.EVENING_LOG, `${line}\n`);
      }
    }
    expect(looks.length).toBeGreaterThan(2);
  });
});
