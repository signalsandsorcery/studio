/**
 * S-917: a private engine core for the migration repair: one process per package, opened with `--project`, the dummy
 * device and NO plugin host (no third-party plugin is loaded or touched), its logs, crash log and render cache in the
 * caller's work folder, an OS-picked port (never the live 9998-10010). Newline-delimited JSON-RPC over TCP, the wire
 * the app speaks. Kill only what it started. It lives under scripts/, not src/: the app never opens it (the S-701
 * tripwire lists every socket opener the app ships), only the album CLI does.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import type { RepairCoreSession, RpcReply } from '../../src/main/services/migration-repair/album-repair';


export interface LabCoreOptions {
  coreBin: string;
  /** Logs, crash log, render cache and the core's HOME go here (created). */
  workDir: string;
  /** The core's TMPDIR (its unix socket lives under it: keep the path short, a socket path is at most 103 bytes). */
  tmpDir: string;
  startTimeoutMs?: number;
}

const LIVE_PORTS = { min: 9998, max: 10010 };
const OTHER_LIVE_PORTS = [7655, 19100];

export function isLivePort(port: number): boolean {
  return (port >= LIVE_PORTS.min && port <= LIVE_PORTS.max) || OTHER_LIVE_PORTS.includes(port);
}

export function labCoreArgs(packageDir: string, workDir: string): string[] {
  return [
    '--port', '0',
    '--use-dummy-device',
    '--project', packageDir,
    '--crash-log', path.join(workDir, 'crash'),
    '--log-dir', path.join(workDir, 'logs'),
    '--render-cache', path.join(workDir, 'render-cache'),
  ];
}

/** The port the core printed (`sas-core: listening on 127.0.0.1:<port>`), or null. */
export function listeningPort(text: string): number | null {
  const m = /listening on 127\.0\.0\.1:(\d+)/.exec(text);
  return m ? Number(m[1]) : null;
}

export async function openLabCore(packageDir: string, opts: LabCoreOptions): Promise<RepairCoreSession> {
  for (const d of ['crash', 'logs', 'render-cache', 'home']) fs.mkdirSync(path.join(opts.workDir, d), { recursive: true });
  fs.mkdirSync(opts.tmpDir, { recursive: true });
  const child: ChildProcess = spawn(opts.coreBin, labCoreArgs(packageDir, opts.workDir), {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: path.join(opts.workDir, 'home'), TMPDIR: opts.tmpDir },
  });
  let out = '';
  const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the core did not start in time: ${out.slice(-400)}`)), opts.startTimeoutMs ?? 60_000);
    const onData = (b: Buffer): void => {
      out += b.toString('utf8');
      const p = listeningPort(out);
      if (p !== null) {
        clearTimeout(timer);
        resolve(p);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('close', (code) => {
      clearTimeout(timer);
      reject(new Error(`the core exited (${String(code)}) before it listened: ${out.slice(-400)}`));
    });
  });
  const kill = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const late = setTimeout(() => child.kill('SIGKILL'), 10_000);
    await exited;
    clearTimeout(late);
  };
  if (isLivePort(port)) {
    await kill();
    throw new Error(`the core picked a live port (${port}); refused`);
  }
  const sock = net.connect(port, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    sock.once('connect', () => resolve());
    sock.once('error', reject);
  });
  let buf = '';
  let next = 0;
  const pending = new Map<number, (r: RpcReply) => void>();
  sock.on('data', (d: Buffer) => {
    buf += d.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as { id?: number } & RpcReply;
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        (pending.get(msg.id) as (r: RpcReply) => void)(msg);
        pending.delete(msg.id);
      }
    }
  });
  sock.on('close', () => {
    for (const [id, done] of pending) {
      pending.delete(id);
      done({ error: { code: -1, message: 'the core closed the connection' } });
    }
  });
  return {
    call(method: string, params: Record<string, unknown>): Promise<RpcReply> {
      return new Promise((resolve) => {
        const id = ++next;
        pending.set(id, resolve);
        sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    async stop(): Promise<void> {
      sock.end();
      sock.destroy();
      await kill();
    },
  };
}
