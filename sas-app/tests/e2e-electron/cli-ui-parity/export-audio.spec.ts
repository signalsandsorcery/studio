/**
 * CLI ↔ UI parity: export-audio tool.
 *
 * Tool under test: export_audio — renders a scene offline and writes
 * a WAV to disk. Async/long-running under the hood; the handler
 * blocks on completion and returns the final path + byte size.
 *
 * Test strategy: create scene + track + MIDI notes (via a simple
 * synth + manual MIDI would be heavy — instead we lean on the engine
 * rendering an empty scene after validating the precondition gate
 * rejects empty scenes). For a real render, a track with content is
 * needed; we create one and trust the engine to produce *some* audio,
 * even if it's silence.
 *
 * If the engine renderer fails (headless env, missing Surge XT), the
 * test skips rather than flaking.
 */

import { test, expect } from './_harness';
import type { ElectronApplication } from '@playwright/test';
import type { CliHttpHelper } from '../fixtures/http-helper';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

test.describe('CLI ↔ UI parity · export-audio', () => {
  test.describe.configure({ mode: 'default' });
  test.setTimeout(120000);

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  let tmpDir: string;

  test.beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-parity-export-'));
  });

  test.afterAll(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  /** Exporting asks first, in a native dialog that a test cannot click: answer it here. The gate itself stays on. */
  async function answerApproval(electronApp: ElectronApplication, answer: 'Allow' | 'Cancel'): Promise<void> {
    await electronApp.evaluate(({ dialog }, label) => {
      const asked = globalThis as unknown as { approvalsAsked: number };
      asked.approvalsAsked = 0;
      dialog.showMessageBox = (async (_window: unknown, options: { buttons?: string[] }) => {
        asked.approvalsAsked += 1;
        return { response: options.buttons?.indexOf(label) ?? -1, checkboxChecked: false };
      }) as unknown as typeof dialog.showMessageBox;
    }, answer);
  }
  const approvalsAsked = (electronApp: ElectronApplication): Promise<number> =>
    electronApp.evaluate(() => (globalThis as unknown as { approvalsAsked: number }).approvalsAsked);

  async function sceneWithTrack(cli: CliHttpHelper): Promise<string> {
    const sceneName = uniq();
    const sceneId = (await cli.execute('scene_create', { name: sceneName })).changes?.sceneId as string;
    expect(await cli.execute('scene_activate', { sceneId })).toMatchObject({ success: true });
    // The handler rejects empty scenes.
    expect((await cli.execute('dsl_track_create', { name: uniq(), role: 'lead', sceneId })).success).toBe(true);
    return sceneName;
  }

  test('export_audio, approved → writes a .wav to disk with non-zero size', async ({ cli, electronApp }) => {
    const sceneName = await sceneWithTrack(cli);
    await answerApproval(electronApp, 'Allow');
    const outPath = path.join(tmpDir, `${uniq()}.wav`);
    const result = await cli.execute('export_audio', { output: outPath, sceneName, overwrite: true });

    expect(result.success, String(result.error ?? result.message)).toBe(true);
    expect(await approvalsAsked(electronApp)).toBe(1);
    const job = await cli.finish(result);
    expect(job.status, job.error).toBe('completed');
    expect(job.result?.changes?.outputPath).toBe(outPath);
    const sizeBytes = (job.result?.changes?.fileSizeBytes as number) ?? 0;
    expect(sizeBytes).toBeGreaterThan(44); // more than a bare WAV header

    // Verify the file is really on disk and parseable as a WAV (first 4 bytes = "RIFF")
    const head = await fs.readFile(outPath);
    expect(head.slice(0, 4).toString('ascii')).toBe('RIFF');
    expect(head.length).toBe(sizeBytes);
  });

  test('export_audio, declined → writes nothing', async ({ cli, electronApp }) => {
    const sceneName = await sceneWithTrack(cli);
    await answerApproval(electronApp, 'Cancel');
    const outPath = path.join(tmpDir, `${uniq()}.wav`);
    const result = await cli.execute('export_audio', { output: outPath, sceneName, overwrite: true });

    expect(result.success).toBe(false);
    expect(await approvalsAsked(electronApp)).toBe(1);
    await expect(fs.access(outPath)).rejects.toThrow();
  });
});
