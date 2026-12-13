/**
 * Size-limited, rotating file logger for NDJSON logs.
 *
 * When the live file exceeds `maxFileSize` it is ROTATED (not nuked): the
 * current file is renamed to `<file>.1`, existing generations shift up
 * (`.1`→`.2`, …), and anything beyond `maxFiles` is deleted. Total on-disk
 * footprint is therefore bounded to roughly `maxFileSize * (maxFiles + 1)`,
 * while recent history survives a rotation instead of being lost wholesale.
 *
 * (The previous implementation truncated the file to zero at 1GB — that both
 * allowed a huge footprint AND threw away every line at once. A legacy
 * oversized file from that era is rotated to `<file>.1` on first launch and
 * then ages out through normal rotation.)
 *
 * Writes are SYNCHRONOUS (`fs.writeSync` against an open fd). For a small-line
 * append-only logger that costs microseconds per line, and in exchange we get
 * exact size accounting, immediate durability (nothing lost in an OS buffer if
 * the app crashes), and race-free rotation. electron-log's file transport is
 * synchronous for the same reasons.
 *
 * DEFENSIVE: All IO operations are wrapped in try/catch.
 * Logging failures should NEVER crash the app.
 */

import * as fs from 'fs';
import * as path from 'path';

export interface RollingLoggerOptions {
  /** Path to the (live) log file. Rotated copies get a `.N` suffix. */
  filePath: string;
  /** Maximum file size in bytes before rotation (default: 10MB). */
  maxFileSize?: number;
  /**
   * Number of rotated generations to retain (default: 4). Total footprint is
   * bounded to ~`maxFileSize * (maxFiles + 1)`. Set to 0 to discard the file
   * on rotation (no history kept).
   */
  maxFiles?: number;
}

export class RollingFileLogger {
  private readonly filePath: string;
  private readonly maxFileSize: number;
  private readonly maxFiles: number;
  private fd: number | null = null;
  private currentSize: number = 0;
  private disabled: boolean = false;

  constructor(options: RollingLoggerOptions) {
    this.filePath = options.filePath;
    this.maxFileSize = options.maxFileSize ?? 10 * 1024 * 1024; // 10MB default
    this.maxFiles = Math.max(0, options.maxFiles ?? 4);

    this.initialize();
  }

  /**
   * Open the live file for appending, rotating first if it is already over the
   * size limit (e.g. a legacy file from before rotation existed).
   */
  private initialize(): void {
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      try {
        this.currentSize = fs.statSync(this.filePath).size;
      } catch {
        this.currentSize = 0;
      }

      if (this.currentSize > this.maxFileSize * (this.maxFiles + 1)) {
        // A pre-existing file that alone exceeds our ENTIRE rotation budget is
        // legacy/pathological (e.g. the multi-GB file from the unbounded-append
        // era). Preserving it as `.1` would keep that bloat on disk for several
        // rotation cycles, so discard it outright.
        this.discardLiveFile();
        this.currentSize = 0;
        this.openFd();
      } else if (this.currentSize >= this.maxFileSize) {
        // Merely over the cap — rotate so recent history survives as `.1`.
        this.rotate();
      } else {
        this.openFd();
      }
    } catch (err) {
      console.error('[RollingFileLogger] Failed to initialize, logging disabled:', err);
      this.disabled = true;
    }
  }

  private openFd(): void {
    try {
      this.fd = fs.openSync(this.filePath, 'a');
    } catch (err) {
      console.error('[RollingFileLogger] Failed to open log file:', err);
      this.disabled = true;
      this.fd = null;
    }
  }

  /**
   * Append a line to the log file, rotating first if it would exceed the cap.
   */
  write(data: string): void {
    if (this.disabled || this.fd === null) {
      return;
    }

    try {
      const line = data.endsWith('\n') ? data : data + '\n';
      const lineSize = Buffer.byteLength(line, 'utf8');

      // Rotate before writing if this line would push us over the cap — but
      // never rotate a freshly-opened empty file just because one line is
      // larger than the cap (let oversized single lines through).
      if (this.currentSize > 0 && this.currentSize + lineSize > this.maxFileSize) {
        this.rotate();
      }

      if (this.fd !== null && !this.disabled) {
        fs.writeSync(this.fd, line);
        this.currentSize += lineSize;
      }
    } catch (err) {
      // Logging must never crash the app. Disable on first failure to avoid spam.
      if (!this.disabled) {
        console.error('[RollingFileLogger] Write failed, disabling logging:', err);
        this.disabled = true;
        this.closeFd();
      }
    }
  }

  /**
   * Rotate the log file: `<file>` → `<file>.1`, shifting existing generations
   * up and dropping anything beyond `maxFiles`. Falls back to in-place
   * truncation if a rename is rejected (e.g. file locked on Windows) so the
   * file can never grow without bound.
   */
  private rotate(): void {
    try {
      this.closeFd();

      if (this.maxFiles <= 0) {
        this.discardLiveFile();
      } else {
        this.shiftGenerations();
      }

      this.currentSize = 0;
      this.openFd();
    } catch (err) {
      console.error('[RollingFileLogger] Rotate failed:', err);
    }
  }

  /** Shift `.{N-1}`→`.{N}` … `.1`→`.2`, then current→`.1`. */
  private shiftGenerations(): void {
    // Drop the oldest generation so the shifts below never overwrite an
    // existing file (rename-onto-existing throws on Windows).
    this.safeUnlink(`${this.filePath}.${this.maxFiles}`);

    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const src = `${this.filePath}.${i}`;
      const dst = `${this.filePath}.${i + 1}`;
      try {
        if (fs.existsSync(src)) {
          this.safeUnlink(dst);
          fs.renameSync(src, dst);
        }
      } catch {
        // Best-effort: a stuck generation just means one extra file this cycle.
      }
    }

    // Current live file → `.1`.
    try {
      if (fs.existsSync(this.filePath)) {
        this.safeUnlink(`${this.filePath}.1`);
        fs.renameSync(this.filePath, `${this.filePath}.1`);
      }
    } catch {
      // Rename rejected — fall back to truncating in place so we don't grow
      // unbounded waiting for a rename that will never succeed.
      this.discardLiveFile();
    }
  }

  /** Remove the live file's contents (delete, or truncate if delete fails). */
  private discardLiveFile(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        fs.unlinkSync(this.filePath);
      }
    } catch {
      try {
        fs.truncateSync(this.filePath, 0);
      } catch {
        // Give up on clearing old data, but continue logging.
      }
    }
  }

  private safeUnlink(p: string): void {
    try {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
      }
    } catch {
      // ignore
    }
  }

  private closeFd(): void {
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        // ignore
      }
      this.fd = null;
    }
  }

  /** Close the logger. */
  close(): void {
    this.closeFd();
  }

  /** Get current (live file) size in bytes. */
  getCurrentSize(): number {
    return this.currentSize;
  }

  /** Check if logging is disabled due to errors. */
  isDisabled(): boolean {
    return this.disabled;
  }
}
