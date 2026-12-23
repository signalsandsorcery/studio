import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { apiReady, openPanel, project } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { isolated } from './isolated-profile';
import { allow, compose, heard, panel, PARTS, play, readWav, recordTheEngine, tool } from './tones';

/**
 * Studio ended by force, as by a power cut or a Force Quit, while it is busy: every change it had confirmed is in the
 * project at the next start, and the next piece of work goes on as if nothing had happened.
 * ENDED_ROUNDS: how many moments per test (a long run tries more).
 */

const ROUNDS = Number(process.env.ENDED_ROUNDS ?? 4);
const SYNTH = '@signalsandsorcery/synth-generator';
const RECORDER = '@signalsandsorcery/recorder';
/** Moments spread over the first second and a half, never the same twice. */
const moment = (round: number): number => 40 + (round * 377) % 1500;

class Running {
  constructor(public app: ElectronApplication, public page: Page) {}
  /** Killed after `wait` ms, while `busy` works on; then started again. */
  async endDuring(wait: number, busy: () => Promise<void>): Promise<void> {
    const gone = new Promise(resolve => this.app.process().once('exit', resolve));
    let over = false;
    const work = busy().catch((error: unknown) => { if (!over) throw error; }); // a call that the end cut off
    await Promise.race([work, new Promise(resolve => setTimeout(resolve, wait))]);
    over = true;
    this.app.process().kill('SIGKILL');
    await gone;
    await Promise.race([work, new Promise(resolve => setTimeout(resolve, 1000))]);
    const { newApp, newPage } = await restartApp(this.app);
    this.app = newApp;
    this.page = newPage;
    await apiReady(newPage);
  }
  async open(path: string, sceneId: string): Promise<void> {
    await tool(this.page, 'project_open', { path });
    await tool(this.page, 'scene_activate', { sceneId });
  }
}

/** Numbered edits of three kinds, one after the other. For each kind: the last one confirmed, and the last one sent. */
class Edits {
  readonly confirmed = [0, 0, 0];
  readonly sent = [0, 0, 0];
  private next = 1;
  constructor(private readonly sceneId: string, private readonly track: string) {}
  async one(page: Page): Promise<void> {
    const n = this.next++, kind = n % 3;
    this.sent[kind] = n;
    if (kind === 0) await tool(page, 'dsl_track_rename', { trackId: this.track, name: `Take ${n}` });
    else if (kind === 1) await tool(page, 'scene_rename', { sceneId: this.sceneId, newName: `Verse ${n}` });
    else await panel(page, SYNTH, this.sceneId, 'writeMidiClip', this.track, { notes: Array.from({ length: 8 }, (_, i) => ({ pitch: 60, startBeat: i, durationBeats: 1 + n / 10_000, velocity: 100 })) });
    this.confirmed[kind] = n;
  }
  async kept(page: Page): Promise<number[]> {
    const [track] = (await tool(page, 'dsl_list_tracks', { nonce: Math.random() })).tracks as { name: string }[];
    const { scene } = await tool(page, 'sas_inspect_scene', { sceneId: this.sceneId, nonce: Math.random() }) as { scene: { name: string } };
    const read = await panel(page, SYNTH, this.sceneId, 'readMidiNotes', this.track) as { clips?: { notes: { durationBeats: number }[] }[] };
    const lengths = (read.clips ?? []).flatMap(clip => clip.notes.map(note => Math.round((note.durationBeats - 1) * 10_000)));
    expect(new Set(lengths).size, `one part, not a mixture: ${lengths}`).toBe(1);
    return [Number(/\d+$/.exec(track!.name)?.[0] ?? 0), Number(/\d+$/.exec(scene.name)?.[0] ?? 0), lengths[0]! < 0 ? 0 : lengths[0]!];
  }
  async check(page: Page, what: string): Promise<void> {
    const kept = await this.kept(page);
    console.log('MEASURED', JSON.stringify({ what, confirmed: this.confirmed, kept, sent: this.sent }));
    for (const kind of [0, 1, 2]) {
      expect(kept[kind], `${what}: a confirmed change is kept`).toBeGreaterThanOrEqual(this.confirmed[kind]!);
      expect(kept[kind], `${what}: and nothing that was never asked for`).toBeLessThanOrEqual(this.sent[kind]!);
    }
    [this.confirmed[0], this.confirmed[1], this.confirmed[2]] = [kept[0]!, kept[1]!, kept[2]!];
  }
}

test.describe('Studio ended by force in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(60_000 + ROUNDS * 40_000);
  test.beforeAll(() => { process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { delete process.env.SAS_ENGINE_SIMULATED_INPUT; });

  for (const saving of [false, true]) {
    test(saving ? 'while it saves again and again' : 'while it is edited', async ({ page, electronApp }, info) => {
      const { sceneId, ids: [track] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
      const { path } = await project(page) as unknown as { path: string };
      const run = new Running(electronApp, page), edits = new Edits(sceneId, track!);
      for (let n = 0; n < 3; n++) await edits.one(page);
      try {
        for (let round = 0; round < ROUNDS; round++) {
          const wait = moment(round), before = [...edits.confirmed];
          await run.endDuring(wait, async () => {
            for (;;) {
              await edits.one(run.page);
              if (saving) await tool(run.page, 'project_save', { nonce: Math.random() });
            }
          });
          if (wait > 500) expect(edits.confirmed, 'it was at work').not.toEqual(before);
          await run.open(path, sceneId);
          await edits.check(run.page, `after ${wait} ms`);
        }
        await play(run.page);
        expect((await heard(run.page)).level, 'the song is heard').toBeGreaterThan(-40);
      } finally {
        await run.app.close().catch(() => undefined);
      }
    });
  }

  test('while it goes from one project to another', async ({ page, electronApp }, info) => {
    const songs: { path: string; sceneId: string; edits: Edits }[] = [];
    for (const name of ['one', 'two']) {
      const { sceneId, ids: [track] } = await compose(page, file => info.outputPath(`${name}-${file}`), [PARTS[0]]);
      const edits = new Edits(sceneId, track!);
      for (let n = 0; n < 3; n++) await edits.one(page);
      songs.push({ path: (await project(page) as unknown as { path: string }).path, sceneId, edits });
    }
    const run = new Running(electronApp, page);
    try {
      for (let round = 0; round < ROUNDS; round++) {
        await run.endDuring(moment(round) * 2, async () => {
          for (let n = 0; ; n++) {
            const song = songs[n % 2]!;
            await tool(run.page, 'project_open', { path: song.path, nonce: Math.random() });
            await song.edits.one(run.page);
          }
        });
        for (const [i, { path, sceneId, edits }] of songs.entries()) {
          await run.open(path, sceneId);
          await edits.check(run.page, `project ${i + 1}, round ${round}`);
        }
      }
    } finally {
      await run.app.close().catch(() => undefined);
    }
  });

  test('while it records: what was played until then is there, and goes on a track', async ({ page, electronApp }, info) => {
    const { sceneId, ids: [synth] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const { path } = await project(page) as unknown as { path: string };
    await allow(electronApp);
    await recordTheEngine(page);
    const run = new Running(electronApp, page);
    try {
      await play(page);
      const plain = (await heard(page)).level;
      const sessions = async () => (await tool(run.page, 'recording_sessions', { nonce: Math.random() })).sessions as { sid?: string; sessionId?: string }[];
      expect(await sessions()).toEqual([]);
      await tool(page, 'recording_start', {});
      await run.endDuring(5000, () => new Promise(resolve => setTimeout(resolve, 6000)));
      await allow(run.app);
      await run.open(path, sceneId);
      await openPanel(run.page, 'recorder');
      const [session] = await sessions();
      const sessionId = String(session?.sid ?? session?.sessionId);
      await expect(run.page.getByTestId(`pending-take-${sessionId}`), 'the panel offers it').toBeVisible();
      const { chunks } = await tool(run.page, 'recording_sessions', { sessionId }) as { chunks: { chunkIndex: number }[] };
      expect(chunks.length, JSON.stringify(session)).toBeGreaterThan(0);
      const { id: take } = await panel(run.page, RECORDER, sceneId, 'createTrack', { name: 'Take' }) as { id: string };
      await tool(run.page, 'recording_attach', { sessionId, chunkIndex: chunks[0]!.chunkIndex, trackId: take });
      await tool(run.page, 'dsl_track_mute', { trackId: synth, mute: true });
      await play(run.page);
      expect(Math.abs((await heard(run.page)).level - plain), 'the take alone, as loud as what was played').toBeLessThan(2);
    } finally {
      await run.app.close().catch(() => undefined);
    }
  });

  test('while it exports: no file that looks finished and is not, and the next export is whole', async ({ page, electronApp }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool'); // four seconds
    const { path } = await project(page) as unknown as { path: string };
    const folder = info.outputPath('songs');
    mkdirSync(folder);
    const run = new Running(electronApp, page);
    const secondsOf = (file: string) => { const { left, rate } = readWav(file); return left.length / rate; };
    const wavs = () => readdirSync(folder, { recursive: true }).map(String).filter(name => name.endsWith('.wav'));
    try {
      for (let round = 0; round < ROUNDS; round++) {
        await allow(run.app);
        await run.endDuring(moment(round), async () => { await tool(run.page, 'arrangement_export', { outputs: ['mix', 'stems'], path: folder, name: `Cut ${round}`, tail: '0' }); await new Promise(resolve => setTimeout(resolve, 2000)); });
        const left = readdirSync(folder, { recursive: true }).map(String);
        console.log('MEASURED', JSON.stringify({ round, wait: moment(round), left }));
        for (const name of wavs()) expect(secondsOf(`${folder}/${name}`), `${name} is whole`).toBeCloseTo(4, 1);
        await run.open(path, song.scenes.A!);
      }
      await allow(run.app);
      const { jobId } = await tool(run.page, 'arrangement_export', { outputs: ['mix'], path: folder, name: 'Next', tail: '0' });
      await expect.poll(async () => { const job = await tool(run.page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
      const next = wavs().find(name => name.includes('Next'));
      expect(next && existsSync(`${folder}/${next}`) && secondsOf(`${folder}/${next}`)).toBeCloseTo(4, 1);
    } finally {
      await run.app.close().catch(() => undefined);
    }
  });
});
