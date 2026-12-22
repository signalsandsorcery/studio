/**
 * The Electron E2E fixture deletes its data folder before each launch, and LAB_DATA_DIR chooses the folder.
 * It may delete only a folder it made itself.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DISPOSABLE_MARKER, resetDisposableDir } from '../../../tests/e2e-electron/fixtures/disposable-dir';

describe('the E2E data folder is deleted only when the fixture made it', () => {
  let root = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'disposable-dir-test-'));
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('refuses a folder with someone else\'s files and leaves every file in place', async () => {
    const real = path.join(root, 'real-projects');
    await fs.mkdir(path.join(real, 'Song.sasproject'), { recursive: true });
    await fs.writeFile(path.join(real, 'Song.sasproject', 'document.json'), '{"keep":true}');

    await expect(resetDisposableDir(real)).rejects.toThrow(/Refusing to delete/);
    expect(await fs.readFile(path.join(real, 'Song.sasproject', 'document.json'), 'utf8')).toBe('{"keep":true}');
    expect(await fs.readdir(real)).toEqual(['Song.sasproject']);
  });

  it('creates a missing folder and marks it', async () => {
    const dir = path.join(root, 'run-1');
    await resetDisposableDir(dir);
    expect(await fs.readdir(dir)).toEqual([DISPOSABLE_MARKER]);
  });

  it('empties a folder it marked on an earlier run', async () => {
    const dir = path.join(root, 'run-2');
    await resetDisposableDir(dir);
    await fs.writeFile(path.join(dir, 'config.json'), '{}');
    await fs.mkdir(path.join(dir, 'projects'));

    await resetDisposableDir(dir);
    expect(await fs.readdir(dir)).toEqual([DISPOSABLE_MARKER]);
  });

  it('takes over an empty folder, and refuses a relative path', async () => {
    const dir = path.join(root, 'empty');
    await fs.mkdir(dir);
    await resetDisposableDir(dir);
    expect(await fs.readdir(dir)).toEqual([DISPOSABLE_MARKER]);

    await expect(resetDisposableDir('relative/folder')).rejects.toThrow(/absolute path/);
  });
});
