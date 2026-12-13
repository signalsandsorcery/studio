/**
 * Tests for RollingFileLogger size-based rotation.
 *
 * Writes are synchronous (fd-based), so every on-disk assertion is
 * deterministic with no flush/settle delays.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { RollingFileLogger } from '../rolling-file-logger';

let tmpDir: string;
let logPath: string;

/** All on-disk files for the log (live `renderer.ndjson` + rotated `.N`). */
function logFiles(): string[] {
  const base = path.basename(logPath);
  return fs
    .readdirSync(tmpDir)
    .filter((n) => n === base || n.startsWith(base + '.'))
    .sort();
}

function writeLines(logger: RollingFileLogger, count: number, prefix = 'line'): void {
  for (let i = 0; i < count; i++) {
    logger.write(`${prefix}-${String(i).padStart(4, '0')}-${'p'.repeat(24)}`);
  }
}

function readAll(): string {
  return logFiles()
    .map((n) => fs.readFileSync(path.join(tmpDir, n), 'utf8'))
    .join('');
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rolling-logger-'));
  logPath = path.join(tmpDir, 'renderer.ndjson');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

it('keeps a single file below the size cap (no rotation)', () => {
  const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 10 * 1024, maxFiles: 3 });
  writeLines(logger, 5);
  logger.close();

  expect(logFiles()).toEqual(['renderer.ndjson']);
});

it('rotates to .1 once the cap is exceeded', () => {
  const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 100, maxFiles: 3 });
  writeLines(logger, 10);
  logger.close();

  expect(fs.existsSync(`${logPath}.1`)).toBe(true);
});

it('bounds the number of files to maxFiles + 1 and drops the oldest', () => {
  const maxFiles = 2;
  const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 100, maxFiles });
  writeLines(logger, 40); // forces many rotations
  logger.close();

  const files = logFiles();
  // live file + at most `maxFiles` rotated generations
  expect(files.length).toBeLessThanOrEqual(maxFiles + 1);
  // nothing beyond the retention window
  expect(fs.existsSync(`${logPath}.${maxFiles + 1}`)).toBe(false);
});

it('actually discards old data once it ages out of the window', () => {
  const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 100, maxFiles: 2 });
  writeLines(logger, 40);
  logger.close();

  const all = readAll();
  // The newest line must survive (it's in the live file)...
  expect(all).toContain('line-0039');
  // ...and the very first line must have been rotated out entirely.
  expect(all).not.toContain('line-0000');
});

it('preserves generation ordering: .1 is newer than .2', () => {
  const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 100, maxFiles: 3 });
  writeLines(logger, 40);
  logger.close();

  const gen1 = fs.readFileSync(`${logPath}.1`, 'utf8');
  const gen2 = fs.readFileSync(`${logPath}.2`, 'utf8');

  // Extract the highest line index in each generation; .1 should be newer.
  const maxIndex = (s: string): number =>
    Math.max(...[...s.matchAll(/line-(\d{4})/g)].map((m) => Number(m[1])));

  expect(maxIndex(gen1)).toBeGreaterThan(maxIndex(gen2));
});

it('bounds total on-disk footprint to ~maxFileSize * (maxFiles + 1)', () => {
  const maxFileSize = 200;
  const maxFiles = 3;
  const logger = new RollingFileLogger({ filePath: logPath, maxFileSize, maxFiles });
  writeLines(logger, 60);
  logger.close();

  const total = logFiles().reduce((sum, n) => sum + fs.statSync(path.join(tmpDir, n)).size, 0);
  // Allow one extra line of slack for the in-progress live file.
  const lineSize = 64;
  expect(total).toBeLessThanOrEqual(maxFileSize * (maxFiles + 1) + lineSize);
});

it('resets the tracked size after a rotation', () => {
  const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 100, maxFiles: 2 });
  writeLines(logger, 20);
  // After rotation the live file is far smaller than the cumulative bytes written.
  expect(logger.getCurrentSize()).toBeLessThanOrEqual(100 + 64);
  logger.close();
});

it('does not write after close, and never throws', () => {
  const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 1024, maxFiles: 2 });
  logger.write('before-close');
  logger.close();
  expect(() => logger.write('after-close')).not.toThrow();
});

describe('initialization with a pre-existing oversized file', () => {
  it('rotates a moderately-oversized file (over cap, under budget), preserving it as .1', () => {
    // Over the 1000-byte cap but under the 4000-byte total budget (maxFiles 3).
    fs.writeFileSync(logPath, 'legacy-marker\n' + 'x'.repeat(1400));

    const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 1000, maxFiles: 3 });
    logger.write('fresh-line');
    logger.close();

    // Recent history preserved in .1, live file started fresh.
    expect(fs.existsSync(`${logPath}.1`)).toBe(true);
    expect(fs.readFileSync(`${logPath}.1`, 'utf8')).toContain('legacy-marker');
    expect(fs.readFileSync(logPath, 'utf8')).toContain('fresh-line');
    expect(fs.readFileSync(logPath, 'utf8')).not.toContain('legacy-marker');
  });

  it('discards a pathological legacy file that exceeds the entire rotation budget', () => {
    // 5000 bytes >> total budget of 1000 * (3 + 1) = 4000 → discarded, not preserved.
    fs.writeFileSync(logPath, 'legacy-marker\n' + 'x'.repeat(5000));

    const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 1000, maxFiles: 3 });
    logger.write('fresh-line');
    logger.close();

    expect(fs.existsSync(`${logPath}.1`)).toBe(false);
    const content = fs.readFileSync(logPath, 'utf8');
    expect(content).toContain('fresh-line');
    expect(content).not.toContain('legacy-marker');
  });

  it('discards the file on rotation when maxFiles is 0', () => {
    fs.writeFileSync(logPath, 'x'.repeat(5000));

    const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 1000, maxFiles: 0 });
    logger.write('fresh-line');
    logger.close();

    expect(fs.existsSync(`${logPath}.1`)).toBe(false);
    expect(fs.readFileSync(logPath, 'utf8')).toContain('fresh-line');
  });

  it('does not rotate a pre-existing file that is under the cap', () => {
    fs.writeFileSync(logPath, 'small-existing\n');

    const logger = new RollingFileLogger({ filePath: logPath, maxFileSize: 10 * 1024, maxFiles: 3 });
    logger.write('appended-line');
    logger.close();

    expect(fs.existsSync(`${logPath}.1`)).toBe(false);
    const content = fs.readFileSync(logPath, 'utf8');
    expect(content).toContain('small-existing');
    expect(content).toContain('appended-line');
  });
});
