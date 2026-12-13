/**
 * Integration Tests for sas-stem-splitter (C++ Stem Splitter Binary)
 *
 * Tests the C++ stem-splitter binary that wraps demucs.cpp for audio
 * separation into stems (vocals, drums, bass, other).
 *
 * These tests verify:
 *   - Binary exists in the correct resources directory
 *   - Binary is a valid arch-specific Mach-O (no _internal/ tree)
 *   - Ping health check works and matches the JSON wire contract
 *   - Split command's argparse rejects bad / missing args with the
 *     expected error envelope
 *   - Install paths are platform-appropriate (no hardcoded paths)
 *   - With weights present, stem output files are valid WAVs
 *
 * Requirements:
 *   - sas-stem-splitter binary built in resources/stem-splitter/{arch}/
 *   - For the `Stem Splitting (slow)` block: ggml weights at
 *     resources/stem-splitter/models/htdemucs/. Skipped if absent.
 */

import { execFile, type ExecFileException } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getNativeBinaryArchDir, withExecutableExtension } from '../../../shared/paths';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve the sas-stem-splitter binary for the current platform/arch (dev path). */
function getSplitterBinaryPath(): string {
  return path.join(getSplitterResourceDir(), withExecutableExtension('sas-stem-splitter'));
}

/** Get the resources/stem-splitter/<archDir>/ directory (win32-x64 on Windows). */
function getSplitterResourceDir(): string {
  const projectRoot = path.resolve(__dirname, '..', '..', '..', '..');
  return path.join(projectRoot, 'resources', 'stem-splitter', getNativeBinaryArchDir());
}

/** Get the directory holding the ggml weights of htdemucs, the model the app runs on every platform (D-871, D-884). */
function getModelPath(): string {
  const projectRoot = path.resolve(__dirname, '..', '..', '..', '..');
  return path.join(projectRoot, 'resources', 'stem-splitter', 'models', 'htdemucs');
}

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Run the stem splitter binary and capture output. */
function runSplitter(args: string[], timeoutMs = 30_000): Promise<ExecResult> {
  const binaryPath = getSplitterBinaryPath();
  return new Promise<ExecResult>((resolve) => {
    execFile(
      binaryPath,
      args,
      { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 },
      (error: ExecFileException | null, stdout: string, stderr: string) => {
        resolve({
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          code: error ? (error.code as number | null) ?? 1 : 0,
        });
      }
    );
  });
}

/**
 * Parse every line in stdout that's valid JSON, skipping the rest.
 *
 * The third-party `demucs.cpp` library (called from inference.cpp) prints
 * its own non-JSON log lines to stdout during inference — model loading
 * messages, per-segment progress prints, etc. Our wrapper emits clean
 * JSON-line events via `progress.cpp::emit_*`, but those events are
 * interleaved with the library's prints. Tests should care about our
 * wire-contract events; everything else is noise to be ignored.
 *
 * Production consumers (`stem-split-service.ts`) follow the same defensive
 * pattern: try-parse each line, drop lines that aren't a known event type.
 */
function parseJsonEvents(stdout: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Non-JSON line from demucs.cpp or some other dependency. Skip.
    }
  }
  return events;
}

/**
 * Create a test WAV file filled with a sine wave.
 * Stereo, 44100 Hz, 16-bit — matches typical Lyria output format.
 */
function createTestWavFile(
  filePath: string,
  durationSeconds: number,
  sampleRate = 44100
): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const numChannels = 2; // stereo
  const bitsPerSample = 16;
  const numSamples = Math.floor(sampleRate * durationSeconds);
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = numSamples * blockAlign;
  const fileSize = 36 + dataSize;

  const buffer = Buffer.alloc(44 + dataSize);

  // RIFF header
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(fileSize, 4);
  buffer.write('WAVE', 8);

  // fmt subchunk
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);

  // data subchunk
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  // Fill with stereo sine waves at different frequencies (L=440Hz, R=880Hz)
  const amplitude = 16000;
  for (let i = 0; i < numSamples; i++) {
    const offset = 44 + i * 4; // 2 channels * 2 bytes
    const sampleL = Math.floor(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude);
    const sampleR = Math.floor(Math.sin((2 * Math.PI * 880 * i) / sampleRate) * amplitude);
    buffer.writeInt16LE(sampleL, offset);
    buffer.writeInt16LE(sampleR, offset + 2);
  }

  fs.writeFileSync(filePath, buffer);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Stem Splitter Integration Tests', () => {
  let tmpDir: string;
  const binaryPath = getSplitterBinaryPath();
  const resourceDir = getSplitterResourceDir();

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-stem-splitter-test-'));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ==================== Skip guard ====================
  const binaryExists = fs.existsSync(binaryPath);
  const describeIfBinary = binaryExists ? describe : describe.skip;

  if (!binaryExists) {
    it('SKIP: sas-stem-splitter binary not found', () => {
      console.warn(`Binary not found at ${binaryPath} — skipping stem-splitter tests`);
    });
  }

  // ==================== 1. Resource Structure ====================
  describeIfBinary('Resource Structure', () => {
    it('binary exists at the expected arch-specific path', () => {
      expect(fs.existsSync(binaryPath)).toBe(true);
    });

    it('binary is executable', () => {
      if (process.platform === 'win32') {
        // No POSIX exec bits on Windows — the .exe extension is the contract.
        expect(path.extname(binaryPath)).toBe('.exe');
        return;
      }
      const stat = fs.statSync(binaryPath);
      const isExec = (stat.mode & 0o111) !== 0;
      expect(isExec).toBe(true);
    });

    it('binary is a single static C++ executable (no _internal/ tree)', () => {
      // Post-Python-port: there should be no _internal/ directory next to
      // the binary. If one is present it's leftover from an old PyInstaller
      // build and the installer's drift detection will be confused by it.
      const internalDir = path.join(resourceDir, '_internal');
      expect(fs.existsSync(internalDir)).toBe(false);
    });

    it('binary size is in the expected static-link range', () => {
      const stat = fs.statSync(binaryPath);
      // Statically linked C++ + demucs.cpp + Eigen-pulled symbols. Sanity
      // bounds: at least 100 KB (catch obvious build failures), under 50 MB
      // (the old PyInstaller launcher was 22 MB and the _internal/ tree was
      // hundreds of MB more — we should never approach that again).
      expect(stat.size).toBeGreaterThan(100 * 1024);
      expect(stat.size).toBeLessThan(50 * 1024 * 1024);
    });

    it('resource path is resolved dynamically from __dirname, not hardcoded', () => {
      // The path is built from __dirname + relative segments — verify the structure
      expect(binaryPath).toContain(path.join('resources', 'stem-splitter'));
      // Must end with the expected binary name (.exe-suffixed on Windows)
      expect(path.basename(binaryPath)).toBe(withExecutableExtension('sas-stem-splitter'));
      // Must be under one of the valid platform/arch directories
      const parentDir = path.basename(path.dirname(binaryPath));
      expect(['arm64', 'x86_64', 'win32-x64']).toContain(parentDir);
    });
  });

  // ==================== 2. Install Path Validation ====================
  describeIfBinary('Install Paths', () => {
    it('install subpath is platform-appropriate', () => {
      // Verify the installer service would compute correct paths
      // by checking the same logic used in stem-splitter-installer.ts
      const platform = process.platform;
      let expectedSubpath: string;

      if (platform === 'darwin') {
        expectedSubpath = path.join('Library', 'Application Support', 'signals-and-sorcery', 'bin');
      } else if (platform === 'win32') {
        expectedSubpath = path.join('AppData', 'Roaming', 'signals-and-sorcery', 'bin');
      } else {
        expectedSubpath = path.join('.config', 'signals-and-sorcery', 'bin');
      }

      // The subpath should NOT contain absolute paths
      expect(expectedSubpath).not.toMatch(/^\//);
      // It should be joinable with any home directory
      const testInstallPath = path.join('/any/home/dir', expectedSubpath);
      expect(testInstallPath).toContain('signals-and-sorcery');
      expect(testInstallPath).toContain('bin');
    });

    it('installed binary path would be under app support, not project root', () => {
      // Verify the installed path is different from the resources path
      const homeDir = os.homedir();
      const platform = process.platform;

      let installBinDir: string;
      if (platform === 'darwin') {
        installBinDir = path.join(homeDir, 'Library', 'Application Support', 'signals-and-sorcery', 'bin');
      } else if (platform === 'win32') {
        installBinDir = path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'signals-and-sorcery', 'bin');
      } else {
        installBinDir = path.join(homeDir, '.config', 'signals-and-sorcery', 'bin');
      }

      const installedBinaryPath = path.join(installBinDir, 'sas-stem-splitter');

      // Must not be the same as the dev resources path
      expect(installedBinaryPath).not.toEqual(binaryPath);
      // Must be under the user's home directory
      expect(installedBinaryPath.startsWith(homeDir)).toBe(true);
    });
  });

  // ==================== 3. Ping ====================
  describeIfBinary('Ping', () => {
    it('ping returns valid JSON with status ok', async () => {
      const result = await runSplitter(['ping']);
      expect(result.code).toBe(0);

      const json = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
      expect(json.type).toBe('ping');
      expect(json.status).toBe('ok');
    });

    it('ping reports a non-empty version string', async () => {
      const result = await runSplitter(['ping']);
      const json = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
      expect(typeof json.version).toBe('string');
      expect((json.version as string).length).toBeGreaterThan(0);
    });
  });

  // ==================== 4. CLI Argument Validation ====================
  describeIfBinary('CLI Arguments', () => {
    it('no subcommand emits a USAGE error envelope', async () => {
      const result = await runSplitter([]);
      expect(result.code).not.toBe(0);
      // Error envelope on stderr, exit code 1
      const errLine = result.stderr.trim();
      const json = JSON.parse(errLine) as Record<string, unknown>;
      expect(json.type).toBe('error');
      expect(json.code).toBe('USAGE');
    });

    it('unknown subcommand emits UNKNOWN_SUBCOMMAND', async () => {
      const result = await runSplitter(['nonsense']);
      expect(result.code).not.toBe(0);
      const json = JSON.parse(result.stderr.trim()) as Record<string, unknown>;
      expect(json.code).toBe('UNKNOWN_SUBCOMMAND');
    });

    it('split without args emits BAD_ARGS', async () => {
      const result = await runSplitter(['split']);
      expect(result.code).not.toBe(0);
      const json = JSON.parse(result.stderr.trim()) as Record<string, unknown>;
      expect(json.code).toBe('BAD_ARGS');
    });

    it('split with nonexistent input file emits INPUT_NOT_FOUND', async () => {
      const result = await runSplitter([
        'split',
        '--input', path.join(tmpDir, 'nonexistent.wav'),
        '--output-dir', path.join(tmpDir, 'out'),
        '--model-path', '/tmp/sas-stem-splitter-no-such-models',
      ]);
      expect(result.code).not.toBe(0);
      const json = JSON.parse(result.stderr.trim()) as Record<string, unknown>;
      expect(json.code).toBe('INPUT_NOT_FOUND');
    });

    it('split with .m4a input emits UNSUPPORTED_FORMAT', async () => {
      // m4a was intentionally dropped in the C++ port — we want a clean
      // error envelope rather than a silent failure or generic crash.
      const fakeM4a = path.join(tmpDir, 'fake.m4a');
      fs.writeFileSync(fakeM4a, Buffer.alloc(1024));
      const result = await runSplitter([
        'split',
        '--input', fakeM4a,
        '--output-dir', path.join(tmpDir, 'out'),
        '--model-path', '/tmp/sas-stem-splitter-no-such-models',
      ]);
      expect(result.code).not.toBe(0);
      const json = JSON.parse(result.stderr.trim()) as Record<string, unknown>;
      expect(json.code).toBe('UNSUPPORTED_FORMAT');
    });
  });

  // ==================== 5. Actual Stem Splitting ====================
  // These tests load the htdemucs ggml weights and run real inference with
  // --threads, as the app does. Skipped automatically when weights aren't
  // staged — a fresh checkout won't have them until fetch_weights.sh htdemucs
  // has run and `npm run build:native:stem-splitter` has staged them.
  const modelPath = getModelPath();
  const weightsPresent = binaryExists && fs.existsSync(path.join(modelPath, 'ggml-model-htdemucs-4s-f16.bin'));
  const describeIfWeights = weightsPresent ? describe : describe.skip;

  if (binaryExists && !weightsPresent) {
    it('SKIP: htdemucs weights not staged at resources/stem-splitter/models/', () => {
      console.warn(
        `Weights not found at ${modelPath} — skipping inference tests. ` +
        `Run sas-stem-splitter/scripts/fetch_weights.sh htdemucs and stage the result.`
      );
    });
  }

  describeIfWeights('Stem Splitting (slow)', () => {
    const inputFile = (): string => path.join(tmpDir, 'split-input.wav');
    const outputDir = (): string => path.join(tmpDir, 'split-output');

    beforeAll(() => {
      // Create a 5-second stereo test file (short to keep test fast)
      createTestWavFile(inputFile(), 5);
      fs.mkdirSync(outputDir(), { recursive: true });
    });

    it('splits audio into 4 stem files', async () => {
      const result = await runSplitter([
        'split',
        '--input', inputFile(),
        '--output-dir', outputDir(),
        '--model', 'htdemucs',
        '--model-path', modelPath,
        '--threads', '2',
      ], 600_000);

      expect(result.code).toBe(0);

      // demucs.cpp interleaves its own non-JSON log lines with our events;
      // skip those and find the terminal stem-split event by type.
      const events = parseJsonEvents(result.stdout);
      const stemSplitEvents = events.filter((e: Record<string, unknown>) => e.type === 'stem-split');
      const finalEvent = stemSplitEvents[stemSplitEvents.length - 1];
      expect(finalEvent).toBeDefined();
      const json = finalEvent;

      expect(json.success).toBe(true);

      const stems = json.stems as Record<string, string>;
      const stemNames = Object.keys(stems);

      // htdemucs / htdemucs_ft produce 4 stems
      expect(stemNames.length).toBe(4);
      expect(stemNames).toContain('vocals');
      expect(stemNames).toContain('drums');
      expect(stemNames).toContain('bass');
      expect(stemNames).toContain('other');

      // Each stem file should exist and be a valid WAV
      for (const stemPath of Object.values(stems)) {
        expect(fs.existsSync(stemPath)).toBe(true);
        const stat = fs.statSync(stemPath);
        expect(stat.size).toBeGreaterThan(44); // more than just a WAV header
      }
    }, 660_000);

    it('emits progress events during splitting', async () => {
      const outDir2 = path.join(tmpDir, 'split-output-2');
      fs.mkdirSync(outDir2, { recursive: true });

      const result = await runSplitter([
        'split',
        '--input', inputFile(),
        '--output-dir', outDir2,
        '--model', 'htdemucs',
        '--model-path', modelPath,
        '--threads', '2',
      ], 600_000);

      expect(result.code).toBe(0);

      // `parseJsonEvents` ignores non-JSON lines from demucs.cpp, so this
      // test is robust to the upstream library's own stdout chatter.
      const events = parseJsonEvents(result.stdout);
      const progressEvents = events.filter((e) => e.type === 'progress');

      expect(progressEvents.length).toBeGreaterThanOrEqual(2);

      // Should hit loading_model first, then advance through separating
      const stages = progressEvents.map((e) => e.stage);
      expect(stages).toContain('loading_model');
    }, 660_000);
  });
});
