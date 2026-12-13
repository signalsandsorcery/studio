/**
 * D-089 phase 1: blob uploads OFF the main process. A dedicated child (Electron run as Node: the
 * same binary, ELECTRON_RUN_AS_NODE) at the lowest OS priority (+ macOS background QoS) streams
 * each file from disk in 256 KB chunks to its presigned URL — no whole-file buffers, TLS in the
 * child — through a token-bucket cap (0 = uncapped), and aborts a job the instant it's told to.
 * Main only hands it {url, path, size} and gets done / error / progress back; retries (transient:
 * network, 5xx, 429) stay here. yapyap's first sync pushed 1.27 GB through the main event loop in
 * ~30 s, every file read whole into memory: that burst is what this removes.
 *
 * The worker is inline JS (like file-hasher.ts) so jest runs the real thing; its argv never names
 * the engine binary (the S-175 quit-scope rule). It exits when its parent goes away.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';

export const UPLOAD_CHUNK_BYTES = 256 * 1024;
const PUT_TIMEOUT_MS = 120_000;
const PUT_RETRY_BACKOFFS_MS = [1_000, 3_000];

const WORKER_SOURCE = `
const fs = require('fs');
const { Readable } = require('stream');
const CHUNK = ${UPLOAD_CHUNK_BYTES};
const jobs = new Map();
let capBps = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function* throttled(path, job) {
  const stream = fs.createReadStream(path, { highWaterMark: CHUNK });
  let windowStart = Date.now();
  let windowBytes = 0;
  let lastReport = 0;
  try {
    for await (const chunk of stream) {
      if (job.controller.signal.aborted) throw new Error('aborted');
      yield chunk; // send first (the request starts at once), then pace
      job.sent += chunk.length;
      if (Date.now() - lastReport > 500) {
        lastReport = Date.now();
        process.send({ type: 'progress', id: job.id, sent: job.sent });
      }
      const cap = job.capBps > 0 ? job.capBps : capBps;
      if (cap > 0) {
        windowBytes += chunk.length;
        const due = (windowBytes / cap) * 1000 - (Date.now() - windowStart);
        if (due > 0) await sleep(due);
        if (Date.now() - windowStart > 5000) { windowStart = Date.now(); windowBytes = 0; }
      }
    }
  } finally {
    stream.destroy();
  }
}
async function put(msg) {
  const job = { id: msg.id, sent: 0, capBps: msg.capBps || 0, controller: new AbortController() };
  jobs.set(msg.id, job);
  const timer = setTimeout(() => { job.timedOut = true; job.controller.abort(new Error('timeout')); }, msg.timeoutMs);
  try {
    const body = Readable.toWeb(Readable.from(throttled(msg.path, job)));
    const res = await fetch(msg.url, {
      method: 'PUT',
      body,
      duplex: 'half',
      headers: { 'Content-Length': String(msg.size) },
      signal: job.controller.signal,
    });
    process.send(res.ok ? { type: 'done', id: msg.id } : { type: 'error', id: msg.id, status: res.status, message: 'PUT failed with status ' + res.status });
  } catch (err) {
    const aborted = job.controller.signal.aborted && !job.timedOut;
    process.send({ type: 'error', id: msg.id, aborted, message: String((err && err.message) || err) });
  } finally {
    clearTimeout(timer);
    jobs.delete(msg.id);
  }
}
process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'put') void put(msg);
  else if (msg.type === 'abort') { const j = jobs.get(msg.id); if (j) j.controller.abort(); }
  else if (msg.type === 'abortAll') { for (const j of jobs.values()) j.controller.abort(); }
  else if (msg.type === 'cap') capBps = Math.max(0, Number(msg.bps) || 0);
});
process.on('disconnect', () => process.exit(0));
`;

export interface PutOptions {
  /** Bytes per second for this file (0 / absent = the uploader's cap; that 0 = uncapped). */
  capBps?: number;
  /** Abort this upload (it rejects with an UploadAbortedError; nothing is retried). */
  signal?: AbortSignal;
}

export class UploadAbortedError extends Error {
  constructor() {
    super('Upload aborted');
    this.name = 'UploadAbortedError';
  }
}

interface Pending {
  resolve: () => void;
  reject: (err: Error) => void;
  onProgress?: (sent: number) => void;
}

type WorkerMessage =
  | { type: 'done'; id: number }
  | { type: 'error'; id: number; status?: number; aborted?: boolean; message: string }
  | { type: 'progress'; id: number; sent: number };

function isWorkerMessage(msg: unknown): msg is WorkerMessage {
  return !!msg && typeof msg === 'object' && typeof (msg as { id?: unknown }).id === 'number' && typeof (msg as { type?: unknown }).type === 'string';
}

export class BlobUploader {
  private child: ChildProcess | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private capBps = 0;

  /** The child's pid (tests, diagnostics), or null when not started. */
  pid(): number | null {
    return this.child?.pid ?? null;
  }

  /** The uploader-wide cap in bytes/s (0 = uncapped); applies to files without their own cap. */
  setCap(bps: number): void {
    this.capBps = Math.max(0, bps);
    this.child?.send({ type: 'cap', bps: this.capBps });
  }

  /** Stop every in-flight upload now (each rejects with UploadAbortedError). */
  abortAll(): void {
    this.child?.send({ type: 'abortAll' });
  }

  /** PUT one file to its presigned URL, streamed by the child; retried on transient failures. */
  async put(url: string, filePath: string, opts: PutOptions = {}, onProgress?: (sent: number) => void): Promise<void> {
    if (this.disposed) throw new UploadAbortedError(); // S-244b: stopped at quit
    const size = (await fs.promises.stat(filePath)).size;
    let lastError: unknown;
    for (let attempt = 0; attempt <= PUT_RETRY_BACKOFFS_MS.length; attempt++) {
      if (opts.signal?.aborted) throw new UploadAbortedError();
      try {
        await this.putOnce(url, filePath, size, opts, onProgress);
        return;
      } catch (err) {
        if (err instanceof UploadAbortedError) throw err;
        lastError = err;
        const status = (err as { status?: number }).status;
        if (status !== undefined && status < 500 && status !== 429) break; // not transient
      }
      if (attempt < PUT_RETRY_BACKOFFS_MS.length) await new Promise((r) => setTimeout(r, PUT_RETRY_BACKOFFS_MS[attempt]));
    }
    const status = (lastError as { status?: number } | undefined)?.status;
    throw Object.assign(new Error(`Blob upload failed after ${PUT_RETRY_BACKOFFS_MS.length + 1} attempts: ${String(lastError)}`), status !== undefined ? { status } : {});
  }

  private putOnce(url: string, filePath: string, size: number, opts: PutOptions, onProgress?: (sent: number) => void): Promise<void> {
    // S-244b: after the quit's dispose no new child is spawned (a late upload is refused, not revived).
    if (this.disposed) return Promise.reject(new UploadAbortedError());
    const child = this.ensure();
    const id = ++this.seq;
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        child.send({ type: 'abort', id });
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: () => {
          opts.signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (err: Error) => {
          opts.signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        onProgress,
      });
      child.send({ type: 'put', id, url, path: filePath, size, capBps: opts.capBps ?? 0, timeoutMs: PUT_TIMEOUT_MS });
    });
  }

  private ensure(): ChildProcess {
    if (this.child && this.child.connected) return this.child;
    const child = spawn(process.execPath, ['-e', WORKER_SOURCE], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    this.child = child;
    lowerPriority(child.pid);
    child.stderr?.on('data', (d: Buffer) => console.warn(`[BlobUploader] ${d.toString().trim().slice(0, 300)}`));
    child.on('message', (msg: unknown) => {
      if (!isWorkerMessage(msg)) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      if (msg.type === 'progress') {
        p.onProgress?.(msg.sent);
        return;
      }
      this.pending.delete(msg.id);
      if (msg.type === 'done') p.resolve();
      else if (msg.aborted) p.reject(new UploadAbortedError());
      else p.reject(Object.assign(new Error(msg.message), msg.status !== undefined ? { status: msg.status } : {}));
    });
    child.on('exit', () => {
      if (this.child === child) this.child = null;
      for (const [id, p] of this.pending) {
        this.pending.delete(id);
        p.reject(new Error('The upload process exited'));
      }
    });
    if (this.capBps > 0) child.send({ type: 'cap', bps: this.capBps });
    return child;
  }

  /** Stop the child (app quit): in-flight uploads reject; the next put starts a new one. */
  private disposed = false;

  dispose(): void {
    this.disposed = true;
    const child = this.child;
    this.child = null;
    if (child && !child.killed) child.kill();
  }
}

/** The lowest OS priority, and (macOS) background QoS — best effort, never fatal. */
function lowerPriority(pid: number | undefined): void {
  if (!pid) return;
  try {
    os.setPriority(pid, 19);
  } catch {
    /* not permitted here */
  }
  if (process.platform === 'darwin') {
    try {
      spawn('/usr/sbin/taskpolicy', ['-b', '-p', String(pid)], { stdio: 'ignore' }).on('error', () => undefined);
    } catch {
      /* taskpolicy unavailable */
    }
  }
}

let shared: BlobUploader | null = null;
/** The app's one uploader (lazily started). */
export function sharedBlobUploader(): BlobUploader {
  if (!shared) shared = new BlobUploader();
  return shared;
}
