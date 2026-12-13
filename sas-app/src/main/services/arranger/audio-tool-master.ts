/**
 * `sas-audio-tool master` / `convert` for arrangement exports (S-062, J2).
 * Spec: sas-app-mgmt/docs/programs/local-arranger-s058-master-cli.md.
 *
 *   master  --in <mix> --out <master> --target-lufs T --ceiling-dbtp C
 *           --bit-depth 24|16|32f [--dither tpdf|none] [--seed N]
 *           → ONE JSON line on stdout (the report); errors: a JSON envelope on
 *             stderr, exit 1 (the Rust tool, T4: every failure exits 1; any
 *             non-zero exit is a failure here, no code is special-cased).
 *   convert --input <in> --output <out> --sample-rate N --bit-depth 32 --quality best
 *           → the tool's Kaiser-windowed sinc (RESAMPLER below).
 *
 * `master` never resamples; a delivery rate other than the device rate is a
 * `convert` of the 32f Mix BEFORE mastering, so the true-peak limiter sees
 * the final-rate signal.
 */
import { spawn } from 'child_process';

/** How to launch the tool: the binary, or (tests) node + a script. */
export interface AudioToolCommand {
  command: string;
  prefixArgs?: string[];
  spawn?: typeof spawn;
}

export interface ToolRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export function runAudioTool(tool: AudioToolCommand, args: string[], opts: { timeoutMs: number; signal?: AbortSignal }): Promise<ToolRun> {
  return new Promise<ToolRun>((resolve) => {
    const env = { ...process.env };
    delete env.PYTHONPATH;
    delete env.PYTHONHOME;
    const child = (tool.spawn ?? spawn)(tool.command, [...(tool.prefixArgs ?? []), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs);
    const onAbort = (): void => {
      aborted = true;
      child.kill('SIGKILL');
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err: Error) => {
      stderr += JSON.stringify({ type: 'error', code: 'SPAWN_FAILED', message: err.message });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout, stderr, timedOut, aborted });
    });
  });
}

export function lastJsonLine(text: string): Record<string, unknown> | null {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed: unknown = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
    } catch {
      // not JSON
    }
  }
  return null;
}

export class AudioToolError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'AudioToolError';
  }
}

/** A failed run as a typed error (the tool's envelope code when it sent one). */
export function failure(run: ToolRun, what: string): AudioToolError {
  if (run.aborted) return new AudioToolError('CANCELLED', `${what} was cancelled.`);
  if (run.timedOut) return new AudioToolError('TIMEOUT', `${what} timed out.`);
  const env = lastJsonLine(run.stderr) ?? lastJsonLine(run.stdout);
  const code = typeof env?.code === 'string' ? env.code : `EXIT_${run.code ?? 'SIGNAL'}`;
  const message = typeof env?.message === 'string' ? env.message : run.stderr.trim() || `${what} failed.`;
  if (code === 'UNKNOWN_COMMAND') {
    return new AudioToolError(code, `This sas-audio-tool has no '${what}' command — restart S&S so it installs the current audio tool.`);
  }
  return new AudioToolError(code, message);
}

export interface LoudnessSide {
  path: string;
  integratedLufs: number | null;
  lra: number | null;
  truePeakDbtp: number | null;
  samplePeakDbfs: number | null;
  plrDb: number | null;
  durationS: number;
  sampleRate: number;
  channels: number;
  bitDepth: number;
  sampleFormat: 'pcm' | 'float';
}

export interface MasterReport {
  elapsedMs: number;
  input: LoudnessSide;
  output: LoudnessSide;
  applied: {
    targetLufs: number;
    ceilingDbtp: number;
    preGainDb: number | null;
    trimDb: number | null;
    maxGainReductionDb: number | null;
    meanGainReductionDb: number | null;
    limitingTimePct: number | null;
    iterations: number;
    oversampling: number;
    dither: 'tpdf' | 'none';
    seed: number;
    releaseMode: string;
    releaseMs: number | null;
    lookaheadMs: number | null;
  };
  warnings: Array<{ code: string; message: string }>;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function side(raw: unknown): LoudnessSide {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    path: typeof r.path === 'string' ? r.path : '',
    integratedLufs: num(r.integrated_lufs),
    lra: num(r.lra),
    truePeakDbtp: num(r.true_peak_dbtp),
    samplePeakDbfs: num(r.sample_peak_dbfs),
    plrDb: num(r.plr_db),
    durationS: num(r.duration_s) ?? 0,
    sampleRate: num(r.sample_rate) ?? 0,
    channels: num(r.channels) ?? 0,
    bitDepth: num(r.bit_depth) ?? 0,
    sampleFormat: r.sample_format === 'float' ? 'float' : 'pcm',
  };
}

/** The master report (spec field names → camelCase); throws on a malformed one. */
export function parseMasterReport(raw: Record<string, unknown>): MasterReport {
  if (raw.type !== 'master' || raw.success !== true) throw new AudioToolError('BAD_REPORT', 'sas-audio-tool master returned no report.');
  const a = (raw.applied && typeof raw.applied === 'object' ? raw.applied : {}) as Record<string, unknown>;
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings
        .filter((w): w is Record<string, unknown> => !!w && typeof w === 'object')
        .map((w) => ({ code: String(w.code ?? ''), message: String(w.message ?? '') }))
    : [];
  return {
    elapsedMs: num(raw.elapsed_ms) ?? 0,
    input: side(raw.input),
    output: side(raw.output),
    applied: {
      targetLufs: num(a.target_lufs) ?? 0,
      ceilingDbtp: num(a.ceiling_dbtp) ?? 0,
      preGainDb: num(a.pre_gain_db),
      trimDb: num(a.trim_db),
      maxGainReductionDb: num(a.max_gain_reduction_db),
      meanGainReductionDb: num(a.mean_gain_reduction_db),
      limitingTimePct: num(a.limiting_time_pct),
      iterations: num(a.iterations) ?? 0,
      oversampling: num(a.oversampling) ?? 0,
      dither: a.dither === 'tpdf' ? 'tpdf' : 'none',
      seed: num(a.seed) ?? 0,
      releaseMode: typeof a.release_mode === 'string' ? a.release_mode : 'auto',
      releaseMs: num(a.release_ms),
      lookaheadMs: num(a.lookahead_ms),
    },
    warnings,
  };
}

export interface MasterArgs {
  input: string;
  output: string;
  targetLufs: number;
  ceilingDbtp: number;
  bitDepth: 16 | 24 | 32;
  seed?: number;
}

/** Master timeout: minutes of audio take seconds of CPU; allow slow machines. */
const MASTER_TIMEOUT_MS = 10 * 60_000;
const CONVERT_TIMEOUT_MS = 10 * 60_000;

export async function masterMix(tool: AudioToolCommand, args: MasterArgs, signal?: AbortSignal): Promise<MasterReport> {
  const run = await runAudioTool(
    tool,
    [
      'master',
      '--in', args.input,
      '--out', args.output,
      '--target-lufs', String(args.targetLufs),
      '--ceiling-dbtp', String(args.ceilingDbtp),
      '--bit-depth', args.bitDepth === 32 ? '32f' : String(args.bitDepth),
      '--dither', args.bitDepth === 32 ? 'none' : 'tpdf',
      '--seed', String(args.seed ?? 0),
    ],
    { timeoutMs: MASTER_TIMEOUT_MS, signal }
  );
  if (run.code !== 0) throw failure(run, 'master');
  const report = lastJsonLine(run.stdout);
  if (!report) throw new AudioToolError('BAD_REPORT', 'sas-audio-tool master returned no report.');
  return parseMasterReport(report);
}

/**
 * The delivery-rate resampler `convert --quality best` runs, reported with the master. Since T4 the shipped tool is the
 * Rust build of sas-native-tools: a Kaiser-windowed sinc (140 dB stopband, flat to 0.93 of the lower Nyquist).
 * Measured (T4, 997 Hz at 48 → 44.1 kHz): conversion error about −151 dB. Offline, so its cost is moot.
 * A tool without `--quality best` is refused, never silently downgraded to a lower-quality converter.
 */
export const RESAMPLER = { library: 'sas-native-tools', converter: 'KAISER_SINC_BEST', description: 'Kaiser-windowed sinc: flat to 20.5 kHz at 44.1 kHz, 140 dB stopband; conversion error about −150 dB' };

/** Resample a 32f WAV (float out). */
export async function resampleFloat(tool: AudioToolCommand, input: string, output: string, sampleRate: number, signal?: AbortSignal): Promise<void> {
  const run = await runAudioTool(
    tool,
    ['convert', '--input', input, '--output', output, '--sample-rate', String(Math.round(sampleRate)), '--bit-depth', '32', '--quality', 'best'],
    { timeoutMs: CONVERT_TIMEOUT_MS, signal }
  );
  if (run.code !== 0) {
    const err = failure(run, 'convert');
    if (err.code === 'UNKNOWN_FLAG' || err.code === 'INVALID_QUALITY') {
      throw new AudioToolError(
        'RESAMPLER_UNAVAILABLE',
        "This sas-audio-tool can't resample at best quality — export at the device rate, or restart S&S once an audio tool with best-quality resampling is installed."
      );
    }
    throw err;
  }
}
