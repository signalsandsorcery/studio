/**
 * Tests for age-based log retention (log-retention.ts).
 *
 * Uses a real temp directory with files back-dated via utimesSync, and an
 * injected `now` so age comparisons are deterministic.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  pruneDirectory,
  runStartupLogRetention,
  LOG_RETENTION_DAYS,
} from '../log-retention';

const DAY_MS = 24 * 60 * 60 * 1000;

let tmpDir: string;
const NOW = 1_750_000_000_000; // fixed reference instant (ms)

function writeFileAged(dir: string, name: string, ageDays: number, contents = 'x'): string {
  const full = path.join(dir, name);
  fs.writeFileSync(full, contents);
  const t = new Date(NOW - ageDays * DAY_MS);
  fs.utimesSync(full, t, t);
  return full;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-retention-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('pruneDirectory', () => {
  it('deletes files older than maxAge and keeps recent ones', () => {
    writeFileAged(tmpDir, 'session-old.log', 10);
    writeFileAged(tmpDir, 'session-recent.log', 1);

    const result = pruneDirectory(
      { dir: tmpDir, match: /^session-.*\.log$/, maxAgeMs: 7 * DAY_MS },
      NOW,
    );

    expect(result.deleted).toBe(1);
    expect(result.scanned).toBe(2);
    expect(fs.existsSync(path.join(tmpDir, 'session-old.log'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'session-recent.log'))).toBe(true);
  });

  it('only touches files matching the pattern', () => {
    writeFileAged(tmpDir, 'session-old.log', 30);
    writeFileAged(tmpDir, 'important.db', 30);
    writeFileAged(tmpDir, 'notes.txt', 30);

    const result = pruneDirectory(
      { dir: tmpDir, match: /^session-.*\.log$/, maxAgeMs: 7 * DAY_MS },
      NOW,
    );

    expect(result.deleted).toBe(1);
    expect(fs.existsSync(path.join(tmpDir, 'important.db'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'notes.txt'))).toBe(true);
  });

  it('never deletes files in the keep list, even when old', () => {
    writeFileAged(tmpDir, 'latest.log', 99);
    writeFileAged(tmpDir, 'session-old.log', 99);

    const result = pruneDirectory(
      {
        dir: tmpDir,
        match: /\.log$/,
        maxAgeMs: 7 * DAY_MS,
        keep: ['latest.log'],
      },
      NOW,
    );

    expect(fs.existsSync(path.join(tmpDir, 'latest.log'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'session-old.log'))).toBe(false);
    expect(result.deleted).toBe(1);
  });

  it('reports freed bytes', () => {
    writeFileAged(tmpDir, 'session-a.log', 10, 'a'.repeat(100));
    writeFileAged(tmpDir, 'session-b.log', 10, 'b'.repeat(50));

    const result = pruneDirectory(
      { dir: tmpDir, match: /^session-.*\.log$/, maxAgeMs: 7 * DAY_MS },
      NOW,
    );

    expect(result.deleted).toBe(2);
    expect(result.freedBytes).toBe(150);
  });

  it('returns an empty result for a missing directory (no throw)', () => {
    const result = pruneDirectory(
      { dir: path.join(tmpDir, 'does-not-exist'), match: /.*/, maxAgeMs: 0 },
      NOW,
    );
    expect(result).toEqual({
      dir: path.join(tmpDir, 'does-not-exist'),
      scanned: 0,
      deleted: 0,
      freedBytes: 0,
      errors: 0,
    });
  });

  it('does not recurse into subdirectories', () => {
    const sub = path.join(tmpDir, 'session-subdir.log'); // matches pattern but is a dir
    fs.mkdirSync(sub);
    const t = new Date(NOW - 30 * DAY_MS);
    fs.utimesSync(sub, t, t);

    const result = pruneDirectory(
      { dir: tmpDir, match: /^session-.*\.log$/, maxAgeMs: 7 * DAY_MS },
      NOW,
    );

    expect(result.deleted).toBe(0);
    expect(fs.existsSync(sub)).toBe(true);
  });
});

describe('runStartupLogRetention', () => {
  it('prunes both logs/session-*.log and llm-logs/*.md older than the window', () => {
    const logsDir = path.join(tmpDir, 'logs');
    const llmDir = path.join(tmpDir, 'llm-logs');
    fs.mkdirSync(logsDir);
    fs.mkdirSync(llmDir);

    writeFileAged(logsDir, 'session-old.log', 10);
    writeFileAged(logsDir, 'session-new.log', 2);
    writeFileAged(logsDir, 'latest.log', 99); // live file, must survive
    writeFileAged(logsDir, 'main.log', 99); // electron-log live file, must survive
    writeFileAged(llmDir, 'gen-old.md', 10);
    writeFileAged(llmDir, 'gen-new.md', 2);

    const results = runStartupLogRetention({ userDataPath: tmpDir, now: NOW });

    const totalDeleted = results.reduce((n, r) => n + r.deleted, 0);
    expect(totalDeleted).toBe(2); // session-old.log + gen-old.md

    expect(fs.existsSync(path.join(logsDir, 'session-old.log'))).toBe(false);
    expect(fs.existsSync(path.join(logsDir, 'session-new.log'))).toBe(true);
    expect(fs.existsSync(path.join(logsDir, 'latest.log'))).toBe(true);
    expect(fs.existsSync(path.join(logsDir, 'main.log'))).toBe(true);
    expect(fs.existsSync(path.join(llmDir, 'gen-old.md'))).toBe(false);
    expect(fs.existsSync(path.join(llmDir, 'gen-new.md'))).toBe(true);
  });

  it('respects a custom retentionDays window', () => {
    const logsDir = path.join(tmpDir, 'logs');
    fs.mkdirSync(logsDir);
    writeFileAged(logsDir, 'session-3day.log', 3);

    // 7-day window keeps a 3-day-old file...
    runStartupLogRetention({ userDataPath: tmpDir, now: NOW, retentionDays: 7 });
    expect(fs.existsSync(path.join(logsDir, 'session-3day.log'))).toBe(true);

    // ...a 1-day window prunes it.
    runStartupLogRetention({ userDataPath: tmpDir, now: NOW, retentionDays: 1 });
    expect(fs.existsSync(path.join(logsDir, 'session-3day.log'))).toBe(false);
  });

  it('is a no-op (no throw) when log directories do not exist', () => {
    expect(() => runStartupLogRetention({ userDataPath: tmpDir, now: NOW })).not.toThrow();
  });

  it('defaults to a one-week retention window', () => {
    expect(LOG_RETENTION_DAYS).toBe(7);
  });
});
