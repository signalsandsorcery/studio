/**
 * S-550 slice A3 (note §0.3 G2, B2, N5, N11, R2-N2, G9/R2-S1): the music-DB snapshot.
 *
 *   - It runs in a WORKER THREAD with its OWN connection: `new Database(<live>, {readonly: true, fileMustExist:
 *     true})` (SQLITE_OPEN_READONLY). The app's one shared connection (music-engine/database.ts) is never used, wrapped or stepped
 *     here; this module does not import it (T2).
 *   - That connection runs `VACUUM INTO ?` with the target BOUND as a parameter (never interpolated: a home with an
 *     apostrophe, R2-N2): one read transaction, a consistent instant, legal on a read-only connection, off the main
 *     thread. It closes at once (a read-only connection never checkpoints; the app's connection stays open).
 *   - On the copy: `PRAGMA journal_mode=DELETE`, so the copy reopened read-only has no `-wal`/`-shm` beside it (N4).
 *   - `SQLITE_BUSY` / `SQLITE_LOCKED`: retried 3 times with backoff, then it fails closed ("The project database is
 *     busy; try again"); a partial copy is deleted and never used.
 *   - Quit (G9, R2-S1): better-sqlite3 has no interrupt and `worker.terminate()` does not stop a running native
 *     VACUUM, so {@link SnapshotHandle.abort} waits at most its bound (3 s) and never longer.
 *
 * The worker's code is {@link SNAPSHOT_WORKER_SOURCE}, evaluated (`eval: true`), so it ships inside the compiled main
 * (no extra file for electron-builder) and T1s can run the very same source as a plain child under the recorder.
 */

import * as path from 'path';
import { Worker } from 'worker_threads';

export const SNAPSHOT_NAME = 'snapshot.sqlite';
export const QUIT_SNAPSHOT_BOUND_MS = 3_000;
export const BUSY_RETRIES = 3;
export const DB_BUSY_MESSAGE = 'The project database is busy; try again';

/**
 * The worker. Input (workerData, or argv[2] as JSON when run as a plain child for T1s): `{sqlite, live, target,
 * retries, backoffMs, testHoldMs?}`. Output (postMessage, or stdout): `{ok, bytes}` / `{ok: false, code, error}`.
 * `testHoldMs` (tests only) holds the thread in a native wait before the VACUUM, as a slow VACUUM would (T13).
 */
export const SNAPSHOT_WORKER_SOURCE = `
'use strict';
const wt = require('worker_threads');
const fs = require('fs');
const input = wt.workerData || JSON.parse(process.argv[2]);
const out = (m) => (wt.parentPort ? wt.parentPort.postMessage(m) : process.stdout.write(JSON.stringify(m)));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
try {
  const Database = require(input.sqlite);
  if (input.testHoldMs) require('child_process').execFileSync('/bin/sleep', [String(input.testHoldMs / 1000)]);
  let lastErr = null;
  for (let i = 0; i <= input.retries; i++) {
    lastErr = null;
    try {
      const src = new Database(input.live, { readonly: true, fileMustExist: true });
      try {
        src.prepare('VACUUM INTO ?').run(input.target);
      } finally {
        src.close();
      }
      break;
    } catch (e) {
      lastErr = e;
      try { fs.rmSync(input.target, { force: true }); } catch (_) { /* nothing */ }
      if (!/^SQLITE_(BUSY|LOCKED)/.test(String(e && e.code))) break;
      if (i < input.retries) sleep(input.backoffMs * (i + 1));
    }
  }
  if (lastErr) throw lastErr;
  const copy = new Database(input.target, { fileMustExist: true });
  copy.pragma('journal_mode = DELETE');
  const bytes = copy.pragma('page_count', { simple: true }) * copy.pragma('page_size', { simple: true });
  copy.close();
  out({ ok: true, bytes });
} catch (e) {
  out({ ok: false, code: (e && e.code) || null, error: String((e && e.message) || e) });
}
`;

export type SnapshotResult = { ok: true; path: string; bytes: number } | { ok: false; busy: boolean; error: string };

export interface SnapshotOptions {
  /** The live music DB (read through the worker's read-only handle only). */
  live: string;
  /** The run's folder: the copy is `<runDir>/snapshot.sqlite`. */
  runDir: string;
  /** better-sqlite3's module path for the worker (default: this process's own). */
  sqliteModule?: string;
  retries?: number;
  backoffMs?: number;
  /** Tests only (T13): hold the worker in a native wait first. */
  testHoldMs?: number;
}

export interface SnapshotHandle {
  result: Promise<SnapshotResult>;
  /** Resolves when the worker (and with it the read-only handle) is gone, however it ended (D-462 guard 2). */
  closed: Promise<void>;
  /** Quit: terminate the worker and wait at most `boundMs`. 'stopped' when it ended in time. Never throws. */
  abort(boundMs?: number): Promise<'stopped' | 'abandoned'>;
}

/** The temp copy's name may never look like a live DB (sas_guard `is_live_db_name`, S7). */
export function isLiveDbName(name: string): boolean {
  const n = name.toLowerCase();
  return /^sas-music-engine.*\.db/.test(n) || n.startsWith('index.sqlite');
}

/** Start the snapshot (one worker). */
export function startSnapshot(opts: SnapshotOptions): SnapshotHandle {
  const target = path.join(opts.runDir, SNAPSHOT_NAME);
  const worker = new Worker(SNAPSHOT_WORKER_SOURCE, {
    eval: true,
    workerData: {
      sqlite: opts.sqliteModule ?? require.resolve('better-sqlite3'),
      live: opts.live,
      target,
      retries: opts.retries ?? BUSY_RETRIES,
      backoffMs: opts.backoffMs ?? 200,
      ...(opts.testHoldMs ? { testHoldMs: opts.testHoldMs } : {}),
    },
  });
  let exited = false;
  const exit = new Promise<void>((resolve) => worker.once('exit', () => { exited = true; resolve(); }));
  const result = new Promise<SnapshotResult>((resolve) => {
    let settled = false;
    worker.once('message', (m: { ok: boolean; bytes?: number; code?: string | null; error?: string }) => {
      settled = true;
      if (m.ok) resolve({ ok: true, path: target, bytes: m.bytes ?? 0 });
      else {
        const busy = /^SQLITE_(BUSY|LOCKED)/.test(String(m.code ?? ''));
        resolve({ ok: false, busy, error: busy ? DB_BUSY_MESSAGE : `The snapshot failed: ${m.error ?? 'unknown'}` });
      }
    });
    worker.once('error', (err: Error) => {
      if (!settled) {
        settled = true;
        resolve({ ok: false, busy: false, error: `The snapshot failed: ${err.message}` });
      }
    });
    void exit.then(() => {
      if (!settled) resolve({ ok: false, busy: false, error: 'The snapshot stopped before it finished' });
    });
  });
  return {
    result,
    closed: exit,
    async abort(boundMs: number = QUIT_SNAPSHOT_BOUND_MS): Promise<'stopped' | 'abandoned'> {
      if (exited) return 'stopped';
      void worker.terminate().catch((): void => undefined);
      let timer: NodeJS.Timeout | undefined;
      const bound = new Promise<'abandoned'>((resolve) => { timer = setTimeout(() => resolve('abandoned'), boundMs); });
      const r = await Promise.race([exit.then((): 'stopped' => 'stopped'), bound]);
      if (timer) clearTimeout(timer);
      if (r === 'abandoned') worker.unref();
      return r;
    },
  };
}
