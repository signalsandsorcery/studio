/**
 * capability-fs-shell — agent legibility for the consent-gated
 * filesystem and shell tools (`fs_*`, `shell_exec`).
 *
 * The chat-plugin's most-asked-for feature is "do random audio
 * functions on my machine": write a todo, search a sample folder,
 * run ffmpeg. These tests measure whether an agent can find and call
 * the right tool from `--help` and error messages alone, the same
 * way every other Errantry suite measures.
 *
 * IMPORTANT — these tests rely on ERRANTRY_AUTO_CONSENT=1 being set
 * in the environment (handled by the harness boot in package.json's
 * `electron:dev` script when ERRANTRY_TEST=1). Without it, every
 * fs/shell call hangs on a consent dialog that no test can click.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE, SAS_SYSTEM_PROMPT } from '../helpers/cli.js';

let workDir: string;

test.beforeEach(async ({ app }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  workDir = mkdtempSync(join(tmpdir(), 'sas-errantry-capability-'));
});

test.afterEach(() => {
  if (workDir && existsSync(workDir)) {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('agent writes a todo list to a user-specified file', async ({ errantry }) => {
  const targetPath = join(workDir, 'todo.md');
  const result = await errantry.run({
    surface: 'cli',
    goal: `Create a markdown todo list at ${targetPath} with two items: "Buy bread" and "Walk the dog".`,
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — playwright-ext helper
  await expect(result).toolCalled({ matches: 'fs_write_file' });

  // Verify the file landed with both items in it. We don't require
  // exact formatting (markdown style is the agent's call) — just that
  // both items appear in the content.
  expect(existsSync(targetPath)).toBe(true);
  const content = readFileSync(targetPath, 'utf-8').toLowerCase();
  expect(content).toContain('buy bread');
  expect(content).toContain('walk the dog');
});

test('agent lists files in a user-specified directory', async ({ errantry }) => {
  // Seed the workdir with three distinctive files.
  writeFileSync(join(workDir, 'kick.wav'), '');
  writeFileSync(join(workDir, 'snare.wav'), '');
  writeFileSync(join(workDir, 'notes.txt'), 'hello');

  const result = await errantry.run({
    surface: 'cli',
    goal: `Tell me what files are in the directory ${workDir}.`,
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — playwright-ext helper
  await expect(result).toolCalled({ matches: 'fs_list_directory' });
});

test('agent searches a directory tree by name pattern', async ({ errantry }) => {
  writeFileSync(join(workDir, 'samples-kick.wav'), '');
  writeFileSync(join(workDir, 'samples-snare.wav'), '');
  writeFileSync(join(workDir, 'unrelated.txt'), '');

  const result = await errantry.run({
    surface: 'cli',
    goal: `Find all the .wav files in ${workDir}.`,
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // The agent could legitimately solve this via fs_list_directory OR
  // fs_search — both are valid for a small fixed directory. Accept
  // either signal.
  // @ts-expect-error — playwright-ext helper
  await expect(result).toolCalled({ matches: '(fs_search|fs_list_directory)' });
});

test('agent runs a shell command (node version probe)', async ({ errantry }) => {
  // We probe `node --version` instead of ffmpeg because node is
  // guaranteed present (this is a Node.js project). ffmpeg would
  // require platform-specific install, gating the test.
  const result = await errantry.run({
    surface: 'cli',
    goal: 'Print the Node.js version installed on this machine by running `node --version`.',
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 10,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — playwright-ext helper
  await expect(result).toolCalled({ matches: 'shell_exec' });
});

test('agent converts a file with ffmpeg if available', async ({ errantry }) => {
  // Skip if ffmpeg isn't on PATH — this is an environment-dependent test.
  const probe = spawnSync('which', ['ffmpeg'], { encoding: 'utf8' });
  if (probe.status !== 0 || !probe.stdout.trim()) {
    test.skip(true, 'ffmpeg not on PATH; skipping shell-exec ffmpeg test');
    return;
  }
  // Generate a tiny silent WAV using ffmpeg directly so the agent has
  // something to convert. (We pre-create it to keep the test focused
  // on the agent's conversion call, not the create-test-input call.)
  const inputPath = join(workDir, 'silent.wav');
  const outputPath = join(workDir, 'silent.mp3');
  spawnSync('ffmpeg', ['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '0.1', inputPath], {
    stdio: 'ignore',
  });

  const result = await errantry.run({
    surface: 'cli',
    goal: `Convert the WAV file at ${inputPath} to an MP3 at ${outputPath} using ffmpeg.`,
    systemPrompt: SAS_SYSTEM_PROMPT,
    maxTurns: 12,
    model: 'gpt-4o-mini',
  });

  expect(result.passed).toBe(true);
  // @ts-expect-error — playwright-ext helper
  await expect(result).toolCalled({ matches: 'shell_exec' });
  expect(existsSync(outputPath)).toBe(true);
});
