/**
 * Ingestion tempo authority (2026-09-20): a tempo LABEL on the path — bpm folder
 * or a Splice-style filename token — is stored as the sample's bpm; MIR is the
 * fallback. Same harness as sample-ingestion-loop-trim.test.ts (new file, so the
 * existing suites stay untouched).
 *
 * Original header of the harness this copies: ingestion-time loop source-fix (Part 2): a bar-length loop with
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

describe('Ingestion — path tempo label beats MIR', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetSampleIngestionService();
    uuidCounter = 0;
    mockLib.getAllSamples.mockReturnValue([]);
    mockLib.getSampleByMd5Hash.mockReturnValue(null);
    // Sub-bar tone so the loop-trim path stays out of the way.
    currentWav = makeWavBuffer({ sampleRate: 44100, channels: 2, bits: 16, segments: [{ durationSec: 0.5, amp: 0.5, freq: 220 }] });
    // MIR reports an exact half-time error.
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 70, durationSeconds: 6.857, sampleRate: 44100, channels: 2 },
    });
  });

  async function importOne(name: string, dir = '/samples/drums'): Promise<Record<string, unknown>> {
    fspMock.readdir.mockResolvedValueOnce([{ name, isDirectory: () => false, isFile: () => true }]);
    const res = await getSampleIngestionService().importFromDirectory(dir);
    expect(res.imported).toBe(1);
    return mockLib.createSample.mock.calls[0][0] as Record<string, unknown>;
  }

  it('stores the Splice-style filename token as the bpm (MIR half-time ignored)', async () => {
    const params = await importOne('JRICK_140_drum_loop_lean.wav');
    expect(mockExtractAudioFeatures).toHaveBeenCalled(); // duration still comes from MIR
    expect(params.bpm).toBe(140);
    expect(params.durationSeconds).toBeCloseTo(6.857, 3);
    expect(params.durationBars).toBeCloseTo((6.857 * 140) / 240, 2); // bars at the LABELED tempo
  });

  it('stores a bpm folder label', async () => {
    const params = await importOne('groove.wav', '/samples/110bpm');
    expect(params.bpm).toBe(110);
  });

  it('falls back to MIR when the path carries no label', async () => {
    const params = await importOne('kick.wav');
    expect(params.bpm).toBe(70);
  });

  it('treats an ambiguous filename (two tempo-like tokens) as unlabeled', async () => {
    const params = await importOne('loop_90_120.wav');
    expect(params.bpm).toBe(70);
  });
});
