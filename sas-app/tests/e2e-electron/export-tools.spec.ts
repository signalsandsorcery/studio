import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project, SYNTH } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { enginePid } from './engine-call';
import { isolated } from './isolated-profile';
import { allow, compose, panel, PARTS, pitchOf, readWav, tool, type Studio } from './tones';

/** What a musician takes out of Studio on Desktop: the song, one track and the notes of a scene, read back from the files. */

type Job = { status: string; error?: string; result?: { success?: boolean; changes?: Record<string, unknown> } };
async function finished(page: Page, jobId: unknown): Promise<Job> {
  let job: Job = { status: 'running' };
  await expect.poll(async () => {
    job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }) as unknown as Job;
    return job.status;
  }, { timeout: 60_000, message: 'the job ends' }).not.toMatch(/running|pending|queued/);
  return job;
}
/** The loudest sample between two moments, in dB. */
const peak = ({ rate, left }: { rate: number; left: Float64Array }, from: number, to: number): number =>
  20 * Math.log10(Math.max(1e-6, left.subarray(Math.round(from * rate), Math.round(to * rate)).reduce((most, v) => Math.max(most, Math.abs(v)), 0)));

/** The notes of a MIDI file: pitch, and start in quarter notes. */
function notesOf(b: Buffer): { pitch: number; at: number }[] {
  const division = b.readUInt16BE(12);
  const notes: { pitch: number; at: number }[] = [];
  for (let chunk = 8 + b.readUInt32BE(4); chunk + 8 <= b.length; chunk += 8 + b.readUInt32BE(chunk + 4)) {
    if (b.toString('latin1', chunk, chunk + 4) !== 'MTrk') continue;
    const end = chunk + 8 + b.readUInt32BE(chunk + 4);
    let i = chunk + 8, tick = 0, status = 0;
    const length = () => { let value = 0, byte; do { byte = b[i++]!; value = value * 128 + (byte & 127); } while (byte & 128); return value; };
    while (i < end) {
      tick += length();
      if (b[i]! & 128) status = b[i++]!;
      if (status === 0xff || status === 0xf0 || status === 0xf7) {
        if (status === 0xff) i++;
        const size = length(); // it moves `i` itself
        i += size;
        continue;
      }
      const kind = status >> 4;
      const [first, second] = [b[i++]!, kind === 0xc || kind === 0xd ? 0 : b[i++]!];
      if (kind === 9 && second > 0) notes.push({ pitch: first, at: tick / division });
    }
  }
  return notes;
}

test.describe('Exports in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(175_000);

  test('the whole song is in the exported mix, scene after scene, and an export that is cancelled leaves no song behind', async ({ page, electronApp }, info) => {
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool'); // two scenes of two seconds; B is 6 dB softer
    await allow(electronApp);
    const folder = info.outputPath('songs');
    const whole = await finished(page, (await tool(page, 'arrangement_export', { outputs: ['mix'], path: folder, name: 'Whole', tail: '0' })).jobId);
    expect(whole.error ?? whole.status).toBe('completed');
    const mix = (whole.result!.changes!.files as { kind: string; path: string }[]).find(({ kind }) => kind === 'mix')!.path;
    const song = readWav(mix);
    expect(song.left.length / song.rate, 'four seconds').toBeCloseTo(4, 1);
    // The notes are half a beat long: an eighth of a second of sound, then as much without.
    const first = peak(song, 0.02, 0.1), second = peak(song, 2.02, 2.1);
    expect(first, 'the first scene is in it').toBeGreaterThan(-40);
    expect(first - second, 'then the softer one').toBeCloseTo(6, 0);
    expect(peak(song, 3.77, 3.85), 'to its last note').toBeCloseTo(second, 0);

    const before = readdirSync(folder);
    const { jobId } = await tool(page, 'arrangement_export', { outputs: ['mix', 'master', 'stems', 'stempack'], path: folder, name: 'Stopped' });
    await tool(page, 'arrangement_export_cancel', { jobId });
    const stopped = await finished(page, jobId);
    expect(stopped.status).not.toBe('completed');
    expect(readdirSync(folder), 'nothing new in the folder').toEqual(before);
    // The app is free for the next one.
    const next = await finished(page, (await tool(page, 'arrangement_export', { outputs: ['mix'], path: folder, name: 'Next', tail: '0' })).jobId);
    expect(next.error ?? next.status).toBe('completed');
  });

  test('the page says that the song is exported, how loud it is and where, also when another scene was opened meanwhile', async ({ page, electronApp }, info) => {
    const { scenes } = await arrangeSong(page, name => info.outputPath(name));
    await electronApp.evaluate(({ shell }) => { // Finder stays closed; the path that it would show is kept
      shell.openPath = async (path: string) => { (globalThis as unknown as { shown: string }).shown = path; return ''; };
    });
    await page.getByTestId('arrangement-export').click();
    // Nothing is chosen in the dialog: it exports as it is offered to a musician.
    await expect(page.getByTestId('export-destination')).toHaveValue(/Signals/);
    const folder = await page.getByTestId('export-destination').inputValue();
    expect(folder, 'inside this disposable profile').toContain((await electronApp.evaluate(() => process.env.HOME!)).replace(/^\/private/, ''));
    process.kill(enginePid(), 'SIGSTOP'); // the export is still running when the scene is opened
    try {
      await page.getByTestId('export-start').click();
      await expect(page.getByTestId('export-running')).toBeVisible();
      const opened = tool(page, 'scene_activate', { sceneId: scenes.A });
      await page.waitForTimeout(500);
      await expect(page.getByTestId('export-running')).toBeVisible();
      process.kill(enginePid(), 'SIGCONT');
      await opened;
    } finally { process.kill(enginePid(), 'SIGCONT'); }
    await expect.poll(async () => (await project(page)).active_scene_id).toBe(scenes.A);
    await expect(page.getByTestId('export-done')).toContainText('Exported 2 files', { timeout: 60_000 });
    const loudness = await page.getByTestId('export-report-lufsI').locator('td').allTextContents();
    console.log('MEASURED', JSON.stringify(loudness), await page.getByTestId('export-report-gr').textContent());
    expect(Math.abs(parseFloat(loudness[2]!.replace('−', '-')) + 14), 'the master is as loud as was asked').toBeLessThan(1);
    await expect(page.getByTestId('export-report-gr')).toContainText(/[0-9.]+ dB \/ .*[0-9.]+ dB/);
    await page.getByTestId('export-reveal').click();
    const shown = () => electronApp.evaluate(() => (globalThis as unknown as { shown?: string }).shown ?? '');
    await expect.poll(shown).toContain(folder);
    const files = readdirSync(await shown()).filter(name => name.endsWith('.wav'));
    expect(files, 'both files are where it points').toHaveLength(2);
    const master = readWav(join(await shown(), files.find(name => name.includes('Master'))!));
    expect(peak(master, 0.02, 0.1), 'and the master is heard').toBeGreaterThan(-40);
  });

  test('an export that ends because another song was opened says so on the page', async ({ page }, info) => {
    await arrangeSong(page, name => info.outputPath(name));
    const folder = info.outputPath('songs');
    mkdirSync(folder, { recursive: true });
    await page.getByTestId('arrangement-export').click();
    await page.getByTestId('export-destination').fill(folder);
    process.kill(enginePid(), 'SIGSTOP');
    let opened;
    try {
      await page.getByTestId('export-start').click();
      await expect(page.getByTestId('export-running')).toBeVisible();
      opened = page.evaluate(() => (window as unknown as { electronAPI: { binding: { newProject(): Promise<{ success: boolean }> } } }).electronAPI.binding.newProject());
      await page.waitForTimeout(500);
    } finally { process.kill(enginePid(), 'SIGCONT'); }
    expect((await opened).success).toBe(true);
    const failed = page.getByTestId('export-failed');
    await expect(failed).toBeVisible({ timeout: 20_000 });
    await expect(failed).toContainText('ended because another project was opened. Open it again to export it.');
    expect(readdirSync(folder), 'and no half song is left').toEqual([]);
    await failed.getByRole('button', { name: 'Back' }).click();
    await expect(page.getByTestId('arrangement-export-overlay'), 'nothing of the old song is offered in the new one').toHaveCount(0);
  });

  test('one track alone, and the notes of a scene, are in the files that the tools write', async ({ page, electronApp }, info) => {
    const { sceneId, ids: [id] } = await compose(page, name => info.outputPath(name), PARTS);
    await allow(electronApp);
    const alone = info.outputPath('alone.wav');
    const job = await finished(page, (await tool(page, 'export_track_audio', { track: 'synth', output: alone })).jobId);
    expect(job.error ?? job.status).toBe('completed');
    expect(pitchOf(alone), 'the synth and not the bass').toBe(480);
    const heard = readWav(alone);
    expect(heard.left.length / heard.rate, 'four bars at 120').toBeCloseTo(8, 0);
    expect(peak(heard, 7, 7.9), 'to the end').toBeGreaterThan(-40);

    const part = [{ pitch: 60, startBeat: 0, durationBeats: 1 }, { pitch: 67, startBeat: 0, durationBeats: 1 }, { pitch: 64, startBeat: 1.5, durationBeats: 0.5 }, { pitch: 67, startBeat: 15, durationBeats: 1 }];
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id!, { notes: part.map(note => ({ ...note, velocity: 100 })) });
    const zip = info.outputPath('notes.zip');
    expect((await tool(page, 'export_midi_bundle', { output: zip })).trackCount).toBe(2);
    const files = execFileSync('/usr/bin/unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n');
    const synth = files.find(name => /synth/i.test(name) && name.endsWith('.mid'))!;
    execFileSync('/usr/bin/unzip', ['-q', zip, '-d', info.outputPath('notes')]);
    expect(notesOf(readFileSync(info.outputPath('notes', synth)))).toEqual(part.map(({ pitch, startBeat }) => ({ pitch, at: startBeat })));

    // A file that is there is kept, unless the tool is told to replace it.
    const again = await page.evaluate(output => (window as unknown as Studio).electronAPI.tools.execute('export_midi_bundle', { output }), zip);
    expect(again.result?.success ?? false).toBe(false);
    expect(existsSync(zip)).toBe(true);
  });
});
