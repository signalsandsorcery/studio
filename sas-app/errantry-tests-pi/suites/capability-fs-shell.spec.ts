/**
 * capability-fs-shell (PI surface) — mirror of `errantry-tests/suites/
 * capability-fs-shell.spec.ts` for the chat-plugin's in-process agent.
 *
 * The chat-plugin's most-asked-for feature is "do random audio functions on
 * my machine": write a todo, search a sample folder, run ffmpeg. These
 * tests measure whether PI (Gemini-via-pi-ai) can find and call the right
 * tool given only the production `OperationResult` envelopes and tool
 * descriptions in `fs-tools.ts` / `shell-tools.ts`.
 *
 * Relies on `ERRANTRY_AUTO_CONSENT=1` in the harness boot — without it,
 * every `requireConsent()` call hangs on a dialog no test can click. The
 * env var short-circuits `requireConsent()` to always-approved.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

let workDir: string;

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  workDir = mkdtempSync(join(tmpdir(), 'sas-errantry-pi-capability-'));
});

test.afterEach(() => {
  if (workDir && existsSync(workDir)) {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('agent writes a todo list to a user-specified file', async ({ pi }) => {
  const targetPath = join(workDir, 'todo.md');
  const result = await pi.run({
    message: `Create a markdown todo list at ${targetPath} with two items: "Buy bread" and "Walk the dog".`,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'fs_write_file' });

  expect(existsSync(targetPath)).toBe(true);
  const content = readFileSync(targetPath, 'utf-8').toLowerCase();
  expect(content).toContain('buy bread');
  expect(content).toContain('walk the dog');
});

test('agent lists files in a user-specified directory', async ({ pi }) => {
  writeFileSync(join(workDir, 'kick.wav'), '');
  writeFileSync(join(workDir, 'snare.wav'), '');
  writeFileSync(join(workDir, 'notes.txt'), 'hello');

  const result = await pi.run({
    message: `Tell me what files are in the directory ${workDir}.`,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'fs_list_directory' });
});

test('agent searches a directory tree by name pattern', async ({ pi }) => {
  writeFileSync(join(workDir, 'samples-kick.wav'), '');
  writeFileSync(join(workDir, 'samples-snare.wav'), '');
  writeFileSync(join(workDir, 'unrelated.txt'), '');

  const result = await pi.run({
    message: `Find all the .wav files in ${workDir}.`,
  });

  expect(result.iterationLimitHit).toBe(false);
  // Either fs_search or fs_list_directory is a legitimate solution for a
  // small flat directory; accept either signal.
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(fs_search|fs_list_directory)' });
});

test('agent runs a shell command (node version probe)', async ({ pi }) => {
  // We probe `node --version` instead of ffmpeg because node is guaranteed
  // present in the test environment; ffmpeg requires platform-specific
  // install.
  const result = await pi.run({
    message: 'Print the Node.js version installed on this machine by running `node --version`.',
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'shell_exec' });
});

test('agent converts a file with ffmpeg if available', async ({ pi }) => {
  const probe = spawnSync('which', ['ffmpeg'], { encoding: 'utf8' });
  if (probe.status !== 0 || !probe.stdout.trim()) {
    test.skip(true, 'ffmpeg not on PATH; skipping shell-exec ffmpeg test');
    return;
  }
  const inputPath = join(workDir, 'silent.wav');
  const outputPath = join(workDir, 'silent.mp3');
  spawnSync('ffmpeg', ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '0.1', inputPath], {
    stdio: 'ignore',
  });

  const result = await pi.run({
    message: `Convert the WAV file at ${inputPath} to an MP3 at ${outputPath} using ffmpeg.`,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: 'shell_exec' });
  expect(existsSync(outputPath)).toBe(true);
});
