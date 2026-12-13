/**
 * @jest-environment node
 *
 * S-327 (O0, D-137): the health ping rides the client's ONE engine socket. Against a real local TCP
 * "engine" that, like the real one, answers `system.ping` at once (its reader thread) while another
 * request waits on a held message thread:
 *   - many pings, ONE connection (no connect/disconnect pair per ping — S256 #7);
 *   - a pong arrives while a long handler is still running, and that handler's reply still lands;
 *   - no socket → `no-link` (nothing sent); no pong in budget → `missed`; a retired client → `no-link`;
 *   - the seam: no pinger → `no-link`, a throwing pinger → `missed`.
 */
import * as net from 'net';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

import { EngineClientCore } from '../engine-client-core';
import type { BridgeResult } from '../bridge-interface';
import { pingOverSharedLink, setSharedLinkPinger } from '../shared-link-ping';

class TestEngine extends EngineClientCore {
  constructor(port: number) {
    super({ enginePort: port });
  }
  open(): Promise<void> {
    return this.connect();
  }
  call<T>(method: string, timeoutMs = 5000): Promise<BridgeResult<T>> {
    return this.callMethod<T>(method, {}, 0, timeoutMs);
  }
}

/**
 * A fake engine: `system.ping` is answered on arrival with the stall facts (the reader-thread fast path);
 * `slow.handler` is held until released (a long handler on the message thread); `silent` never pings back.
 */
class FakeEngine {
  server: net.Server;
  conns = new Set<net.Socket>();
  accepted = 0;
  pingsAnswered = 0;
  answerPings = true;
  stallMs = 0;
  private held: Array<() => void> = [];

  constructor() {
    this.server = net.createServer((sock) => {
      this.accepted += 1;
      this.conns.add(sock);
      sock.on('close', () => this.conns.delete(sock));
      let buf = '';
      sock.on('data', (d) => {
        buf += d.toString();
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const req = JSON.parse(line) as { id: number; method: string };
          const reply = (result: unknown): void => {
            sock.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
          };
          if (req.method === 'system.ping') {
            if (!this.answerPings) continue;
            this.pingsAnswered += 1;
            reply({ pong: true, messageThreadStallMs: this.stallMs, pendingRequests: this.held.length, runningMethod: null });
          } else if (req.method === 'slow.handler') {
            this.held.push(() => reply({ done: true }));
          } else {
            reply({ echo: req.method });
          }
        }
      });
    });
  }
  listen(): Promise<number> {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => resolve((this.server.address() as net.AddressInfo).port)));
  }
  releaseHeld(): void {
    for (const r of this.held.splice(0)) r();
  }
  close(): Promise<void> {
    for (const c of this.conns) c.destroy();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

let fake: FakeEngine;
let engine: TestEngine;

beforeEach(async () => {
  fake = new FakeEngine();
  const port = await fake.listen();
  engine = new TestEngine(port);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  await engine.shutdown();
  await fake.close();
  setSharedLinkPinger(null);
  jest.restoreAllMocks();
});

describe('S-327: pingLiveness rides the existing engine connection', () => {
  it('twenty pings, one connection', async () => {
    await engine.open();
    for (let i = 0; i < 20; i++) {
      const outcome = await engine.pingLiveness(2000);
      expect(outcome.kind).toBe('answered');
    }
    expect(fake.accepted).toBe(1);
    expect(fake.pingsAnswered).toBe(20);
  });

  it('a pong arrives while a long handler holds the message thread, with the stall facts; the handler reply still lands', async () => {
    await engine.open();
    fake.stallMs = 30_000;
    const slow = engine.call<{ done: boolean }>('slow.handler');

    const outcome = await engine.pingLiveness(2000);
    expect(outcome).toEqual({ kind: 'answered', pong: { messageThreadStallMs: 30_000, pendingRequests: 1 } });

    fake.releaseHeld();
    const reply = await slow;
    expect(reply).toEqual({ ok: true, data: { done: true } });
    expect(fake.accepted).toBe(1);
  });

  it('no socket yet: no-link, and nothing is sent or connected', async () => {
    const outcome = await engine.pingLiveness(2000);
    expect(outcome).toEqual({ kind: 'no-link' });
    expect(fake.accepted).toBe(0);
  });

  it('sent but unanswered within the budget: missed', async () => {
    await engine.open();
    fake.answerPings = false;
    const outcome = await engine.pingLiveness(150);
    expect(outcome).toEqual({ kind: 'missed' });
  });

  it('a retired client (shut down) is no-link, never a reconnect', async () => {
    await engine.open();
    expect((await engine.pingLiveness(2000)).kind).toBe('answered'); // the engine has accepted us
    await engine.shutdown();
    const outcome = await engine.pingLiveness(2000);
    expect(outcome).toEqual({ kind: 'no-link' });
    expect(fake.accepted).toBe(1);
  });

  it('reports its port', () => {
    expect(engine.enginePort()).toBe((fake.server.address() as net.AddressInfo).port);
  });
});

describe('S-327: the shared-link seam', () => {
  it('no registered pinger: no-link', async () => {
    setSharedLinkPinger(null);
    expect(await pingOverSharedLink(9998, 2000)).toEqual({ kind: 'no-link' });
  });

  it('a pinger that throws is a miss, never an exception', async () => {
    setSharedLinkPinger(async () => {
      throw new Error('boom');
    });
    expect(await pingOverSharedLink(9998, 2000)).toEqual({ kind: 'missed' });
  });

  it('passes the port and budget through', async () => {
    const seen: Array<[number, number]> = [];
    setSharedLinkPinger(async (port, timeoutMs) => {
      seen.push([port, timeoutMs]);
      return { kind: 'answered', pong: { messageThreadStallMs: null, pendingRequests: null } };
    });
    await pingOverSharedLink(10200, 2000);
    expect(seen).toEqual([[10200, 2000]]);
  });
});
