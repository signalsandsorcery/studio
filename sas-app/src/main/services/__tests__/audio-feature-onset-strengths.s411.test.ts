/**
 * @jest-environment node
 *
 * S-411: `extractOnsets` passes the onset tool's `strengths` through (the S-412 field) only when it lines up with
 * `onsets` one to one; today's binary sends none and the detection is unchanged.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { EventEmitter } from 'events';

const mockStdout = { line: '' };
jest.mock('child_process', () => ({
  spawn: jest.fn(() => {
    const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    setImmediate(() => {
      proc.stdout.emit('data', Buffer.from(mockStdout.line));
      proc.emit('close', 0, null);
    });
    return proc;
  }),
}));
jest.mock('fs', () => ({ ...jest.requireActual<typeof import('fs')>('fs'), existsSync: jest.fn(() => true) }));
jest.mock('../audio-tool-installer', () => ({ AudioToolInstallerService: { getBinaryPath: (): string => '/bin/sas-audio-tool' } }));

import { extractOnsets } from '../audio-feature-service';

const base = { type: 'onset', success: true, count: 2, duration_seconds: 1, sample_rate: 48000, channels: 2, threshold: 1.5, min_interval_ms: 30 };

describe('extractOnsets strengths passthrough (S-411 / S-412)', () => {
  beforeEach(() => {
    mockStdout.line = '';
  });

  it("today's binary (no strengths): the detection has no strengths field", async () => {
    mockStdout.line = JSON.stringify({ ...base, onsets: [0.1, 0.5] });
    const r = await extractOnsets('/x.wav');
    expect(r.detection?.onsets).toEqual([0.1, 0.5]);
    expect(r.detection && 'strengths' in r.detection).toBe(false);
  });

  it('a parallel strengths array is passed through', async () => {
    mockStdout.line = JSON.stringify({ ...base, onsets: [0.1, 0.5], strengths: [3.5, 1.25] });
    expect((await extractOnsets('/x.wav')).detection?.strengths).toEqual([3.5, 1.25]);
  });

  it('a misaligned or non-numeric strengths array is dropped, never guessed into place', async () => {
    for (const strengths of [[1], [1, 'x'], [1, null], 'nope']) {
      mockStdout.line = JSON.stringify({ ...base, onsets: [0.1, 0.5], strengths });
      expect((await extractOnsets('/x.wav')).detection?.strengths).toBeUndefined();
    }
    mockStdout.line = JSON.stringify({ ...base, onsets: [0.1, 'bad', 0.5], strengths: [1, 2, 3] });
    expect((await extractOnsets('/x.wav')).detection?.strengths).toBeUndefined();
  });
});
