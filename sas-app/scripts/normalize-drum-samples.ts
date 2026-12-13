/**
 * Batch-normalize drum sample WAVs to -14 LUFS via the bundled sas-audio-tool.
 *
 * Reads from SRC (untouched), writes normalized copies to DEST. Skips if DEST
 * is non-empty to avoid mixing stale + fresh state — clear DEST first or pass
 * `--force` to overwrite.
 *
 * Usage:
 *   npx ts-node --transpile-only --compiler-options '{"module":"CommonJS"}' \
 *     scripts/normalize-drum-samples.ts
 *
 *   # Re-run, overwriting an existing DEST:
 *   npx ts-node ... scripts/normalize-drum-samples.ts -- --force
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';

const execFileAsync = promisify(execFile);

// Source dir comes from the environment — this is a maintainer batch tool,
// not part of any build (audit BLD-011).
const SRC = process.env.DRUM_SAMPLES_SRC ?? '';
if (!SRC) {
  console.error('DRUM_SAMPLES_SRC is not set. Point it at the directory of WAVs to normalize.');
  process.exit(2);
}
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEST = path.join(PROJECT_ROOT, 'resources', 'drum-samples');
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x86_64';
const BIN = path.join(PROJECT_ROOT, 'resources', 'audio-tool', ARCH, 'sas-audio-tool');

const CONCURRENCY = 8;
const PROGRESS_EVERY = 50;
const TARGET_LUFS = -14.0;
const SPOT_CHECK_COUNT = 10;
const SPOT_CHECK_TOLERANCE_LU = 0.5;
// Files at peak ceiling (≥ -0.5 dBFS) that fall short of target LUFS are
// peak-limited, not buggy: reaching -14 LUFS would require clipping, so the
// tool correctly clamps at 0 dB peak. Recognize that as a separate success.
const PEAK_CEILING_DB = -0.5;
const PER_FILE_TIMEOUT_MS = 30_000;

const FORCE = process.argv.includes('--force');

interface WavTask {
  rel: string;
  src: string;
  dest: string;
}

interface NormalizeResult {
  gain_db: number;
  mode: string;
  output: string;
  success: boolean;
  type: 'normalize';
}

interface LoudnessResult {
  // Null for clips too short for BS.1770 integrated measurement (~<400ms).
  // The tool intentionally returns lufs:null + peak_db so callers know
  // integrated LUFS isn't applicable; normalize falls back to 0 gain.
  lufs: number | null;
  peak_db: number;
  peak_linear: number;
  success: boolean;
  type: 'loudness';
}

interface FailureRecord {
  rel: string;
  message: string;
}

function* walkWavs(root: string, rel = ''): IterableIterator<string> {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const next = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      yield* walkWavs(root, next);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.wav')) {
      yield next;
    }
  }
}

async function runNormalize(task: WavTask): Promise<NormalizeResult> {
  const { stdout } = await execFileAsync(
    BIN,
    ['normalize', '--input', task.src, '--output', task.dest],
    { timeout: PER_FILE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as NormalizeResult;
  if (!parsed.success || parsed.type !== 'normalize') {
    throw new Error(`unexpected output: ${stdout.trim()}`);
  }
  return parsed;
}

async function runLoudness(file: string): Promise<LoudnessResult> {
  const { stdout } = await execFileAsync(BIN, ['loudness', '--input', file], {
    timeout: PER_FILE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
  });
  return JSON.parse(stdout) as LoudnessResult;
}

async function processInPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: concurrency }, async () => {
    for (let idx = cursor++; idx < items.length; idx = cursor++) {
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

function preflight(): void {
  if (!fs.existsSync(SRC)) {
    console.error(`ERROR: SRC does not exist: ${SRC}`);
    process.exit(2);
  }
  if (!fs.existsSync(BIN)) {
    console.error(`ERROR: sas-audio-tool binary missing: ${BIN}`);
    console.error("Run 'npm run build:native:tool' to stage it.");
    process.exit(2);
  }
  if (fs.existsSync(DEST)) {
    const entries = fs.readdirSync(DEST);
    if (entries.length > 0 && !FORCE) {
      console.error(`ERROR: DEST is non-empty: ${DEST}`);
      console.error('Clear it or pass --force to overwrite.');
      process.exit(2);
    }
    if (FORCE && entries.length > 0) {
      console.log(`--force: clearing ${entries.length} entries from ${DEST}`);
      fs.rmSync(DEST, { recursive: true, force: true });
    }
  }
  fs.mkdirSync(DEST, { recursive: true });
}

async function main(): Promise<void> {
  preflight();

  console.log(`SRC : ${SRC}`);
  console.log(`DEST: ${DEST}`);
  console.log(`BIN : ${BIN}`);

  const tasks: WavTask[] = [];
  for (const rel of walkWavs(SRC)) {
    tasks.push({ rel, src: path.join(SRC, rel), dest: path.join(DEST, rel) });
  }
  console.log(`Found ${tasks.length} WAV files to normalize.`);

  for (const dir of new Set(tasks.map((t) => path.dirname(t.dest)))) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const failures: FailureRecord[] = [];
  let done = 0;
  let totalGainAbs = 0;
  const t0 = Date.now();

  await processInPool(tasks, CONCURRENCY, async (task) => {
    try {
      const r = await runNormalize(task);
      totalGainAbs += Math.abs(r.gain_db);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failures.push({ rel: task.rel, message: msg });
    } finally {
      done++;
      if (done % PROGRESS_EVERY === 0 || done === tasks.length) {
        const pct = ((done / tasks.length) * 100).toFixed(1);
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`  ${done}/${tasks.length} (${pct}%) — ${elapsed}s — ${failures.length} failures so far`);
      }
    }
  });

  const elapsedTotal = ((Date.now() - t0) / 1000).toFixed(1);
  const succeeded = tasks.length - failures.length;
  console.log(`\nDone in ${elapsedTotal}s — ${succeeded} succeeded, ${failures.length} failed`);
  if (succeeded > 0) {
    console.log(`Average |gain_db| applied: ${(totalGainAbs / succeeded).toFixed(2)} dB`);
  }

  if (failures.length > 0) {
    console.error('\nFailures:');
    for (const f of failures.slice(0, 20)) {
      console.error(`  ${f.rel}: ${f.message}`);
    }
    if (failures.length > 20) {
      console.error(`  ... (${failures.length - 20} more)`);
    }
    process.exit(1);
  }

  console.log(`\nSpot-checking up to ${SPOT_CHECK_COUNT} measurable outputs against ${TARGET_LUFS} ± ${SPOT_CHECK_TOLERANCE_LU} LUFS...`);
  const shuffled = tasks.slice().sort(() => Math.random() - 0.5);
  const drifts: number[] = [];
  let skipped = 0;
  let peakLimited = 0;
  let onTarget = 0;
  let outliers = 0;
  for (const task of shuffled) {
    if (drifts.length >= SPOT_CHECK_COUNT) break;
    const r = await runLoudness(task.dest);
    if (r.lufs === null) {
      skipped++;
      continue;
    }
    const drift = r.lufs - TARGET_LUFS;
    drifts.push(drift);
    const withinTolerance = Math.abs(drift) <= SPOT_CHECK_TOLERANCE_LU;
    // Peak-limited: tool clamped at 0 dB to avoid clipping; landing below
    // -14 LUFS is the correct outcome for material that can't reach target
    // without distortion.
    const isPeakLimited = !withinTolerance && drift < 0 && r.peak_db >= PEAK_CEILING_DB;
    let flag: string;
    if (withinTolerance) {
      flag = '  ✓';
      onTarget++;
    } else if (isPeakLimited) {
      flag = '  ✓ peak-limited';
      peakLimited++;
    } else {
      flag = '  ⚠️ outlier';
      outliers++;
    }
    console.log(
      `${flag} ${task.rel}: ${r.lufs.toFixed(2)} LUFS (drift ${drift >= 0 ? '+' : ''}${drift.toFixed(2)}, peak ${r.peak_db.toFixed(1)} dB)`,
    );
  }
  if (skipped > 0) {
    console.log(`(skipped ${skipped} unmeasurable short clips — BS.1770 needs ≥~400ms; expected for tamborine / shaker / hit one-shots)`);
  }
  if (drifts.length === 0) {
    console.error('\n⚠️ Zero measurable outputs found in spot-check sample. Did normalize actually run?');
    process.exit(1);
  }
  if (outliers > 0) {
    console.error(`\n⚠️ ${outliers} outlier(s) — drift exceeds tolerance AND not peak-limited. Investigate.`);
    process.exit(1);
  }
  console.log(`\n✓ Spot-check OK: ${onTarget} on target (±${SPOT_CHECK_TOLERANCE_LU} LU), ${peakLimited} peak-limited (correct), 0 outliers.`);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
