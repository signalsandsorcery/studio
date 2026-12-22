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
  test.describe.configure({ mode: 'default' });

  const uniq = (): string => `sas-parity-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  let tmpDir: string;
  let wavPath: string;

  test.beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-parity-'));
    wavPath = path.join(tmpDir, `tone-${uniq()}.wav`);
    await fs.writeFile(wavPath, generateSineWav());
  });

  test.afterAll(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  test('import_samples → the sample can be added as a track', async ({ cli, app }) => {
    const imported = await cli.execute('import_samples', { paths: [wavPath] });
    expect(imported.success, String(imported.error ?? imported.message)).toBe(true);
    const sampleId = (imported.changes?.sampleIds as string[])[0];
    expect(sampleId).toBeTruthy();

    const scene = await cli.execute('scene_create', { name: uniq() });
    expect(scene.success, JSON.stringify(scene)).toBe(true);
    const active = await cli.execute('scene_activate', { sceneId: scene.changes?.sceneId });
    expect(active.success, JSON.stringify(active)).toBe(true);
    await app.waitForReactivity();
    const before = await app.tracks.count();

    const added = await cli.execute('add_sample_track', { sampleId });
    expect(added.success, String(added.error ?? added.message)).toBe(true);
    expect(added.changes?.sampleId).toBe(sampleId);
    await expect.poll(() => app.tracks.count(), { timeout: 5000 }).toBeGreaterThan(before);
  });
});
