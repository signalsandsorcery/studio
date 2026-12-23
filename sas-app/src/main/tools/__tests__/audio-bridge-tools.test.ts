/**
 * process_audio tool — unit tests.
 *
 * Covers the input-validation / op-translation layer without spawning the
 * real binary. The binary invocation is mocked via child_process.execFile.
 */

import { process_audio } from '../audio-bridge-tools';
import fs from 'fs';
import path from 'path';
import os from 'os';

jest.mock('../../services/audio-tool-installer', () => ({
  AudioToolInstallerService: {
    getBinaryPath: () => '/mock/sas-audio-tool',
  },
}));

const mockExtractAudioFeatures = jest.fn();
jest.mock('../../services/audio-feature-service', () => ({
  extractAudioFeatures: (...args: unknown[]) => mockExtractAudioFeatures(...args),
}));

const mockRunFfmpegCompress = jest.fn();
jest.mock('../../services/ffmpeg-compress', () => ({
  ...jest.requireActual('../../services/ffmpeg-compress'),
  runFfmpegCompress: (...args: unknown[]) => mockRunFfmpegCompress(...args),
}));

type ExecFileMock = jest.Mock<
  void,
  [string, string[], { timeout?: number } | undefined, (err: Error | null, out: { stdout: string; stderr: string }) => void]
>;

jest.mock('child_process', () => ({
  execFile: jest.fn((_bin: string, args: string[], _opts: unknown, cb: (err: Error | null, out: { stdout: string; stderr: string }) => void) => {
    // Simulate successful processing: write a placeholder to the --output path.
    const outIdx = args.indexOf('--output');
    if (outIdx >= 0) {
      const out = args[outIdx + 1];
      try {
        fs.writeFileSync(out, 'RIFFfake');
      } catch {
        /* ignore */
      }
    }
    cb(null, { stdout: '', stderr: '' });
  }) as unknown as ExecFileMock,
}));

describe('process_audio tool', () => {
  let tmpInput: string;

  beforeEach(() => {
    jest.clearAllMocks();
    tmpInput = path.join(os.tmpdir(), `process-audio-test-${Date.now()}.wav`);
    fs.writeFileSync(tmpInput, 'RIFFfake');
    // Default: probe succeeds with sane sample rate. Individual tests
    // override to test failure paths.
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: {
        bpm: 120,
        durationSeconds: 8,
        sampleRate: 44100,
        channels: 2,
      },
    });
  });

  afterEach(() => {
    try {
      fs.unlinkSync(tmpInput);
    } catch {
      /* ignore */
    }
  });

  it('rejects missing inputPath', async () => {
    const r = await process_audio.handler({ operations: [{ tool: 'normalize' }] });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Missing inputPath/);
    expect(r.suggestion).toMatch(/export_audio/);
  });

  it('rejects non-existent inputPath', async () => {
    const r = await process_audio.handler({
      inputPath: '/nonexistent/path/to/file.wav',
      operations: [{ tool: 'normalize' }],
    });
    expect(r.success).toBe(false);
    expect(r.error).toBe('FILE_NOT_FOUND');
  });

  it('rejects empty operations array', async () => {
    const r = await process_audio.handler({ inputPath: tmpInput, operations: [] });
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Missing operations/);
  });

  it('applies a single normalize op and returns outputPath', async () => {
    const r = await process_audio.handler({
      inputPath: tmpInput,
      operations: [{ tool: 'normalize' }],
    });
    expect(r.success).toBe(true);
    expect(r.changes?.opsApplied).toEqual(['normalize']);
    expect(typeof r.changes?.outputPath).toBe('string');
  });

  it('supports seconds-based trim by probing sample rate', async () => {
    const r = await process_audio.handler({
      inputPath: tmpInput,
      operations: [{ tool: 'trim', params: { start: 0.5, end: 4 } }],
    });
    expect(r.success).toBe(true);
    expect(r.changes?.opsApplied).toEqual(['trim']);
    expect(mockExtractAudioFeatures).toHaveBeenCalledWith(tmpInput);
  });

  it('rejects trim with end <= start', async () => {
    const r = await process_audio.handler({
      inputPath: tmpInput,
      operations: [{ tool: 'trim', params: { start: 2, end: 1 } }],
    });
    expect(r.success).toBe(false);
    expect(r.error).toBe('INVALID_TRIM_RANGE');
  });

  it('returns TRIM_PROBE_FAILED when extractAudioFeatures errors', async () => {
    mockExtractAudioFeatures.mockResolvedValueOnce({
      success: false,
      error: 'unsupported format',
    });
    const r = await process_audio.handler({
      inputPath: tmpInput,
      operations: [{ tool: 'trim', params: { start: 0, end: 4 } }],
    });
    expect(r.success).toBe(false);
    expect(r.error).toBe('TRIM_PROBE_FAILED');
  });

  it('chains multiple ops, final outputPath is the last step', async () => {
    const r = await process_audio.handler({
      inputPath: tmpInput,
      operations: [
        { tool: 'normalize' },
        { tool: 'pitch-shift', params: { semitones: -12 } },
        { tool: 'limit' },
      ],
    });
    expect(r.success).toBe(true);
    expect(r.changes?.opsApplied).toEqual(['normalize', 'pitch-shift', 'limit']);
    expect(String(r.changes?.outputPath)).toMatch(/step-2-limit\.wav$/);
  });

  describe('compress (D-868: the bundled ffmpeg acompressor, not sas-audio-tool)', () => {
    beforeEach(() => {
      mockRunFfmpegCompress.mockImplementation(async (_in: string, out: string) => {
        fs.writeFileSync(out, 'RIFFfake');
      });
    });

    it('runs ffmpeg with the op params and never spawns sas-audio-tool for it', async () => {
      const { execFile } = jest.requireMock('child_process') as { execFile: jest.Mock };
      const r = await process_audio.handler({
        inputPath: tmpInput,
        operations: [{ tool: 'compress', params: { threshold: -18, ratio: 3 } }, { tool: 'limit' }],
      });
      expect(r.success).toBe(true);
      expect(r.changes?.opsApplied).toEqual(['compress', 'limit']);
      expect(mockRunFfmpegCompress).toHaveBeenCalledTimes(1);
      const [input, output, params] = mockRunFfmpegCompress.mock.calls[0] as [string, string, unknown];
      expect(input).toBe(tmpInput);
      expect(output).toMatch(/step-0-compress\.wav$/);
      expect(params).toEqual({ threshold: -18, ratio: 3 });
      // Only the limit step reached the audio tool, and it read compress's output.
      expect(execFile).toHaveBeenCalledTimes(1);
      const args = execFile.mock.calls[0][1] as string[];
      expect(args[0]).toBe('limit');
      expect(args[args.indexOf('--input') + 1]).toBe(output);
    });

    it('compress without params passes {} (the module applies the defaults)', async () => {
      const r = await process_audio.handler({ inputPath: tmpInput, operations: [{ tool: 'compress' }] });
      expect(r.success).toBe(true);
      expect(mockRunFfmpegCompress.mock.calls[0][2]).toEqual({});
    });

    it('a missing ffmpeg is a typed failure naming the fix', async () => {
      const { FfmpegError } = jest.requireActual('../../services/ffmpeg-compress') as typeof import('../../services/ffmpeg-compress');
      const { FFMPEG_MISSING_MESSAGE } = jest.requireActual('../../services/ffmpeg-compress') as typeof import('../../services/ffmpeg-compress');
      mockRunFfmpegCompress.mockRejectedValue(new FfmpegError('FFMPEG_MISSING', FFMPEG_MISSING_MESSAGE));
      const r = await process_audio.handler({ inputPath: tmpInput, operations: [{ tool: 'compress' }] });
      expect(r.success).toBe(false);
      // #579 (D-872): the stable code, and the user's reason + remedy in both the message and the suggestion (D-499)
      expect(r.error).toBe('FFMPEG_MISSING');
      expect(r.message).toContain(FFMPEG_MISSING_MESSAGE);
      expect(r.suggestion).toContain(FFMPEG_MISSING_MESSAGE);
      expect(r.suggestion).toMatch(/^Tell the user: Compress needs ffmpeg/);
      expect(r.suggestion).toContain('https://signalsandsorcery.com/system-requirements/');
    });

    it('out-of-range params come back as INVALID_PARAM with the ranges', async () => {
      mockRunFfmpegCompress.mockImplementation(jest.requireActual('../../services/ffmpeg-compress').runFfmpegCompress);
      const r = await process_audio.handler({ inputPath: tmpInput, operations: [{ tool: 'compress', params: { ratio: 99 } }] });
      expect(r.success).toBe(false);
      expect(r.error).toBe('INVALID_PARAM');
      expect(r.suggestion).toMatch(/\[-60, 0\].*\[1, 20\]/);
    });
  });

  describe('eq', () => {
    const steps = () => (jest.requireMock('child_process') as { execFile: jest.Mock }).execFile.mock.calls.map(([, args]) => args as string[]);
    it('applies every band that is asked for, one after the other', async () => {
      const r = await process_audio.handler({ inputPath: tmpInput, operations: [{ tool: 'eq', params: { low_gain: 3, mid_gain: -4, high_gain: 2 } }, { tool: 'normalize' }] });
      expect(r).toMatchObject({ success: true, changes: { opsApplied: ['eq', 'normalize'] } });
      expect(steps().map((args) => [args[0], ...args.slice(5)])).toEqual([
        ['eq', '--freq', '120', '--gain-db', '3'], ['eq', '--freq', '1000', '--gain-db', '-4'], ['eq', '--freq', '8000', '--gain-db', '2'], ['normalize'],
      ]);
      steps().slice(1).forEach((args, n) => expect(args[2]).toBe(steps()[n]![4])); // each reads what the one before wrote
    });
    it('without a gain it is refused, not done silently', async () => {
      const r = await process_audio.handler({ inputPath: tmpInput, operations: [{ tool: 'eq', params: { freq: 200, gain: 6 } }] });
      expect(r).toMatchObject({ success: false, error: 'INVALID_PARAM' });
      expect(r.suggestion).toContain('low_gain');
      expect(steps()).toEqual([]);
    });
  });
});
