import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { MAC } from './this-computer';
import { allow, readWav, type Studio } from './tones';

/** An export that cannot be finished says why in plain words, and leaves no half file under the name it was given. */

type Answer = { result?: { success?: boolean; error?: string; message?: string; changes?: Record<string, unknown> } };
type End = { status: string; error: string };
let nonce = 0;
const call = (page: Page, method: string, params: object): Promise<Answer> => page.evaluate(
  ([name, args]) => (window as unknown as Studio).electronAPI.tools.execute(name as string, args as Record<string, unknown>),
  [method, { ...params, nonce: `failure ${++nonce}` }] as const) as Promise<Answer>;

/** How a started export ended; one refused at once has no job. */
async function ended(page: Page, started: Answer): Promise<End> {
  const jobId = started.result?.changes?.jobId;
  if (!jobId) return { status: 'refused', error: `${started.result?.message ?? ''} ${started.result?.error ?? ''}` };
  let end: End = { status: 'running', error: '' };
  await expect.poll(async () => {
    const { changes } = (await call(page, 'wait_for_job', { jobId, timeoutSeconds: 5 })).result ?? {};
    end = { status: String(changes?.status), error: String(changes?.error ?? '') };
    return end.status;
  }, { timeout: 30_000, message: 'the export ends' }).not.toMatch(/running|pending|queued/);
  return end;
}
/** Every file below a folder. macOS keeps notes of its own on a volume. */
const files = (dir: string): string[] => existsSync(dir)
  ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && !entry.parentPath.includes('.fseventsd')).map(entry => entry.name).sort()
  : [];
/** Takes a folder away. Windows keeps one while a file in it is open; the caller tries again. */
const take = (dir: string): void => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* it is in use */ } };
/** No code, path or system word that a musician cannot use. */
const PLAIN = /^(?!.*(ENOENT|ENOSPC|EACCES|mkdtemp|REPLY_SHAPE|receipt|\d{6,} bytes))/s;

test.describe('Exports that cannot be finished, in a disposable desktop profile', () => {
  test.skip(!isolated || process.platform === 'linux', 'Dedicated isolated native runner on macOS or Windows required');
  test.setTimeout(120_000);

  test('a taken name, a full disk, a folder that goes away and a cancel leave no half file', async ({ page, electronApp }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await allow(electronApp);
    const folder = (name: string): string => { const dir = info.outputPath(name); mkdirSync(dir); return dir; };
    const single: [string, (dir: string) => object][] = [
      ['export_audio', dir => ({ sceneName: 'A', output: join(dir, 'x.wav') })],
      ['export_track_audio', dir => ({ track: song.tracks.B, output: join(dir, 'x.wav') })],
    ];
    const arranged = (dir: string) => ({ outputs: ['mix', 'stems'], path: dir, name: 'x', tail: '0' });

    // A disk of one megabyte, made for this test, with room for less than one of the files.
    if (MAC) { // Windows makes a small disk only for an administrator
    const disk = folder('disk'), image = info.outputPath('small');
    execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-size', '1m', '-fs', 'HFS+', '-volname', 'Small', image]);
    execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-mountpoint', disk, `${image}.dmg`]);
    try {
      writeFileSync(join(disk, 'other'), Buffer.alloc(500_000));
      writeFileSync(join(disk, 'x.wav'), 'earlier');
      for (const [tool, params] of [...single, ['arrangement_export', arranged] as const]) {
        const end = await ended(page, await call(page, tool, { ...params(disk), ...(tool === 'arrangement_export' ? {} : { overwrite: true }) }));
        expect(end, tool).toMatchObject({ status: 'failed', error: expect.stringMatching(/^Not enough free disk space to /) });
        expect(end.error, tool).toMatch(PLAIN);
        expect(files(disk), `${tool} leaves only what was there`).toEqual(['other', 'x.wav']);
        expect(readFileSync(join(disk, 'x.wav'), 'utf8'), `${tool} leaves the earlier file whole`).toBe('earlier');
      }
    } finally {
      execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', '-force', disk]);
    }
    }

    for (const [tool, params] of single) {
      const dir = folder(tool), file = join(dir, 'x.wav');
      writeFileSync(file, 'earlier');
      expect((await ended(page, await call(page, tool, params(dir)))).error, tool).toContain('already exists');
      expect(readFileSync(file, 'utf8')).toBe('earlier');
      expect((await ended(page, await call(page, tool, { ...params(dir), overwrite: true }))).status).toBe('completed');
      expect(readWav(file).left.length, 'the new one is whole').toBeGreaterThan(48_000);
      expect(files(dir)).toEqual(['x.wav']);

      // The folder goes while the export runs, and stays away. An export that was whole just before is tried again.
      let gone: End = { status: '', error: '' };
      for (let round = 0; round < 12 && gone.status !== 'failed'; round++) {
        const away = folder(`${tool} away ${round}`);
        const started = await call(page, tool, params(away)); // it has made sure of the folder and runs now
        const taking = setInterval(() => take(away), 1);
        take(away);
        gone = await ended(page, started).finally(() => clearInterval(taking));
      }
      expect(gone, tool).toMatchObject({ status: 'failed', error: expect.stringMatching(/^The folder for this file is not there any more/) });
    }

    /** Starts an export of the song and acts as soon as its own folder is there. */
    const during = async (name: string, act: (dir: string, jobId: unknown) => unknown): Promise<{ dir: string; end: End }> => {
      const dir = folder(name);
      const started = await call(page, 'arrangement_export', arranged(dir));
      await expect.poll(() => readdirSync(dir).length, { intervals: [2], timeout: 10_000 }).toBeGreaterThan(0);
      await act(dir, started.result?.changes?.jobId);
      return { dir, end: await ended(page, started) };
    };
    const lost = await during('song away', async dir => { await expect.poll(() => { take(dir); return existsSync(dir); }).toBe(false); });
    expect(lost.end).toMatchObject({ status: 'failed', error: expect.stringMatching(/^The folder for this export was taken away/) });
    expect(existsSync(lost.dir)).toBe(false);

    const stopped = await during('song stopped', (_dir, jobId) => call(page, 'arrangement_export_cancel', { jobId }));
    expect(stopped.end.status).not.toBe('completed');
    // Files that were finished before the cancel may stay; each of them is the whole song.
    for (const left of readdirSync(stopped.dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())) {
      const { left: samples, rate } = readWav(join(left.parentPath, left.name));
      expect(samples.length / rate, `${left.name} is whole`).toBeCloseTo(4, 1);
    }

    const next = await ended(page, await call(page, 'arrangement_export', arranged(folder('song next'))));
    expect(next, 'the app is free for the next one').toMatchObject({ status: 'completed' });
  });
});
