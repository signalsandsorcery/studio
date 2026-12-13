/**
 * Tests for the ingestion-time loop source-fix (Part 2): a bar-length loop with
 * a silent tail is trimmed to a whole-bar boundary on import; one-shots /
 * sub-bar / BPM-less files are left untouched.
 *
 * Separate file (not edits to sample-ingestion-service.test.ts) so the existing
 * regression suite is preserved. Mocks mirror that suite; `fs/promises.readFile`
 * returns a real synthetic WAV so the snap actually runs.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { makeWavBuffer } from './wav-fixture';

// The WAV that the (mocked) readFile hands back to the trim path.
let currentWav: Buffer;

jest.mock('fs/promises', () => ({
  access: jest.fn(async () => undefined),
  readdir: jest.fn(async () => []),
  readFile: jest.fn(async () => currentWav),
  stat: jest.fn(async () => ({ size: 1024 })),
  mkdir: jest.fn(async () => undefined),
  copyFile: jest.fn(async () => undefined),
  writeFile: jest.fn(async () => undefined),
  rename: jest.fn(async () => undefined),
}));

// computeMD5 streams via createReadStream → fire data+end on next tick.
const streamEvents: Record<string, ((...a: unknown[]) => void)[]> = {};
const mockReadStream = {
  on: jest.fn((event: string, handler: (...a: unknown[]) => void) => {
    (streamEvents[event] ??= []).push(handler);
    if (event === 'end') {
      setTimeout(() => {
        for (const h of streamEvents['data'] ?? []) h(Buffer.from('x'));
        for (const h of streamEvents['end'] ?? []) h();
      }, 0);
    }
    return mockReadStream;
  }),
};
jest.mock('fs', () => ({
  existsSync: jest.fn(() => true),
  readdirSync: jest.fn(() => []),
  createReadStream: jest.fn(() => {
    Object.keys(streamEvents).forEach((k) => delete streamEvents[k]);
    return mockReadStream;
  }),
}));

jest.mock('crypto', () => ({
  createHash: jest.fn(() => ({ update: jest.fn().mockReturnThis(), digest: jest.fn(() => 'mock-md5-hash') })),
}));

let uuidCounter = 0;
jest.mock('uuid', () => ({ v4: jest.fn(() => `uuid-${++uuidCounter}`) }));

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn(() => '/mock/user/data'),
  getSamplePacksDir: jest.fn(() => '/mock/user/data/sample-packs'),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockExtractAudioFeatures = jest.fn<any>();
jest.mock('../audio-feature-service', () => ({
  extractAudioFeatures: (...a: unknown[]) => mockExtractAudioFeatures(...a),
}));

const mockLib = {
  getAllSamples: jest.fn((): Record<string, unknown>[] => []),
  getSampleByMd5Hash: jest.fn((): Record<string, unknown> | null => null),
  createSample: jest.fn((p: Record<string, unknown>) => ({ id: 'new', ...p })),
  deleteSample: jest.fn(),
};
jest.mock('../sample-library-service', () => ({
  getSampleLibraryService: jest.fn(() => mockLib),
}));

import { getSampleIngestionService, resetSampleIngestionService } from '../sample-ingestion-service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fspMock = jest.requireMock('fs/promises') as { readdir: jest.Mock<any>; rename: jest.Mock<any> };

describe('Ingestion loop trim (source fix)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetSampleIngestionService();
    uuidCounter = 0;
    mockLib.getAllSamples.mockReturnValue([]);
    mockLib.getSampleByMd5Hash.mockReturnValue(null);
    // 2-bar loop @ 120 BPM (4.0s tone) + 0.5s trailing silence.
    currentWav = makeWavBuffer({
      sampleRate: 44100,
      channels: 2,
      bits: 16,
      segments: [
        { durationSec: 4.0, amp: 0.5, freq: 220 },
        { durationSec: 0.5, amp: 0 },
      ],
    });
  });

  it('trims a tailed bar-length loop to a whole bar and records integer bars', async () => {
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 120, durationSeconds: 4.5, sampleRate: 44100, channels: 2 },
    });
    fspMock.readdir.mockResolvedValue([
      { name: 'loop.wav', isDirectory: () => false, isFile: () => true },
    ]);

    await getSampleIngestionService().importFromDirectory('/samples');

    // barSec = 2.0s @ 120 BPM → snapped to 2 bars (4.0s), tail removed.
    expect(mockLib.createSample).toHaveBeenCalledWith(
      expect.objectContaining({ bpm: 120, durationBars: 2, durationSeconds: 4.0 }),
    );
    expect(fspMock.rename).toHaveBeenCalled();
  });

  it('leaves a sub-bar one-shot untouched (no trim)', async () => {
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 120, durationSeconds: 0.5, sampleRate: 44100, channels: 2 },
    });
    fspMock.readdir.mockResolvedValue([
      { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
    ]);

    await getSampleIngestionService().importFromDirectory('/samples');

    // durationSeconds (0.5) < barSec (2.0) → guard skips. durationBars stays
    // the raw (0.5 * 120) / 240 = 0.25; the file is never renamed.
    expect(mockLib.createSample).toHaveBeenCalledWith(
      expect.objectContaining({ durationSeconds: 0.5, durationBars: 0.25 }),
    );
    expect(fspMock.rename).not.toHaveBeenCalled();
  });

  it('leaves a BPM-less file untouched (no trim)', async () => {
    mockExtractAudioFeatures.mockResolvedValue({ success: false, error: 'no bpm' });
    fspMock.readdir.mockResolvedValue([
      { name: 'texture.wav', isDirectory: () => false, isFile: () => true },
    ]);

    await getSampleIngestionService().importFromDirectory('/samples');

    expect(mockLib.createSample).toHaveBeenCalledWith(
      expect.objectContaining({ bpm: undefined }),
    );
    expect(fspMock.rename).not.toHaveBeenCalled();
  });
});
