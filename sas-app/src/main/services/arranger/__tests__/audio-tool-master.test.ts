/**
 * @jest-environment node
 *
 * `sas-audio-tool master` / `convert` runner (S-062):
 *  - against a fake tool (a node script): the exact argv (32f → dither none),
 *    report parsing (snake_case → typed, nulls kept), error envelopes,
 *    UNKNOWN_COMMAND explained (an old installed tool), cancel;
 *  - against the REAL staged binary when it has `master`: a program masters to
 *    within ±0.5 LU of −14 LUFS with TP ≤ −1 dBTP (re-measured by `loudness`).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getNativeBinaryArchDir, withExecutableExtension } from '../../../../shared/paths';
import { AudioToolError, RESAMPLER, masterMix, resampleFloat, runAudioTool, type AudioToolCommand } from '../audio-tool-master';
import { makeWavBuffer } from '../../__tests__/wav-fixture';
import { openWav } from '../wav-stream';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-tool-master-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A fake sas-audio-tool: logs its argv, answers per FAKE_MODE. */
function fakeTool(mode: 'ok' | 'error' | 'unknown' | 'sleep' | 'noquality'): AudioToolCommand {
  const script = path.join(dir, 'fake-tool.js');
  const log = path.join(dir, 'argv.json');
  fs.writeFileSync(
    script,
    `const fs = require('fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(args));
const mode = ${JSON.stringify(mode)};
if (mode === 'sleep') { setTimeout(() => {}, 60000); return; }
if (mode === 'unknown') { process.stderr.write(JSON.stringify({ type: 'error', code: 'UNKNOWN_COMMAND', message: 'Unknown command', severity: 'fatal' }) + '\\n'); process.exit(2); }
if (mode === 'noquality' && args.includes('--quality')) { process.stderr.write(JSON.stringify({ type: 'error', code: 'UNKNOWN_FLAG', message: 'Unknown flag: --quality', severity: 'fatal' }) + '\\n'); process.exit(2); }
if (mode === 'error') { process.stderr.write(JSON.stringify({ type: 'error', code: 'SILENT_INPUT', message: 'input is silent', severity: 'fatal' }) + '\\n'); process.exit(1); }
if (args[0] === 'convert') { process.stdout.write(JSON.stringify({ type: 'convert', success: true }) + '\\n'); process.exit(0); }
process.stdout.write('progress noise\\n' + JSON.stringify({
  type: 'master', success: true, elapsed_ms: 1234,
  input: { path: 'in.wav', integrated_lufs: -20.5, lra: null, true_peak_dbtp: -3.1, sample_peak_dbfs: -3.4, plr_db: 17.4, duration_s: 12.345, sample_rate: 48000, channels: 2, bit_depth: 32, sample_format: 'float' },
  output: { path: 'out.wav', integrated_lufs: -14.02, lra: 5.1, true_peak_dbtp: -1.05, sample_peak_dbfs: -1.2, plr_db: 12.97, duration_s: 12.345, sample_rate: 48000, channels: 2, bit_depth: 24, sample_format: 'pcm' },
  applied: { target_lufs: -14, ceiling_dbtp: -1, pre_gain_db: 6.5, iterations: 2, search_evaluations: 9, true_peak_retries: 0, trim_db: 0, max_gain_reduction_db: 3.2, mean_gain_reduction_db: 0.4, limiting_time_pct: 12.5, lookahead_ms: 5, hold_ms: 10, release_mode: 'auto', release_ms: 80, oversampling: 4, dither: 'tpdf', seed: 0 },
  warnings: [{ code: 'TRUE_PEAK_TRIM', message: 'trimmed' }]
}) + '\\n');
`
  );
  return { command: process.execPath, prefixArgs: [script] };
}

const argv = (): string[] => JSON.parse(fs.readFileSync(path.join(dir, 'argv.json'), 'utf8')) as string[];

describe('against a fake tool', () => {
  it('passes the spec argv (24-bit TPDF) and parses the report', async () => {
    const report = await masterMix(fakeTool('ok'), { input: '/in.wav', output: '/out.wav', targetLufs: -14, ceilingDbtp: -1, bitDepth: 24 });
    expect(argv()).toEqual(['master', '--in', '/in.wav', '--out', '/out.wav', '--target-lufs', '-14', '--ceiling-dbtp', '-1', '--bit-depth', '24', '--dither', 'tpdf', '--seed', '0']);
    expect(report).toMatchObject({
      elapsedMs: 1234,
      input: { integratedLufs: -20.5, lra: null, truePeakDbtp: -3.1, plrDb: 17.4, sampleFormat: 'float' },
      output: { integratedLufs: -14.02, truePeakDbtp: -1.05, bitDepth: 24, sampleFormat: 'pcm' },
      applied: { targetLufs: -14, ceilingDbtp: -1, maxGainReductionDb: 3.2, meanGainReductionDb: 0.4, dither: 'tpdf', oversampling: 4 },
      warnings: [{ code: 'TRUE_PEAK_TRIM', message: 'trimmed' }],
    });
  });

  it('32-bit float masters without dither; convert passes the rate and float output', async () => {
    await masterMix(fakeTool('ok'), { input: 'a', output: 'b', targetLufs: -9, ceilingDbtp: -1, bitDepth: 32, seed: 7 });
    expect(argv().slice(9)).toEqual(['--bit-depth', '32f', '--dither', 'none', '--seed', '7']);
    await resampleFloat(fakeTool('ok'), 'in.wav', 'out.wav', 44100);
    expect(argv()).toEqual(['convert', '--input', 'in.wav', '--output', 'out.wav', '--sample-rate', '44100', '--bit-depth', '32', '--quality', 'best']);
    // T4: the label names the shipped (Rust) converter, never the retired one.
    expect(RESAMPLER).toMatchObject({ library: 'sas-native-tools', converter: 'KAISER_SINC_BEST' });
    expect(JSON.stringify(RESAMPLER)).not.toMatch(/libsamplerate|SRC_SINC/);
  });

  it('a tool without best-quality resampling is refused, never downgraded', async () => {
    await expect(resampleFloat(fakeTool('noquality'), 'in.wav', 'out.wav', 44100)).rejects.toMatchObject({
      code: 'RESAMPLER_UNAVAILABLE',
      message: expect.stringMatching(/best quality/),
    });
  });

  it('an error envelope becomes a typed error; UNKNOWN_COMMAND says to restart S&S', async () => {
    await expect(masterMix(fakeTool('error'), { input: 'a', output: 'b', targetLufs: -14, ceilingDbtp: -1, bitDepth: 24 })).rejects.toMatchObject({
      code: 'SILENT_INPUT',
      message: 'input is silent',
    });
    const old = masterMix(fakeTool('unknown'), { input: 'a', output: 'b', targetLufs: -14, ceilingDbtp: -1, bitDepth: 24 });
    await expect(old).rejects.toBeInstanceOf(AudioToolError);
    await expect(old).rejects.toMatchObject({ code: 'UNKNOWN_COMMAND', message: expect.stringContaining('restart S&S') });
  });

  it('cancel kills the tool', async () => {
    const controller = new AbortController();
    const run = runAudioTool(fakeTool('sleep'), ['master'], { timeoutMs: 30_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(run).resolves.toMatchObject({ aborted: true });
  });
});

// ── The real binary (skipped when it isn't staged or predates `master`) ──
const BINARY = path.resolve(__dirname, '../../../../../resources/audio-tool', getNativeBinaryArchDir(), withExecutableExtension('sas-audio-tool'));
const hasMaster = ((): boolean => {
  if (!fs.existsSync(BINARY)) return false;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { spawnSync } = require('child_process') as typeof import('child_process');
  const probe = spawnSync(BINARY, ['master'], { encoding: 'utf8', timeout: 10_000 });
  return !`${probe.stderr}${probe.stdout}`.includes('UNKNOWN_COMMAND');
})();

/** The staged tool knows `convert --quality best` (S-086). */
const hasBestResampler = ((): boolean => {
  if (!fs.existsSync(BINARY)) return false;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { spawnSync } = require('child_process') as typeof import('child_process');
  const probe = spawnSync(BINARY, ['convert', '--input', '/nonexistent.wav', '--output', '/nonexistent-out.wav', '--quality', 'best'], { encoding: 'utf8', timeout: 10_000 });
  return !`${probe.stderr}${probe.stdout}`.includes('UNKNOWN_FLAG');
})();

(hasMaster && hasBestResampler ? it : it.skip)(
  'a delivery rate ≠ the device rate: SINC_BEST 48 k → 44.1 k, then the master — frames = round(N·r), −14 LUFS ±0.5, TP ≤ −1 dBTP',
  async () => {
    const input = path.join(dir, 'mix-48k.wav');
    fs.writeFileSync(
      input,
      makeWavBuffer({
        sampleRate: 48000,
        channels: 2,
        bits: 24,
        segments: [
          { durationSec: 3, amp: 0.25, freq: 110 },
          { durationSec: 3, amp: 0.55, freq: 330 },
          { durationSec: 2, amp: 0.4, freq: 880 },
        ],
      })
    );
    const n = openWav(input).frames;
    const tool: AudioToolCommand = { command: BINARY };
    const resampled = path.join(dir, 'mix-44k.wav');
    await resampleFloat(tool, input, resampled, 44100);
    const mid = openWav(resampled);
    expect(mid).toMatchObject({ sampleRate: 44100, float: true, channels: 2 });
    expect(mid.frames).toBe(Math.round((n * 44100) / 48000));

    const output = path.join(dir, 'master-44k.wav');
    const report = await masterMix(tool, { input: resampled, output, targetLufs: -14, ceilingDbtp: -1, bitDepth: 24 });
    expect(report.output.sampleRate).toBe(44100);
    expect(Math.abs((report.output.integratedLufs ?? 0) + 14)).toBeLessThanOrEqual(0.5);
    expect(report.output.truePeakDbtp ?? 0).toBeLessThanOrEqual(-1);
    const master = openWav(output);
    expect(master).toMatchObject({ sampleRate: 44100, bitsPerSample: 24, frames: mid.frames });
  }
);

(hasMaster ? describe : describe.skip)('against the staged sas-audio-tool', () => {
  it('masters a program to −14 LUFS ±0.5 LU with the true peak at or under −1 dBTP (re-measured)', async () => {
    const input = path.join(dir, 'program.wav');
    fs.writeFileSync(
      input,
      makeWavBuffer({
        sampleRate: 48000,
        channels: 2,
        bits: 24,
        segments: [
          { durationSec: 3, amp: 0.2, freq: 110 },
          { durationSec: 3, amp: 0.6, freq: 220 },
          { durationSec: 2, amp: 0.35, freq: 440 },
        ],
      })
    );
    const output = path.join(dir, 'master.wav');
    const tool: AudioToolCommand = { command: BINARY };
    const report = await masterMix(tool, { input, output, targetLufs: -14, ceilingDbtp: -1, bitDepth: 24 });
    expect(Math.abs((report.output.integratedLufs ?? 0) + 14)).toBeLessThanOrEqual(0.5);
    expect(report.output.truePeakDbtp ?? 0).toBeLessThanOrEqual(-1);
    expect(report.output.bitDepth).toBe(24);

    const measured = await runAudioTool(tool, ['loudness', '--input', output], { timeoutMs: 30_000 });
    const m = JSON.parse(measured.stdout.trim().split('\n').pop() as string) as { lufs: number; true_peak_dbtp: number };
    expect(Math.abs(m.lufs + 14)).toBeLessThanOrEqual(0.5);
    expect(m.true_peak_dbtp).toBeLessThanOrEqual(-1);
  });
});
