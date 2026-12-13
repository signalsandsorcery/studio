/**
 * #579 (D-872): the stem splitter checks the temp folder's free space before it writes, and a disk that fills while
 * it writes is named, both with the stable code DISK_SPACE (the panel and sas_split_stems read the same reason).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockSpawn = jest.fn();
const mockSpawnStderr = { text: '', code: 1 };
jest.mock('child_process', () => ({
  spawn: (...args: unknown[]) => {
    mockSpawn(...args);
    const EventEmitter = require('events');
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = (): void => undefined;
    setTimeout(() => {
      if (mockSpawnStderr.text) proc.stderr.emit('data', Buffer.from(mockSpawnStderr.text));
      proc.emit('close', mockSpawnStderr.code);
    }, 5);
    return proc;
  },
}));
jest.mock('../stem-splitter-installer', () => ({
  StemSplitterInstallerService: {
    isAvailable: () => true,
    getBinaryPath: () => '/mock/sas-stem-splitter',
    getModelPath: () => '/mock/models',
  },
}));
jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));
const mockInputBytes = { size: 50_000_000 };
jest.mock('fs/promises', () => ({
  access: async (): Promise<void> => undefined,
  stat: async (): Promise<{ size: number }> => ({ size: mockInputBytes.size }),
  mkdtemp: async (): Promise<string> => '/tmp/sas-stems-579',
  rm: async (): Promise<void> => undefined,
}));

import { _setStemSplitFreeBytesForTests, splitStems, stemSplitNeedBytes } from '../stem-split-service';

describe('#579 stem split: free disk space', () => {
  beforeEach(() => {
    mockSpawn.mockClear();
    mockSpawnStderr.text = '';
    mockSpawnStderr.code = 1;
    mockInputBytes.size = 50_000_000;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    _setStemSplitFreeBytesForTests(null);
    jest.restoreAllMocks();
  });

  it('refuses before the splitter runs when the temp disk cannot hold the stems, naming sizes and the remedy', async () => {
    _setStemSplitFreeBytesForTests(async () => 300_000_000);
    const r = await splitStems('/in.wav');
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(r.success).toBe(false);
    expect(r.errorCode).toBe('DISK_SPACE');
    expect(r.error).toBe(
      'Not enough free disk space to split this audio into stems. It needs about 1.1 GB, and only 300 MB is free. ' +
        'Free up space on the disk (empty the Trash, or delete old renders, exports and downloads you no longer need), then try again. ' +
        'System requirements: https://signalsandsorcery.com/system-requirements/'
    );
  });

  it('runs when there is room, or when the free space cannot be read (no false refusal)', async () => {
    _setStemSplitFreeBytesForTests(async () => stemSplitNeedBytes(50_000_000));
    await splitStems('/in.wav');
    _setStemSplitFreeBytesForTests(async () => null);
    await splitStems('/in.wav');
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });

  it('the need scales with the input, with a 1 GiB floor', () => {
    expect(stemSplitNeedBytes(1000)).toBe(1024 ** 3);
    expect(stemSplitNeedBytes(500_000_000)).toBe(6_000_000_000);
  });

  it('a disk that fills while the splitter writes is named (DISK_SPACE), not its raw words', async () => {
    _setStemSplitFreeBytesForTests(async () => 1e12);
    mockSpawnStderr.text = '{"type":"error","code":"WRITE_FAILED","message":"write stems: No space left on device","severity":"fatal"}\n';
    const r = await splitStems('/in.wav');
    expect(r.errorCode).toBe('DISK_SPACE');
    expect(r.error).toMatch(/^Not enough free disk space to split this audio into stems\. Free up space/);
  });

  it('another splitter failure keeps its words and no code', async () => {
    _setStemSplitFreeBytesForTests(async () => 1e12);
    mockSpawnStderr.text = '{"type":"error","code":"MODEL","message":"model file corrupt","severity":"fatal"}\n';
    const r = await splitStems('/in.wav');
    expect(r.errorCode).toBeUndefined();
    expect(r.error).toBe('model file corrupt');
  });
});
