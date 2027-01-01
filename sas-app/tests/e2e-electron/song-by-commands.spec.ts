import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron, type TestInfo } from '@playwright/test';
import { resetDisposableDir } from './fixtures/disposable-dir';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, readWav, tone } from './tones';

/**
 * A whole song made with the `sas` command that Studio installs, and nothing else: no press in the window, whose page is
 * taken away, and no model. The files that come out are the judge.
 */

const BARS = 2;
const BAR = 48_000 * 2; // frames at 120 BPM
const SAS = resolve(__dirname, '../../dist/cli/sas.js');
type Answer = Record<string, unknown>;

/** Runs `sas` as a shell would and reads what it prints. */
const run = (args: string[]): Promise<{ code: number; out: string; err: string }> => new Promise((done) => {
  execFile(process.execPath, [SAS, ...args], { env: { ...process.env, SAS_API_URL: `http://127.0.0.1:${process.env.SAS_API_PORT}` }, timeout: 90_000, maxBuffer: 1 << 26 },
    (error, out, err) => done({ code: error ? Number(error.code ?? 1) : 0, out, err }));
});
async function sas(...args: string[]): Promise<Answer> {
  const { code, out, err } = await run(args);
  expect(code, `sas ${args.join(' ')}\n${out}\n${err}`).toBe(0);
  expect(err, `sas ${args.join(' ')}`).toBe('');
  return ((JSON.parse(out) as { changes?: Answer }).changes ?? {});
}
/** The same for a command that goes on in the background: its result. */
async function finished(...args: string[]): Promise<Answer> {
  const { jobId } = await sas(...args);
  const { code, out, err } = await run(['jobs', 'wait', String(jobId), '--timeout', '80000']);
  const job = JSON.parse(out || '{}') as { status?: string; error?: string; result?: { changes?: Answer } };
  expect([code, job.status], `sas ${args.join(' ')}: ${job.error ?? err}`).toEqual([0, 'completed']);
  return job.result?.changes ?? {};
}

/** A process and all it started: the engine, its plugin host and the app's helpers. Windows has no such list here: the app alone. */
async function family(pid: number): Promise<number[]> {
  if (process.platform === 'win32') return [pid];
  const children = await new Promise<number[]>((done) => execFile('pgrep', ['-P', String(pid)], (_error, out) => done(out.split('\n').filter(Boolean).map(Number))));
  return [pid, ...(await Promise.all(children.map(family))).flat()];
}
const lives = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** How much of one tone a stretch holds: its amplitude. */
function amount(sound: Float64Array, hertz: number, from: number, to: number): number {
  let sin = 0, cos = 0;
  for (let i = from; i < to; i++) { const w = 2 * Math.PI * hertz * i / 48_000; sin += sound[i]! * Math.sin(w); cos += sound[i]! * Math.cos(w); }
  return 2 * Math.hypot(sin, cos) / (to - from);
}

const file = (info: TestInfo, name: string, sound: Buffer): string => { const path = info.outputPath(name); writeFileSync(path, sound); return path; };
const sections = async (): Promise<string[]> => ((await sas('run', 'arrangement_get')).instances as { sceneId: string }[]).map(({ sceneId }) => sceneId);

/** Three scenes with their tracks, a crossfade and the arrangement. The scenes a new project came with are deleted, or stay last. */
async function makeSong(info: TestInfo, deleteBlank: boolean): Promise<{ path: string; order: string[]; blank: string[] }> {
  await finished('project', 'create', '--name', 'By commands');
  const { path } = await sas('run', 'project_get_status') as { path: string };
  const blank = (await sas('run', 'scene_get_all')).scenes as { id?: string; sceneId?: string }[];
  const scene = async (name: string): Promise<string> => {
    const { sceneId } = await sas('run', 'scene_create', '-p', `name=${name}`);
    await sas('run', 'scene_activate', '-p', `sceneId=${sceneId}`);
    await sas('run', 'set_musical_context', '-p', 'bpm=120', '-p', 'key=C major', '-p', 'chords=C - F', '-p', 'genre=house');
    await sas('scene_set_bars', '--scene-id', String(sceneId), '--bar-length', String(BARS));
    return String(sceneId);
  };
  const loop = async (name: string, hertz: number): Promise<void> => {
    const { samples } = await sas('sample', 'import', '--paths', file(info, `${name} loop 120bpm.wav`, tone(hertz, 0.2, 4))) as { samples: { id: string }[] };
    await sas('add_sample_track', '--sample-id', samples[0]!.id);
  };

  // Night: a synth with a sound of its own, its notes written and then changed, its panel's level chopped; and a loop.
  const night = await scene('Night');
  const { trackId: pad } = await sas('run', 'panel_create_track', '-p', 'panel=synths', '-p', 'name=Night pad', '-p', 'loadSynth=false');
  await sas('dsl_set_instrument_sampler', '--track', String(pad), '--name', 'Night tone', '--zones', JSON.stringify([{ samplePath: file(info, 'Night.wav', tone(480, 0.2)), rootKey: 60, minKey: 0, maxKey: 127 }]));
  const note = (pitch: number): string => JSON.stringify([{ pitch, startBeat: 0, durationBeats: BARS * 4, velocity: 100 }]);
  await sas('midi_write_notes', '--track', 'Night pad', '--notes', note(60));
  await sas('run', 'midi_write_notes', '-p', 'track=Night pad', '-p', `notes=${note(72)}`);
  await sas('bus', 'motion', '--panel', 'synths', '--preset', 'gate-1/8', '--amount', '1');
  await loop('Night', 600);
  const day = await scene('Day');
  await loop('Day', 1320);
  const beat = await scene('Beat');
  await sas('run', 'panel_create_track', '-p', 'panel=drums', '-p', 'name=Kick', '-p', 'role=kicks');
  await sas('run', 'dsl_set_drum_kit', '-p', 'track=Kick', '-p', `sample=${file(info, 'knock.wav', tone(240, 0.4, 0.2))}`);
  await sas('midi_write_notes', '--track', 'Kick', '--notes', JSON.stringify([0, 2, 4, 6].map((startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.5, velocity: 127 }))));

  if (deleteBlank) for (const one of blank) await sas('run', 'scene_delete', '-p', `sceneId=${one.sceneId ?? one.id}`);

  const bridge = String((await sas('scene', 'create-transition', '--from-scene', 'Night', '--to-scene', 'Day', '--bar-length', String(BARS))).sceneId);
  await finished('run', 'transition_add_crossfade', '-p', 'originTrack=Night loop', '-p', 'targetTrack=Day loop', '-p', `transitionScene=${bridge}`);

  await sas('run', 'arrangement_start');
  const order = [night, bridge, day, beat];
  for (const [to, one] of order.entries()) {
    const at = (await sections()).indexOf(one);
    if (at !== to) await sas('run', 'arrangement_move_instance', '-p', `index=${at}`, '-p', `toIndex=${to}`);
  }
  expect((await sections()).slice(0, deleteBlank ? undefined : order.length)).toEqual(order);
  return { path, order, blank: blank.map((one) => String(one.sceneId ?? one.id)) };
}

/** The arrangement as a WAV file. */
async function mix(folder: string, name: string): Promise<Float64Array> {
  const { files } = await finished('arrangement', 'export', '--outputs', '["mix"]', '--path', folder, '--name', name, '--tail', '0') as { files: { kind: string; path: string }[] };
  return readWav(files.find(({ kind }) => kind === 'mix')!.path).left;
}

/** Hears in the finished song what the commands asked for. */
function judge(first: Float64Array): void {
  expect(first.length).toBe(4 * BARS * BAR);
  const eighth = BAR / 8;
  const parts = (hertz: number, scenesIn: number): number[] => Array.from({ length: BARS * 8 }, (_, i) => amount(first, hertz, scenesIn * BARS * BAR + i * eighth + 1200, scenesIn * BARS * BAR + (i + 1) * eighth - 1200));
  const most = (part: number[]): number => Math.max(...part), least = (part: number[]): number => Math.min(...part);
  expect(most(parts(960, 0)), 'the pad at its new pitch').toBeGreaterThan(0.03);
  expect(most(parts(480, 0)), 'and no more at the old one').toBeLessThan(0.005);
  const sixteenths = Array.from({ length: 16 }, (_, i) => amount(first, 960, i * eighth / 2 + 600, (i + 1) * eighth / 2 - 600));
  expect(Math.max(...sixteenths) / Math.max(1e-6, Math.min(...sixteenths)), 'chopped by its panel').toBeGreaterThan(4);
  expect(least(parts(600, 0)), 'the loop of Night').toBeGreaterThan(0.05);
  const out = parts(600, 1), into = parts(1320, 1);
  expect(out[0]! / out.at(-1)!, 'Night leaves').toBeGreaterThan(4);
  expect(into.at(-1)! / into[0]!, 'Day comes').toBeGreaterThan(4);
  expect(least(parts(1320, 2)), 'Day').toBeGreaterThan(0.05);
  expect(most(parts(600, 2))).toBeLessThan(0.005);
  expect(parts(240, 3).map((v) => v > 0.02), 'the knock on every second beat').toEqual(Array.from({ length: BARS * 8 }, (_, i) => i % 4 === 0));
}

test.describe('A song made with the sas command alone, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(175_000);
  test('scenes, tracks, sounds, a panel effect, a drum kit, notes, a crossfade, the arrangement, the files; closed and opened again', async ({ page, electronApp }, info) => {
    await allow(electronApp); // what can't be taken back asks its user first; that answer has no command
    await expect.poll(async () => (await run(['health'])).code, { timeout: 30_000 }).toBe(0);
    await page.goto('about:blank');
    const folder = info.outputPath('files');
    mkdirSync(folder);

    const { path, order } = await makeSong(info, true);
    expect(Object.keys(await sas('measure', '--render', 'false')), 'a command of one word').not.toEqual([]);

    const first = await mix(folder, 'First');
    judge(first);

    // The song for the player: whole, as long as the mix, its scenes in their order, each with sound.
    const { sasplay } = await finished('arrangement', 'export', '--outputs', '["sasplay"]', '--path', folder, '--name', 'Played', '--tail', '0') as { sasplay: { path: string; scenes: number; frames: number } };
    const played = readSong(readFileSync(sasplay.path));
    expect(spoiled(played)).toEqual([]);
    const { scenes, arrangement } = played.manifest.song;
    expect([sasplay.scenes, sasplay.frames]).toEqual([4, first.length]);
    expect(arrangement.map(({ scene }) => scenes[scene]!.displayName).filter((_, i) => i !== 1)).toEqual(['Night', 'Day', 'Beat']);
    for (const [i, hertz, not] of [[0, 600, 1320], [1, 600, 240], [2, 1320, 600], [3, 240, 1320]] as const) {
      const bytes = played.files.get(played.manifest.assets[scenes[arrangement[i]!.scene]!.asset]!.path)!;
      const sound = Float64Array.from(await page.evaluate(async (packed) => [...(await new OfflineAudioContext(1, 1, 48_000)
        .decodeAudioData(await (await fetch(`data:;base64,${packed}`)).arrayBuffer())).getChannelData(0)], bytes.toString('base64')));
      expect(amount(sound, hertz, 1200, 6000), `section ${i + 1} is heard`).toBeGreaterThan(0.03);
      expect(amount(sound, not, 1200, 6000), `section ${i + 1} holds nothing of another`).toBeLessThan(0.005);
    }

    // And as stems for other programs: one lossless file for each part that sounds, which together are the mix.
    const { stempack } = await finished('arrangement', 'export', '--outputs', '["stempack"]', '--path', folder, '--name', 'Parts', '--tail', '0') as { stempack: { folder: string; frames: number; nullTest: { pass: boolean }; stems: { file: string }[] } };
    expect([stempack.frames, stempack.nullTest.pass]).toEqual([first.length, true]);
    expect(stempack.stems.length).toBeGreaterThan(2);
    for (const { file: stem } of stempack.stems) expect(readFileSync(join(stempack.folder, stem)).subarray(0, 4).toString()).toBe('fLaC');

    const copy = join(folder, 'Copy.sasproject');
    await sas('project_export', '--output-path', copy);
    await sas('project', 'save');
    for (const [name, from] of [['Again', path], ['From the copy', copy]] as const) {
      await sas('project', 'close');
      await sas('run', 'project_open', '-p', `path=${from}`);
      expect(await sections(), name).toEqual(order);
      const again = await mix(folder, name);
      expect(again.length).toBe(first.length);
      expect(again.reduce((worst, v, i) => Math.max(worst, Math.abs(v - first[i]!)), 0), `${name}: the same song`).toBeLessThan(1e-4);
    }
    expect(existsSync(copy) && statSync(copy).isDirectory()).toBe(true);
    expect(page.url(), 'no step brought the page back').toBe('about:blank');
  });

  // eslint-disable-next-line no-empty-pattern -- Playwright wants the braces
  test('Studio started and quit by command, without a window: the same song; what needs an approval is refused at once', async ({}, info) => {
    const data = process.env.LAB_DATA_DIR!;
    await resetDisposableDir(data);
    const own = { ELECTRON_USER_DATA_PATH: data, NODE_ENV: 'production', ELECTRON_DISABLE_SINGLE_INSTANCE: 'true' };
    Object.assign(process.env, own); // `sas start` hands its own environment on
    // eslint-disable-next-line @typescript-eslint/no-var-requires -- outside Electron the module is the path of the program
    const started = JSON.parse((await run(['start', '--no-window', '--app', String(require('electron'))])).out || '{}') as { started?: boolean; window?: boolean; pid?: number };
    expect(started).toMatchObject({ started: true, window: false });
    let song: { path: string; order: string[]; blank: string[] };
    try {
      const kind = (): Promise<string> => new Promise((done) => execFile('lsappinfo', ['info', '-only', 'ApplicationType', String(started.pid)], (_error, out) => done(out)));
      if (process.platform === 'darwin') expect(await kind(), 'not in the Dock').toContain('UIElement');
      song = await makeSong(info, false);
      for (const words of [['run', 'scene_delete', '-p', `sceneId=${song.order[0]}`], ['arrangement', 'export', '--outputs', '["mix"]', '--path', info.outputPath('refused')], ['shell_exec', '--command', 'true']]) {
        const begun = Date.now();
        const { code, out } = await run(words);
        expect([code, /no one could be asked/.test(out), Date.now() - begun < 5000], `${words.join(' ')}\n${out}`).toEqual([1, true, true]);
      }
      expect(await sections(), 'nothing was deleted').toEqual(expect.arrayContaining(song.order));
      if (process.platform === 'darwin') expect(await kind(), 'and never came into it').toContain('UIElement');
      const all = await family(started.pid!);
      if (process.platform !== 'win32') expect(all.length, 'the app, its helpers and the engine').toBeGreaterThan(2);
      expect(await run(['quit'])).toMatchObject({ code: 0 });
      expect(lives(started.pid!), 'its process is gone').toBe(false);
      await expect.poll(() => all.filter(lives), { message: 'and nothing that it started is left', timeout: 5_000 }).toEqual([]);
    } finally {
      try { process.kill(started.pid!); } catch { /* gone, as it should be */ }
    }
    // Heard in Studio with its window, where the export can be allowed.
    const app = await _electron.launch({ args: [resolve(__dirname, '../../dist/main/index.js')], env: { ...process.env, ...own } as Record<string, string> });
    try {
      await app.firstWindow();
      await allow(app);
      await expect.poll(async () => (await run(['health'])).code, { timeout: 30_000 }).toBe(0);
      await sas('run', 'project_open', '-p', `path=${song.path}`);
      for (const one of song.blank) await sas('run', 'arrangement_delete_instance', '-p', `index=${(await sections()).indexOf(one)}`);
      expect(await sections()).toEqual(song.order);
      judge(await mix(info.outputPath('files'), 'Made without a window'));
    } finally { await app.close(); }
  });
});
