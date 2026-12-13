/**
 * S-389 — measureLoudnessDetailed: the full `sas-audio-tool loudness` reply, null-honest. The tool
 * prints a non-finite value (silent input: -inf LUFS / peaks) as JSON null; this variant keeps it null, and
 * measureLoudness (fixed, mgmt S-389 follow-up) reads it as -Infinity — never 0. The spawn is mocked (no binary).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('electron-store', () =>
  jest.fn().mockImplementation(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() }))
);
jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => '/tmp/s389-home'),
    get isPackaged() {
      return false;
    },
  },
}));

const spawnReply = { stdout: '', stderr: '', exitCode: 0 as number | null };
jest.mock('child_process', () => ({
  spawn: jest.fn(() => {
    const { EventEmitter } = require('events') as typeof import('events');
    const proc = new EventEmitter() as import('events').EventEmitter & { stdout: import('events').EventEmitter; stderr: import('events').EventEmitter };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    setTimeout(() => {
      if (spawnReply.stdout) proc.stdout.emit('data', Buffer.from(spawnReply.stdout));
      if (spawnReply.stderr) proc.stderr.emit('data', Buffer.from(spawnReply.stderr));
      proc.emit('close', spawnReply.exitCode, null);
    }, 1);
    return proc;
  }),
}));

import { spawn } from 'child_process';
import { measureLoudness, measureLoudnessDetailed } from '../audio-feature-service';
import { AudioToolInstallerService } from '../audio-tool-installer';

let dir: string;
let binary: string;
let input: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's389-loudness-'));
  binary = path.join(dir, 'sas-audio-tool');
  input = path.join(dir, 'in.wav');
  fs.writeFileSync(binary, 'mock');
  fs.writeFileSync(input, 'mock');
  jest.spyOn(AudioToolInstallerService, 'getBinaryPath').mockReturnValue(binary);
  spawnReply.stdout = '';
  spawnReply.stderr = '';
  spawnReply.exitCode = 0;
  (spawn as unknown as jest.Mock).mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('measureLoudnessDetailed', () => {
  it('reads lufs, sample peak, true peak and LRA from the loudness subcommand', async () => {
    spawnReply.stdout = JSON.stringify({
      type: 'loudness',
      success: true,
      lufs: -14.2,
      peak_db: -1.1,
      peak_linear: 0.881,
      true_peak_dbtp: -0.8,
      true_peak_linear: 0.912,
      lra: 5.3,
      plr_db: 13.4,
    });
    const r = await measureLoudnessDetailed(input);
    expect(r).toEqual({ success: true, measurement: { lufs: -14.2, peakDb: -1.1, truePeakDbtp: -0.8, lra: 5.3 } });
    expect((spawn as unknown as jest.Mock).mock.calls[0][1]).toEqual(['loudness', '--input', input]);
  });

  it('silent input: the tool prints null for -inf — kept null here; measureLoudness reads -Infinity, never 0', async () => {
    spawnReply.stdout = JSON.stringify({
      type: 'loudness',
      success: true,
      lufs: null,
      peak_db: null,
      peak_linear: 0,
      true_peak_dbtp: null,
      true_peak_linear: 0,
      lra: null,
      plr_db: null,
    });
    expect(await measureLoudnessDetailed(input)).toEqual({
      success: true,
      measurement: { lufs: null, peakDb: null, truePeakDbtp: null, lra: null },
    });
    // mgmt's S-389 follow-up: the wrapper behind sas_audition / sas_analyze_audio no longer reads silence as 0 LUFS —
    // it reads the documented -Infinity (null in JSON), and a silent peak is not a 0 dB "clipping" peak.
    const m = (await measureLoudness(input)).measurement;
    expect(m?.lufs).toBe(Number.NEGATIVE_INFINITY);
    expect(m?.peakDb).toBe(Number.NEGATIVE_INFINITY);
    expect(m?.peakLinear).toBe(0);
    expect(JSON.parse(JSON.stringify(m))).toEqual({ lufs: null, peakDb: null, peakLinear: 0 });
  });

  it('a tool error is a failed result', async () => {
    spawnReply.exitCode = 1;
    spawnReply.stderr = JSON.stringify({ type: 'error', code: 'AUDIO_FILE_ERROR', message: 'not a WAV' });
    expect(await measureLoudnessDetailed(input)).toEqual({ success: false, error: 'not a WAV' });
  });
});
