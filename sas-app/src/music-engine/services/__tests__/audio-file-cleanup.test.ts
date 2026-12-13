/**
 * Tests for unlinkOwnedAudioFiles — best-effort removal of per-track audio
 * files after their owning DB row is deleted.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { unlinkOwnedAudioFiles, unlinkFilesSyncBestEffort } from '../audio-file-cleanup';

describe('unlinkOwnedAudioFiles', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-cleanup-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('removes existing files and returns the count', async () => {
    const a = path.join(dir, 'raw.wav');
    const b = path.join(dir, 'processed.wav');
    fs.writeFileSync(a, 'a');
    fs.writeFileSync(b, 'b');

    const removed = await unlinkOwnedAudioFiles([a, b]);

    expect(removed).toBe(2);
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.existsSync(b)).toBe(false);
  });

  it('skips null / undefined entries', async () => {
    const a = path.join(dir, 'only.wav');
    fs.writeFileSync(a, 'a');

    const removed = await unlinkOwnedAudioFiles([null, undefined, a, null]);

    expect(removed).toBe(1);
    expect(fs.existsSync(a)).toBe(false);
  });

  it('does not throw and does not count a file that is already gone', async () => {
    const missing = path.join(dir, 'never-existed.wav');

    await expect(unlinkOwnedAudioFiles([missing])).resolves.toBe(0);
  });
});

describe('unlinkFilesSyncBestEffort', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-cleanup-sync-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('removes existing files synchronously, skips null, and returns the count', () => {
    const a = path.join(dir, 'a.wav');
    const b = path.join(dir, 'b.wav');
    fs.writeFileSync(a, 'a');
    fs.writeFileSync(b, 'b');

    const removed = unlinkFilesSyncBestEffort([a, null, b, undefined]);

    expect(removed).toBe(2);
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.existsSync(b)).toBe(false);
  });

  it('does not throw and returns 0 when the file is already gone', () => {
    expect(unlinkFilesSyncBestEffort([path.join(dir, 'gone.wav')])).toBe(0);
  });
});
