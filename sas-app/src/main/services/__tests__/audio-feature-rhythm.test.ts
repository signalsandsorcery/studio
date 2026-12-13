/**
 * analyzeRhythm (S-010): the `sas-audio-tool rhythm` wrapper the arranger
 * push uses. The subcommand is built by sas-engine (S2) from
 * sas-arranger/docs/plans/S-010-rf1-reference.py; until a binary has it, the
 * tool answers UNKNOWN_COMMAND and the push sends no features. Fixture JSON
 * only — the child process is mocked, no binary runs.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

import { analyzeRhythm, __resetRhythmSupportForTesting } from '../audio-feature-service';
import { AudioToolInstallerService } from '../audio-tool-installer';

jest.mock('electron-store', () =>
  jest.fn().mockImplementation(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() }))
);

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => '/tmp/test-home-rhythm'),
    get isPackaged(): boolean {
      return false;
    },
  },
}));

interface MockRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

const mockRun: MockRun = { stdout: '', stderr: '', exitCode: 0 };
const mockCalls: Array<{ binary: string; args: string[] }> = [];

jest.mock('child_process', () => ({
  spawn: jest.fn((binary: string, args: string[]) => {
    const { EventEmitter } = require('events');
    mockCalls.push({ binary, args });
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    setTimeout(() => {
      if (mockRun.stdout) proc.stdout.emit('data', Buffer.from(mockRun.stdout));
      if (mockRun.stderr) proc.stderr.emit('data', Buffer.from(mockRun.stderr));
      proc.emit('close', mockRun.exitCode, null);
    }, 5);
    return proc;
  }),
}));

const BIN = '/tmp/test-home-rhythm/bin/sas-audio-tool';
const WAV = '/tmp/test-home-rhythm/stems/beat.wav';
const GRID = { bpm: 124, qnPerBar: 4, bars: 8 };

/** `sas-audio-tool rhythm` success line (values from the reference over a real loop). */
const TOOL_OK = {
  type: 'rhythm',
  success: true,
  v: 'rf-1',
  low_share: 0.847, kick_downbeat: 1.0, kick_beats: 0.969, onset_density: 2.844,
  grid_16: 0.978, grid_8: 0.681, grid_beat: 0.341, regularity: 0.881, activity: 0.562,
  concentration: 0.111, downbeat_share: 0.034, tonal: 0.87, rms_dbfs: -15.0, crest_db: 15.0,
};

const UNKNOWN_COMMAND = JSON.stringify({
  code: 'UNKNOWN_COMMAND', message: 'Unknown command: rhythm', severity: 'fatal', type: 'error',
});

describe('analyzeRhythm', () => {
  beforeEach(() => {
    mockRun.stdout = '';
    mockRun.stderr = '';
    mockRun.exitCode = 0;
    mockCalls.length = 0;
    __resetRhythmSupportForTesting();
    fs.mkdirSync(path.dirname(BIN), { recursive: true });
    fs.writeFileSync(BIN, 'mock binary');
    fs.mkdirSync(path.dirname(WAV), { recursive: true });
    fs.writeFileSync(WAV, 'mock wav');
    jest.spyOn(AudioToolInstallerService, 'getBinaryPath').mockReturnValue(BIN);
  });

  afterEach(() => {
    fs.rmSync('/tmp/test-home-rhythm', { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('runs `rhythm --input <wav> --bpm --qn-per-bar --bars` and returns the output minus type/success', async () => {
    mockRun.stdout = `${JSON.stringify(TOOL_OK)}\n`;
    const result = await analyzeRhythm(WAV, GRID);
    expect(mockCalls).toHaveLength(1);
    expect(mockCalls[0].args).toEqual([
      'rhythm', '--input', WAV, '--bpm', '124', '--qn-per-bar', '4', '--bars', '8',
    ]);
    expect(result.success).toBe(true);
    const features = Object.fromEntries(
      Object.entries(TOOL_OK).filter(([k]: [string, unknown]): boolean => k !== 'type' && k !== 'success')
    );
    expect(result.features).toEqual(features);
    expect(result.unsupported).toBeUndefined();
  });

  it('keeps only v + the rf keys (unknown extra fields never reach the manifest)', async () => {
    mockRun.stdout = JSON.stringify({ ...TOOL_OK, bars: 8, debug_frames: 4096 });
    const result = await analyzeRhythm(WAV, GRID);
    expect(result.features && Object.keys(result.features).sort()).toEqual(
      Object.keys(TOOL_OK).filter((k: string): boolean => k !== 'type' && k !== 'success').sort()
    );
  });

  it('feature-detects a binary without the subcommand: unsupported, remembered per binary', async () => {
    mockRun.stderr = UNKNOWN_COMMAND;
    mockRun.exitCode = 2;
    const first = await analyzeRhythm(WAV, GRID);
    expect(first).toMatchObject({ success: false, unsupported: true });
    expect(first.features).toBeUndefined();

    // Same binary: no second spawn.
    const second = await analyzeRhythm(WAV, GRID);
    expect(second).toMatchObject({ success: false, unsupported: true });
    expect(mockCalls).toHaveLength(1);

    // A restaged binary (different bytes) is probed afresh — and may now know `rhythm`.
    fs.writeFileSync(BIN, 'mock binary, rebuilt with S2');
    mockRun.stderr = '';
    mockRun.exitCode = 0;
    mockRun.stdout = JSON.stringify(TOOL_OK);
    const third = await analyzeRhythm(WAV, GRID);
    expect(mockCalls).toHaveLength(2);
    expect(third.success).toBe(true);
  });

  it('INSUFFICIENT_SIGNAL (silence) fails that stem only — the next stem still spawns', async () => {
    mockRun.stderr = JSON.stringify({
      type: 'error', code: 'INSUFFICIENT_SIGNAL', message: 'silent input', severity: 'fatal',
    });
    mockRun.exitCode = 1;
    const result = await analyzeRhythm(WAV, GRID);
    expect(result).toMatchObject({ success: false, error: 'silent input' });
    expect(result.unsupported).toBeUndefined();
    await analyzeRhythm(WAV, GRID);
    expect(mockCalls).toHaveLength(2);
  });

  it('rejects an unknown feature version or an incomplete record', async () => {
    mockRun.stdout = JSON.stringify({ ...TOOL_OK, v: 'rf-2' });
    expect((await analyzeRhythm(WAV, GRID)).success).toBe(false);

    const partial: Record<string, unknown> = { ...TOOL_OK };
    delete partial.regularity;
    mockRun.stdout = JSON.stringify(partial);
    expect((await analyzeRhythm(WAV, GRID)).success).toBe(false);

    mockRun.stdout = JSON.stringify({ ...TOOL_OK, success: false });
    expect((await analyzeRhythm(WAV, GRID)).success).toBe(false);
  });

  it('fails cleanly when the binary or the stem is missing (no spawn)', async () => {
    fs.rmSync(WAV);
    expect((await analyzeRhythm(WAV, GRID)).success).toBe(false);
    fs.rmSync(BIN);
    expect((await analyzeRhythm(WAV, GRID)).success).toBe(false);
    expect(mockCalls).toHaveLength(0);
  });
});
