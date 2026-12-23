/**
 * The re-import rule (#682): a WAV that says Signals & Sorcery wrote it is never trimmed, and its tempo, meter and
 * length come from the file. A loop from elsewhere is measured and trimmed as before.
 * The fs, crypto and library stand-ins follow sample-ingestion-service.test.ts.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  SampleIngestionService,
  getSampleIngestionService,
  resetSampleIngestionService,
} from '../sample-ingestion-service';
import { sasExportMark } from '../sas-export-mark';

// Mock fs/promises
jest.mock('fs/promises', () => ({
  access: jest.fn(),
  open: jest.fn(),
  readdir: jest.fn(),
  readFile: jest.fn(),
  stat: jest.fn(),
  mkdir: jest.fn(),
  copyFile: jest.fn(),
  rename: jest.fn(),
  unlink: jest.fn(),
}));

// Mock fs (sync) - includes createReadStream for streaming MD5
const mockReadStreamEvents: Record<string, ((...args: unknown[]) => void)[]> = {};
const mockReadStream = {
  on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (!mockReadStreamEvents[event]) {
      mockReadStreamEvents[event] = [];
    }
    mockReadStreamEvents[event].push(handler);
    // Auto-fire 'data' then 'end' on next tick to simulate streaming
    if (event === 'end') {
      setTimeout(() => {
        for (const dataHandler of (mockReadStreamEvents['data'] ?? [])) {
          dataHandler(Buffer.from('mock-audio-data'));
        }
        for (const endHandler of (mockReadStreamEvents['end'] ?? [])) {
          endHandler();
        }
      }, 0);
    }
    return mockReadStream;
  }),
};
jest.mock('fs', () => ({
  existsSync: jest.fn(() => true),
  readdirSync: jest.fn(() => []),
  createReadStream: jest.fn(() => {
    // Reset events for each new stream
    Object.keys(mockReadStreamEvents).forEach(key => delete mockReadStreamEvents[key]);
    return mockReadStream;
  }),
}));

// Mock crypto - supports streaming (multiple update calls) and digest
jest.mock('crypto', () => ({
  createHash: jest.fn(() => ({
    update: jest.fn().mockReturnThis(),
    digest: jest.fn(() => 'mock-md5-hash'),
  })),
}));

// Mock uuid to return predictable values
let mockUuidCounter = 0;
jest.mock('uuid', () => ({
  v4: jest.fn(() => {
    mockUuidCounter++;
    return `mock-uuid-${mockUuidCounter}`;
  }),
}));

// Mock shared paths
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn(() => '/mock/user/data'),
  getSamplePacksDir: jest.fn(() => '/mock/user/data/sample-packs'),
}));

// Mock audio feature service
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockExtractAudioFeatures = jest.fn<any>();
jest.mock('../audio-feature-service', () => ({
  extractAudioFeatures: (...args: unknown[]) => mockExtractAudioFeatures(...args),
}));

// Mock sample library service - use explicit return types for Jest mocks
const mockSampleLibraryService = {
  getAllSamples: jest.fn(() => [] as Record<string, unknown>[]),
  getSampleByMd5Hash: jest.fn(() => null as Record<string, unknown> | null),
  createSample: jest.fn((params: Record<string, unknown>) => ({
    id: 'new-sample-id',
    ...params,
    storageFilename: (params.storageFilename as string) ?? (params.filename as string),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })),
  deleteSample: jest.fn(),
};

jest.mock('../sample-library-service', () => ({
  getSampleLibraryService: jest.fn(() => mockSampleLibraryService),
}));

// Get mocked modules
/* eslint-disable @typescript-eslint/no-explicit-any */
const fsMock = jest.requireMock('fs/promises') as {
  access: jest.Mock<any>;
  open: jest.Mock<any>;
  readdir: jest.Mock<any>;
  readFile: jest.Mock<any>;
  stat: jest.Mock<any>;
  mkdir: jest.Mock<any>;
  copyFile: jest.Mock<any>;
  rename: jest.Mock<any>;
};

const fsSyncMock = jest.requireMock('fs') as {
  existsSync: jest.Mock<any>;
  readdirSync: jest.Mock<any>;
  createReadStream: jest.Mock<any>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

// The trim itself is wav-loop-trim's (tested there). Here it always proposes a cut, as it does for an
// S&S export whose final bar is composed silence (#682 finding 2: p02 cut from 4 bars to 3).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockComputeSilenceSnap = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockChopWavToDuration = jest.fn<any>();
jest.mock('../wav-loop-trim', () => ({
  computeSilenceSnap: (...args: unknown[]) => mockComputeSilenceSnap(...args),
  chopWavToDuration: (...args: unknown[]) => mockChopWavToDuration(...args),
}));

// A WAV as an S&S export carries it (D-1013: the industry's own chunks, no private format):
// LIST/INFO/ISFT names the writer, and the ACID chunk carries tempo, meter and beat count.
function chunk(id: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(id, 0, 'ascii');
  head.writeUInt32LE(payload.length, 4);
  return Buffer.concat([head, payload, payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

function wav(opts: { software?: string; acid?: { beats: number; num: number; den: number; bpm: number } }): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(2, 2); fmt.writeUInt32LE(48000, 4);
  fmt.writeUInt32LE(48000 * 4, 8); fmt.writeUInt16LE(4, 12); fmt.writeUInt16LE(16, 14);
  const parts = [chunk('fmt ', fmt)];
  if (opts.software) {
    const isft = chunk('ISFT', Buffer.from(opts.software + '\0', 'ascii'));
    parts.push(chunk('LIST', Buffer.concat([Buffer.from('INFO', 'ascii'), isft])));
  }
  if (opts.acid) {
    // Sony ACID chunk, 24 bytes: flags, root note, 2 reserved, f32 reserved, beats, meter den, meter num, f32 tempo.
    const a = Buffer.alloc(24);
    a.writeUInt32LE(0, 0); a.writeUInt16LE(60, 4); a.writeUInt32LE(opts.acid.beats, 12);
    a.writeUInt16LE(opts.acid.den, 16); a.writeUInt16LE(opts.acid.num, 18); a.writeFloatLE(opts.acid.bpm, 20);
    parts.push(chunk('acid', a));
  }
  parts.push(chunk('data', Buffer.alloc(16)));
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), ...parts]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

/** A file handle over `bytes`, as `fs.open` gives one: the service reads only the head of the file. */
let headReads: number[] = [];
function fileOf(bytes: Buffer): { read: unknown; close: unknown } {
  return {
    read: async (target: Buffer, offset: number, length: number, position: number) => {
      const bytesRead = bytes.copy(target, offset, position, Math.min(bytes.length, position + length));
      headReads.push(length);
      return { bytesRead, buffer: target };
    },
    close: async () => undefined,
  };
}

describe('Re-importing an S&S export (#682)', () => {
  let service: SampleIngestionService;

  beforeEach(() => {
    jest.clearAllMocks();
    resetSampleIngestionService();
    service = getSampleIngestionService();
    mockUuidCounter = 0;
    headReads = [];
    fsMock.access.mockResolvedValue(undefined);
    fsMock.stat.mockResolvedValue({ size: 1024 });
    fsMock.mkdir.mockResolvedValue(undefined);
    fsMock.copyFile.mockResolvedValue(undefined);
    fsMock.rename.mockResolvedValue(undefined);
    fsSyncMock.existsSync.mockReturnValue(true);
    fsSyncMock.readdirSync.mockReturnValue([]);
    mockSampleLibraryService.getAllSamples.mockReturnValue([]);
    mockSampleLibraryService.getSampleByMd5Hash.mockReturnValue(null);
    fsMock.readdir.mockResolvedValue([
      { name: 'scene-export.wav', isDirectory: () => false, isFile: () => true },
    ]);
    // 8 bars of 3/4 at 120 BPM = 12 s. MIR rounds the tempo, as it does today.
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 119.6, durationSeconds: 12.0, sampleRate: 48000, channels: 2 },
    });
    // The trim proposes cutting the silent final bars at a 4/4 grid line (6.0 s, finding 2's 3/4 case).
    mockComputeSilenceSnap.mockResolvedValue({ trimToSec: 6.0, snappedBars: 3, contentEndSec: 5.9 });
    mockChopWavToDuration.mockResolvedValue(undefined);
  });

  it('never trims a file that says S&S wrote it, and takes tempo, meter and bars from the file', async () => {
    fsMock.open.mockResolvedValue(fileOf(wav({
      software: 'Signals & Sorcery', acid: { beats: 24, num: 3, den: 4, bpm: 120 },
    })));

    await service.importFromDirectory('/exports');

    expect(headReads).toEqual([65536]); // the head only, whatever the file's length
    expect(mockComputeSilenceSnap).not.toHaveBeenCalled();
    expect(mockChopWavToDuration).not.toHaveBeenCalled();
    expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(expect.objectContaining({
      bpm: 120,             // the file's tempo, not MIR's rounding
      durationSeconds: 12,  // the whole export, silent final bars included
      durationBars: 8,      // 24 beats of 3/4, not 12 s on a 4/4 grid (6 bars)
    }));
  });

  it('control: a loop from elsewhere is still trimmed as before', async () => {
    fsMock.open.mockResolvedValue(fileOf(wav({ software: 'Some Other DAW', acid: { beats: 24, num: 3, den: 4, bpm: 120 } })));

    await service.importFromDirectory('/exports');

    expect(mockChopWavToDuration).toHaveBeenCalledTimes(1);
    expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(expect.objectContaining({
      durationSeconds: 6.0,
      durationBars: 3,
    }));
  });

  it('an export that states no usable length is still never trimmed, and is measured as before', async () => {
    fsMock.open.mockResolvedValue(fileOf(wav({ software: 'Signals & Sorcery 6.1.0' })));

    await service.importFromDirectory('/exports');

    expect(mockChopWavToDuration).not.toHaveBeenCalled();
    expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(expect.objectContaining({
      bpm: 120,             // MIR's 119.6, rounded
      durationSeconds: 12,
      durationBars: 6,      // 12 s on the 4/4 grid: the file gave no meter
    }));
  });

  it('a file that cannot be opened is treated as a loop from elsewhere', async () => {
    fsMock.open.mockRejectedValue(new Error('EACCES'));

    await service.importFromDirectory('/exports');

    expect(mockChopWavToDuration).toHaveBeenCalledTimes(1);
  });

  it('importing one export file takes its tempo and bars from the file too', async () => {
    fsMock.open.mockResolvedValue(fileOf(wav({
      software: 'Signals & Sorcery', acid: { beats: 14, num: 7, den: 8, bpm: 123.4567 },
    })));

    await service.importSingleFile('/exports/scene-export.wav');

    expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(expect.objectContaining({
      bpm: 123.4567,   // the chunk's 32-bit float, at the four decimals a tempo is shown at
      durationBars: 2, // 14 beats of 7/8
    }));
  });
});

describe('sasExportMark', () => {
  it('reads the writer and the timing, and refuses what it cannot use', () => {
    const acid = { beats: 24, num: 3, den: 4, bpm: 120 };
    expect(sasExportMark(wav({ software: 'Signals & Sorcery', acid })))
      .toEqual({ timing: { bpm: 120, meter: { numerator: 3, denominator: 4 }, bars: 8 } });
    expect(sasExportMark(wav({ software: 'Signals & Sorcery' }))).toEqual({ timing: null });
    expect(sasExportMark(wav({ acid }))).toBeNull();
    expect(sasExportMark(wav({ software: 'Some Other DAW', acid }))).toBeNull();
    expect(sasExportMark(Buffer.from('not a wav'))).toBeNull();
    for (const bad of [{ ...acid, beats: 0 }, { ...acid, num: 0 }, { ...acid, den: 3 }, { ...acid, bpm: 0 }, { ...acid, bpm: NaN }]) {
      expect(sasExportMark(wav({ software: 'Signals & Sorcery', acid: bad }))).toEqual({ timing: null });
    }
  });

  it('a mark after the audio is not read: the export writes it before', () => {
    const marked = wav({ software: 'Signals & Sorcery', acid: { beats: 16, num: 4, den: 4, bpm: 90 } });
    expect(sasExportMark(marked.subarray(0, 12 + 24))).toBeNull(); // the head stops after fmt
  });
});
