/**
 * @jest-environment node
 *
 * D-089 phase 1: the blob uploader streams files from a low-priority child process — the parent
 * never reads the file, the body arrives in chunks with its Content-Length, a cap is honoured, an
 * abort stops the upload at once (and is not retried), transient failures retry and permanent ones
 * don't. Against a real local HTTP server and the real child (process.execPath).
 *
 * S-534: the child runs at nice 19 + background QoS, so under a loaded full suite it is starved
 * for hundreds of ms at a time. These tests therefore never assert how FAST the child is: they
 * wait on server-side events (first bytes, request closed) and assert what happened, e.g. that
 * an abort cut the request well short of its body, not that it took < N ms.
 */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

import { BlobUploader, UPLOAD_CHUNK_BYTES, UploadAbortedError } from '../blob-uploader';
import { removeTempDir } from '../../../../../test/helpers/remove-temp-dir';

interface Received {
  bytes: number;
  contentLength: string | undefined;
  chunks: number;
  firstAt: number;
  lastAt: number;
  aborted: boolean;
  /** The whole body arrived ('end'). */
  ended: boolean;
  /** The request is over, whole or cut ('close'). */
  closed: boolean;
}

let server: http.Server;
let url: string;
let received: Received[];
let statuses: number[];
let dir: string;
let uploader: BlobUploader;
/** Fires 'change' on every server-side event, so tests wait on what the server saw, not on a clock. */
let serverEvents: EventEmitter;

/** Resolves once `pred` holds, re-checked on each server event (the jest timeout bounds the wait). */
function until(pred: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (!pred()) return;
      serverEvents.off('change', check);
      resolve();
    };
    serverEvents.on('change', check);
    check();
  });
}

function file(name: string, bytes: number): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(bytes, 7));
  return p;
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blob-uploader-'));
  received = [];
  statuses = [];
  serverEvents = new EventEmitter();
  server = http.createServer((req, res) => {
    const r: Received = { bytes: 0, contentLength: req.headers['content-length'], chunks: 0, firstAt: 0, lastAt: 0, aborted: false, ended: false, closed: false };
    received.push(r);
    serverEvents.emit('change');
    req.on('data', (d: Buffer) => {
      r.bytes += d.length;
      r.chunks += 1;
      if (!r.firstAt) r.firstAt = Date.now();
      r.lastAt = Date.now();
      serverEvents.emit('change');
    });
    req.on('aborted', () => { r.aborted = true; serverEvents.emit('change'); });
    req.on('close', () => { r.closed = true; serverEvents.emit('change'); });
    req.on('end', () => {
      r.ended = true;
      serverEvents.emit('change');
      const status = statuses.shift() ?? 200;
      res.writeHead(status);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/blob`;
  uploader = new BlobUploader();
});
afterEach(async () => {
  uploader.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  removeTempDir(dir);
  jest.restoreAllMocks();
});

describe('D-089 phase 1: the streaming uploader', () => {
  it('streams from the child: the parent never reads the file; the body arrives whole with its Content-Length', async () => {
    const readFile = jest.spyOn(fs.promises, 'readFile');
    const p = file('a.wav', 3 * 1024 * 1024);
    await uploader.put(url, p);
    expect(received).toHaveLength(1);
    expect(received[0].bytes).toBe(3 * 1024 * 1024);
    expect(received[0].contentLength).toBe(String(3 * 1024 * 1024));
    expect(received[0].chunks).toBeGreaterThan(1);
    expect(readFile).not.toHaveBeenCalled();
    expect(uploader.pid()).not.toBe(process.pid);
  }, 30_000); // S-534: a nice-19 background-QoS child is slow under a loaded suite; the assertions above are the proof, not its speed

  it('runs at the lowest OS priority', async () => {
    // Read as soon as the child is there: how fast it then uploads at that priority is the computer's affair.
    void uploader.put(url, file('b.wav', 1024)).catch(() => undefined);
    while (uploader.pid() === null) await new Promise((r) => setImmediate(r));
    expect(os.getPriority(uploader.pid() as number)).toBe(19);
  });

  it('honours a cap (bytes/s): never faster, and a file with more of it is through while one with less is still on its way', async () => {
    const started = Date.now();
    const slow = uploader.put(url, file('slow.wav', 4 * 1024 * 1024), { capBps: 256 * 1024 }); // 16 s
    const cut = expect(slow).rejects.toBeInstanceOf(UploadAbortedError);
    await until(() => (received[0]?.bytes ?? 0) > 0);
    await uploader.put(url, file('c.wav', 4 * 1024 * 1024), { capBps: 2 * 1024 * 1024 }); // 2 s
    expect(Date.now() - started).toBeGreaterThanOrEqual(1800); // 90 % (the first chunk goes at once); a busy computer only adds time
    expect(received.map(({ ended }) => ended)).toEqual([false, true]);
    uploader.abortAll();
    await cut;
  }, 40_000);

  it('aborts at once on its signal — rejects UploadAbortedError, not retried, the server sees the request cut', async () => {
    const total = 4 * 1024 * 1024; // at 512 KB/s the whole body would take ~8 s
    const controller = new AbortController();
    const put = uploader.put(url, file('d.wav', total), { capBps: 512 * 1024, signal: controller.signal });
    await until(() => received.length > 0 && received[0].bytes > 0); // under way: the server has the first bytes
    expect(received).toHaveLength(1);
    controller.abort();
    await expect(put).rejects.toBeInstanceOf(UploadAbortedError);
    await until(() => received[0].closed); // the server sees the request end ...
    expect(received[0].ended).toBe(false); // ... cut, not completed
    // "At once" as behaviour, not a stopwatch: the paced body stopped within a few chunks of the abort,
    // far short of its end (the body is 16 chunks of UPLOAD_CHUNK_BYTES; abort lands after ~1).
    expect(UPLOAD_CHUNK_BYTES).toBe(256 * 1024);
    expect(received[0].bytes).toBeLessThanOrEqual(8 * UPLOAD_CHUNK_BYTES);
    const cutAt = received[0].bytes;
    await new Promise((r) => setTimeout(r, 300));
    expect(received).toHaveLength(1); // not retried
    expect(received[0].bytes).toBe(cutAt); // and nothing more arrives
  }, 30_000);

  it('abortAll stops every in-flight upload', async () => {
    const a = uploader.put(url, file('e1.wav', 2 * 1024 * 1024), { capBps: 256 * 1024 });
    const b = uploader.put(url, file('e2.wav', 2 * 1024 * 1024), { capBps: 256 * 1024 });
    // S-534: both in flight (the server has bytes of each), not "300 ms have passed": abortAll only reaches jobs the child holds
    await until(() => received.length === 2 && received.every((r) => r.bytes > 0));
    uploader.abortAll();
    await expect(a).rejects.toBeInstanceOf(UploadAbortedError);
    await expect(b).rejects.toBeInstanceOf(UploadAbortedError);
    await until(() => received.every((r) => r.closed));
    expect(received.map((r) => r.ended)).toEqual([false, false]); // both cut short (8 s each at this cap)
  }, 30_000);

  it('a 500 is retried (then succeeds); a 403 is not', async () => {
    statuses = [500];
    await uploader.put(url, file('f.wav', 1024));
    expect(received).toHaveLength(2);
    received = [];
    statuses = [403];
    await expect(uploader.put(url, file('g.wav', 1024))).rejects.toMatchObject({ status: 403 }); // D-089 2a: the status travels (an expired URL → re-begin)
    expect(received).toHaveLength(1);
  }, 15000);
});
