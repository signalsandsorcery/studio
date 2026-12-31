import { mkdirSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { enginePid } from './engine-call';
import { isolated } from './isolated-profile';
import { end } from './this-computer';
import { allow, compose, heard, master, panel, play, readWav, reopen, settled, tone, tool, type Studio } from './tones';

/** Every kind of track that plays a file: heard, in the exported file, and still there with a new engine and a reopened project. */

const RECORDER = '@signalsandsorcery/recorder', LOOPS = '@signalsandsorcery/loops', STEMS = '@signalsandsorcery/stems', SYNTH = '@signalsandsorcery/synth-generator';
const RATE = 48_000, AMPLITUDE = 0.05;
/** The pitch of each one tells them apart. */
const HERTZ = { audio: 480, loop: 720, stem: 1080, frozen: 300, sample: 1620 } as const;
type Kind = keyof typeof HERTZ;
const KINDS = Object.keys(HERTZ) as Kind[];
const OWNER: Record<Kind, string> = { audio: RECORDER, loop: LOOPS, stem: STEMS, frozen: SYNTH, sample: LOOPS };
type Api = Studio & { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> } } };

/** The master's loudest reading in a second and a half: a beat's bursts, not its rests. */
const loudest = async (page: Page): Promise<number> => {
  let most = -120;
  for (const until = Date.now() + 1500; Date.now() < until; await page.waitForTimeout(15)) most = Math.max(most, await master(page));
  return most;
};

/** How loud this pitch is in the file, in dB of its peak, over four seconds in its last scene (a new project's blank scene comes first). */
function toneIn({ left }: { left: Float64Array }, hertz: number): number {
  const count = 4 * RATE, from = left.length - 7 * RATE;
  let re = 0, im = 0;
  for (let n = 0; n < count; n++) {
    const angle = (2 * Math.PI * hertz * n) / RATE;
    re += left[from + n]! * Math.cos(angle);
    im += left[from + n]! * Math.sin(angle);
  }
  return Math.max(-120, 20 * Math.log10((2 * Math.hypot(re, im)) / count));
}

test.describe('Tracks that play a file, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('each is heard and exported, and sounds the same after the engine ended and after the project is reopened', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => info.outputPath(name), []);
    for (const id of [RECORDER, LOOPS, STEMS]) {
      expect((await page.evaluate(plugin => (window as unknown as Api).electronAPI.pluginManager.setEnabled(plugin, true), id)).success).toBe(true);
    }
    const ids = {} as Record<Kind, string>;
    for (const kind of ['audio', 'loop', 'stem'] as const) {
      const file = info.outputPath(`${kind}.wav`);
      writeFileSync(file, tone(HERTZ[kind], AMPLITUDE));
      ids[kind] = (await panel(page, OWNER[kind], sceneId, 'createTrack', { name: kind }) as { id: string }).id;
      await panel(page, OWNER[kind], sceneId, 'writeAudioClip', ids[kind], file);
    }
    const zone = info.outputPath('frozen.wav');
    writeFileSync(zone, tone(HERTZ.frozen, AMPLITUDE));
    ids.frozen = (await panel(page, SYNTH, sceneId, 'createTrack', { name: 'frozen', role: 'pads' }) as { id: string }).id;
    await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', ids.frozen, { name: 'frozen', zones: [{ samplePath: zone, rootKey: 60, minKey: 0, maxKey: 127 }] });
    await panel(page, SYNTH, sceneId, 'writeMidiClip', ids.frozen, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 127 }] });
    expect(await settled(page, 'track_freeze', { track: ids.frozen })).toMatchObject({ frozen: true });

    // A sample is found by its tempo, so this one has a beat: a burst each half second.
    const folder = info.outputPath('samples');
    mkdirSync(folder);
    const beat = tone(HERTZ.sample, 0.4, 8);
    for (let n = 0; n < 8 * RATE; n++) if (n % (RATE / 2) > RATE / 10) beat.writeInt16LE(0, 44 + n * 2);
    writeFileSync(`${folder}/beat.wav`, beat);
    const imported = JSON.stringify(await settled(page, 'import_samples_by_criteria', { rootPath: folder, bpm: 120 }));
    const [sampleId] = imported.match(/core-sample:[0-9a-f]{64}/) ?? [];
    expect(sampleId, imported.slice(0, 400)).toBeDefined();
    ids.sample = String((await tool(page, 'add_sample_track', { sampleId })).trackId);

    /** What the master output gives with each track alone: a track's own meter says nothing while a tone is steady. */
    const listen = async () => {
      await play(page);
      const level = {} as Record<Kind, number>;
      for (const kind of KINDS) {
        await panel(page, OWNER[kind], sceneId, 'setTrackSolo', ids[kind], true);
        const { level: steady } = await heard(page, 0.6);
        level[kind] = Math.round(10 * (kind === 'sample' ? await loudest(page) : steady)) / 10;
        await panel(page, OWNER[kind], sceneId, 'setTrackSolo', ids[kind], false);
      }
      return level;
    };
    const stop = () => tool(page, 'dsl_stop', { nonce: Math.random() });
    let takes = 0;
    const exported = async () => {
      const out = info.outputPath(`out${takes++}`);
      mkdirSync(out);
      const { jobId } = await tool(page, 'arrangement_export', { outputs: ['mix'], path: out, name: 'song', tail: '0' });
      let job: { status?: string; error?: string; result?: { changes?: { files?: { kind: string; path: string }[] } } } = {};
      await expect.poll(async () => { job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
      const wav = readWav(job.result!.changes!.files!.find(one => one.kind === 'mix')!.path);
      return Object.fromEntries(KINDS.map(kind => [kind, Math.round(10 * toneIn(wav, HERTZ[kind])) / 10])) as Record<Kind, number>;
    };

    const before = await listen();
    await stop();
    const pid = enginePid();
    end(pid); // this profile's own engine
    await expect.poll(() => { const now = enginePid(); return now > 1 && now !== pid; }, { timeout: 30_000, intervals: [50] }).toBe(true);
    await expect(page.getByText('Press Play to continue.').first()).toBeVisible({ timeout: 30_000 });
    const restarted = await listen();
    await stop();
    await reopen(page, sceneId);
    const reopened = await listen();
    await stop();
    await tool(page, 'arrangement_start', {});
    const file = await exported();
    console.log('MEASURED', JSON.stringify({ before, restarted, reopened, file }));

    for (const kind of KINDS) {
      expect(before[kind], `${kind} is heard`).toBeGreaterThan(-40);
      for (const [when, after] of Object.entries({ restarted, reopened })) {
        expect(Math.abs(after[kind]! - before[kind]), `${kind}, ${when}: ${after[kind]} dB, before ${before[kind]}`).toBeLessThan(1);
      }
      expect(file[kind], `${kind} is in the exported song`).toBeGreaterThan(-40);
    }
  });
});
