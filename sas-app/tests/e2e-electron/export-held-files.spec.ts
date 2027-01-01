import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { WINDOWS } from './this-computer';
import { allow, readWav, type Studio } from './tones';

/** Exports on Windows while another program has the file open: a player, a virus scanner, the search index. */

type Answer = { result?: { success?: boolean; error?: string; message?: string; changes?: Record<string, unknown> } };
type File = { kind: string; path: string };
type End = { status: string; error: string; files: File[] };
let nonce = 0;
const call = (page: Page, method: string, params: object): Promise<Answer> => page.evaluate(
  ([name, args]) => (window as unknown as Studio).electronAPI.tools.execute(name as string, args as Record<string, unknown>),
  [method, { ...params, nonce: `held ${++nonce}` }] as const) as Promise<Answer>;

async function ended(page: Page, started: Answer): Promise<End> {
  const jobId = started.result?.changes?.jobId;
  expect(jobId, JSON.stringify(started.result)).toBeTruthy();
  let end: End = { status: 'running', error: '', files: [] };
  await expect.poll(async () => {
    const { changes } = (await call(page, 'wait_for_job', { jobId, timeoutSeconds: 5 })).result ?? {};
    end = { status: String(changes?.status), error: String(changes?.error ?? ''), files: (changes?.result as { changes?: { files?: File[] } } | undefined)?.changes?.files ?? [] };
    return end.status;
  }, { timeout: 60_000, message: 'the export ends' }).not.toMatch(/running|pending|queued/);
  return end;
}

/** Another program. It says `ready`, and ends when `close` is called. What it prints comes back then. */
async function another(script: string, env: Record<string, string>): Promise<{ close(): Promise<string[]> }> {
  const program = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, ...env }, windowsHide: true });
  const said: string[] = [];
  let rest = '';
  program.stdout.on('data', (part: Buffer) => { const lines = (rest + String(part)).split(/\r?\n/); rest = lines.pop()!; said.push(...lines); });
  const gone = new Promise<void>((resolve) => { program.once('exit', () => resolve()); });
  await expect.poll(() => said[0], { timeout: 20_000, message: 'the other program runs' }).toBe('ready');
  return { close: async () => { program.stdin.end('\n'); await gone; return said.slice(1); } };
}
/** Has one file open as a player has it: others may read it, and not replace it. */
const player = (file: string): ReturnType<typeof another> => another(
  `$f = [IO.File]::Open($env:HELD, 'Open', 'Read', 'Read'); 'ready'; [void][Console]::In.ReadLine(); $f.Close()`, { HELD: file });
/** Opens every file that is new below a folder once, for a quarter of a second, as soon as it can, and prints its name. Ends when `stop` is there. */
const scanner = (folder: string, stop: string): ReturnType<typeof another> => another(
  `$seen = @{}; 'ready'
   while (-not [IO.File]::Exists($env:STOP)) { foreach ($p in [IO.Directory]::GetFiles($env:HELD, '*', 'AllDirectories')) { if (-not $seen[$p]) {
     try { $f = [IO.File]::Open($p, 'Open', 'Read', 'ReadWrite') } catch { continue }
     $seen[$p] = 1; Start-Sleep -Milliseconds 250; $f.Close(); [IO.Path]::GetFileName($p) } } Start-Sleep -Milliseconds 2 }`,
  { HELD: folder, STOP: stop });

test.describe('Exports of files that another program has open, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.skip(!WINDOWS, 'Only Windows refuses to replace a file that is open');
  test.setTimeout(170_000);

  test('a file held for a moment is waited for; one that stays open is named and left whole; a scanner spoils no song, mix or stem', async ({ page, electronApp }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await allow(electronApp);
    const folder = (name: string): string => { const dir = info.outputPath(name); mkdirSync(dir); return dir; };
    const all = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort();

    for (const [name, which] of [['export_audio', { sceneName: 'A' }], ['export_track_audio', { track: song.tracks.B }]] as const) {
      const dir = folder(name), file = join(dir, 'x.wav'), params = { ...which, output: file, overwrite: true };
      writeFileSync(file, 'earlier');

      const stays = await player(file);
      const refused = await ended(page, await call(page, name, params));
      expect(refused.status, name).toBe('failed');
      expect(refused.error, name).toContain('x.wav is open in another program, so it was not replaced: the earlier file is still there.');
      expect(readFileSync(file, 'utf8'), 'the earlier file is whole').toBe('earlier');
      await stays.close();
      expect(all(dir), 'and nothing lies beside it').toEqual(['x.wav']);

      // It is closed when the new file is written and has waited half a second for the name.
      const soon = await player(file), started = await call(page, name, params);
      const waiting = (): number => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(one => one.isFile() && one.parentPath !== dir).map(one => statSync(join(one.parentPath, one.name)).size)[0] ?? 0;
      await expect.poll(waiting, { intervals: [5], timeout: 30_000 }).toBeGreaterThan(100_000);
      await page.waitForTimeout(500);
      expect(readFileSync(file, 'utf8'), 'not yet replaced').toBe('earlier');
      await soon.close();
      expect(await ended(page, started), name).toMatchObject({ status: 'completed' });
      expect(readWav(file).left.length, 'the new one is whole').toBeGreaterThan(48_000);
      expect(all(dir)).toEqual(['x.wav']);
    }

    const dir = folder('song'), stop = info.outputPath('stop'), looks = await scanner(dir, stop);
    const end = await ended(page, await call(page, 'arrangement_export', { outputs: ['mix', 'master', 'stems', 'sasplay', 'stempack'], path: dir, name: 'x', tail: '0' }));
    writeFileSync(stop, '');
    const scanned = await looks.close();
    console.log('SCANNED', scanned.length, scanned.join(', '));
    expect(end, 'with a scanner at every file').toMatchObject({ status: 'completed', error: '' });
    expect(scanned.length, 'it had files open while the export ran').toBeGreaterThan(3);
    expect(end.files.map(({ kind }) => kind)).toEqual(expect.arrayContaining(['mix', 'master', 'stem', 'sasplay']));
    for (const { path } of end.files) expect(existsSync(path), path).toBe(true);
    for (const { path } of end.files.filter(one => /^(mix|stem)$/.test(one.kind))) expect(readWav(path).left.length / 48_000, path).toBeCloseTo(4, 1);
    expect(all(dir).filter(name => /\.(tmp|part)$|^\./.test(name)), 'no half file stays').toEqual([]);
    expect(spoiled(readSong(readFileSync(end.files.find(({ kind }) => kind === 'sasplay')!.path)))).toEqual([]);
  });
});
