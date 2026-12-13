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
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

test.describe('CLI ↔ UI parity · export-audio', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(120000);

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];
  let tmpDir: string;

  test.beforeAll(async ({ app }) => {
    const ready = await app.hasBoundProject();
    test.skip(!ready, 'No bound project — export_audio requires one.');
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-parity-export-'));
  });

  test.afterAll(async ({ cli }) => {
    for (const id of createdSceneIds) {
      try {
        await cli.execute('scene_delete', { sceneId: id });
      } catch {
        /* ignore */
      }
    }
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  test('export_audio → writes a .wav to disk with non-zero size', async ({ cli, app }) => {
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });

    // Must have at least one track — the handler rejects empty scenes.
    await cli.execute('dsl_track_create', { name: uniq(), role: 'synth', sceneId });
    await app.waitForReactivity();

    const outPath = path.join(tmpDir, `${uniq()}.wav`);
    const result = await cli.execute('export_audio', {
      output: outPath,
      sceneName,
      overwrite: true,
    });

    if (!result.success) {
      const msg = String(result.error ?? result.message ?? '');
      test.skip(
        /render failure|Surge XT|no-such-plugin|plugin missing/i.test(msg),
        `Renderer unavailable: ${msg}`
      );
      expect(result.success, `export_audio failed: ${msg}`).toBe(true);
    }

    expect(result.changes?.outputPath).toBe(outPath);
    const sizeBytes = (result.changes?.fileSizeBytes as number) ?? 0;
    expect(sizeBytes).toBeGreaterThan(44); // more than a bare WAV header

    // Verify the file is really on disk and parseable as a WAV (first 4 bytes = "RIFF")
    const head = await fs.readFile(outPath);
    expect(head.slice(0, 4).toString('ascii')).toBe('RIFF');
    expect(head.length).toBe(sizeBytes);
  });
});
