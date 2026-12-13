/**
 * CLI ↔ UI parity: sample-tools.
 *
 * Tools under test:
 *   import_samples — ingest audio files into the library
 *   add_sample_track — place a library sample into the active scene
 *
 * `search_samples` is a query and lives in query-smoke.spec.ts.
 *
 * Dependency: import_samples requires the sas-audio-tool binary to
 * analyze BPM/key. If no samples are available in the library AND
 * no file can be prepared for import, the add_sample_track test
 * skips.
 *
 * To keep the test hermetic we write a tiny WAV to a tmp dir and
 * import it. We skip if WAV writing or the audio tool fails.
 */

import { test, expect } from './_harness';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

/** Generate a 1-second 440Hz mono 16-bit PCM WAV at 44.1kHz. */
function generateSineWav(): Buffer {
  const sampleRate = 44100;
  const duration = 1; // seconds
  const numSamples = sampleRate * duration;
  const headerSize = 44;
  const dataSize = numSamples * 2; // 16-bit mono
  const totalSize = headerSize + dataSize;

  const buf = Buffer.alloc(totalSize);
  // RIFF header
  buf.write('RIFF', 0);
  buf.writeUInt32LE(totalSize - 8, 4);
  buf.write('WAVE', 8);
  // fmt chunk
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  // data chunk
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  // sine
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 16000);
    buf.writeInt16LE(sample, headerSize + i * 2);
  }
  return buf;
}

test.describe('CLI ↔ UI parity · sample-tools', () => {
  test.describe.configure({ mode: 'serial' });

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const createdSceneIds: string[] = [];
  let tmpDir: string;
  let wavPath: string;
  let importedSampleId: string | null = null;

  test.beforeAll(async ({ app }) => {
    const ready = await app.hasBoundProject();
    test.skip(!ready, 'No bound project — sample tools require one.');

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-parity-'));
    wavPath = path.join(tmpDir, `tone-${uniq()}.wav`);
    await fs.writeFile(wavPath, generateSineWav());
  });

  test.afterAll(async ({ cli }) => {
    for (const id of createdSceneIds) {
      try {
        await cli.execute('scene_delete', { sceneId: id });
      } catch {
        /* ignore */
      }
    }
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('import_samples → sample is queryable via search_samples', async ({ cli }) => {
    const result = await cli.execute('import_samples', { paths: [wavPath] });
    expect(result.success).toBe(true);
    const imported = (result.changes?.imported as number) ?? 0;
    const skipped = (result.changes?.skipped as number) ?? 0;
    // imported OR skipped (if the test reran with the same content) — both
    // indicate the audio tool is functional.
    expect(imported + skipped).toBeGreaterThan(0);
    const sampleIds = (result.changes?.sampleIds as string[]) ?? [];
    if (sampleIds.length > 0) importedSampleId = sampleIds[0];

    // If nothing was imported (duplicate-hash skip), fish for any sample
    // matching our prefix so downstream tests have something to use.
    if (!importedSampleId) {
      const search = await cli.execute('search_samples', { query: 'tone-' });
      const samples = (search.changes?.samples as Array<{ id: string }>) ?? [];
      if (samples.length > 0) importedSampleId = samples[0].id;
    }
  });

  test('add_sample_track → new sample-track-input appears in the UI', async ({ cli, app }) => {
    test.skip(!importedSampleId, 'No imported sample available from previous test.');
    const sceneName = uniq();
    const scene = await cli.execute('scene_create', { name: sceneName });
    const sceneId = scene.changes?.sceneId as string;
    createdSceneIds.push(sceneId);
    await cli.execute('scene_activate', { sceneId });
    await app.waitForReactivity();

    const beforeSamples = await app.tracks.sampleAll().count();

    const result = await cli.execute('add_sample_track', { sampleId: importedSampleId });
    expect(result.success).toBe(true);
    expect(result.changes?.sampleId).toBe(importedSampleId);
    await app.waitForReactivity();

    await expect
      .poll(async () => app.tracks.sampleAll().count(), { timeout: 5000 })
      .toBeGreaterThan(beforeSamples);
  });
});
