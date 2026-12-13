/**
 * @jest-environment node
 *
 * S-211: ONE engine socket per client, ever. In Steve's session a dropped link was healed by every
 * failing call at once — 274 live sockets, all feeding one newline buffer, so engine events landed
 * inside multi-megabyte replies ("Failed to parse response") and every event was handled ×N. Against
 * a real local TCP "engine": a drop + 20 concurrent calls → exactly one new socket; a replaced
 * socket's late data is never heard; a retired instance never reconnects; the gauge logs past its
 * bound; a down engine gets bounded reconnect attempts, never a tight loop.
 */
import * as net from 'net';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

import { EngineClientCore } from '../engine-client-core';
import type { BridgeResult } from '../bridge-interface';

class TestEngine extends EngineClientCore {
  constructor(port: number) {
    super({ enginePort: port });
    this.reconnectDelayMs = 30;
  }
  open(): Promise<void> {
    return this.connect();
  }
  call<T>(method: string, params: Record<string, unknown> = {}): Promise<BridgeResult<T>> {
    return this.callMethod<T>(method, params, 0, 2000);
  }
}

/** A fake engine: newline JSON-RPC, answers every request with {echo: method}; can drop or stream. */
class FakeEngine {
  server: net.Server;
  conns = new Set<net.Socket>();
  accepted = 0;
  /** Requests are answered unless this is false. */
  answer = true;
  /** A custom reply writer (e.g. chunked) for one method. */
  replies = new Map<string, (sock: net.Socket, id: number) => void>();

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
          if (!this.answer) continue;
          const custom = this.replies.get(req.method);
          if (custom) custom(sock, req.id);
          else sock.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { echo: req.method } }) + '\n');
        }
      });
    });
  }
  listen(): Promise<number> {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => resolve((this.server.address() as net.AddressInfo).port)));
  }
  dropAll(): void {
    for (const c of this.conns) c.destroy();
  }
  broadcast(event: string, params: Record<string, unknown> = {}): void {
    for (const c of this.conns) c.write(JSON.stringify({ jsonrpc: '2.0', method: `event.${event}`, params }) + '\n');
  }
  close(): Promise<void> {
    this.dropAll();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

const settle = (ms = 60): Promise<void> => new Promise((r) => setTimeout(r, ms));

let fake: FakeEngine;
let port: number;
const engines: TestEngine[] = [];
const make = (): TestEngine => {
  const e = new TestEngine(port);
  engines.push(e);
  return e;
};

beforeEach(async () => {
  fake = new FakeEngine();
  port = await fake.listen();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const e of engines.splice(0)) await e.shutdown();
  await fake.close();
  jest.restoreAllMocks();
});

describe('S-211: one socket per client', () => {
  it('a drop, then 20 concurrent calls: ONE new socket, every call answered, one live socket', async () => {
    const eng = make();
    await eng.open();
    await settle();
    expect(fake.accepted).toBe(1);
    fake.dropAll();
    await settle();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => eng.call<{ echo: string }>(`thing.get${i}`)));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(fake.accepted).toBe(2); // the original + exactly one reconnect
    expect(fake.conns.size).toBe(1);
    expect(EngineClientCore.liveSocketCount()).toBe(1);
  });

  it('concurrent connect() calls share one socket', async () => {
    const eng = make();
    await Promise.all([eng.open(), eng.open(), eng.open()]);
    await settle();
    expect(fake.accepted).toBe(1);
  });

  it('a replaced socket is deaf: its late event never reaches the client, and a multi-chunk reply parses', async () => {
    const eng = make();
    const events: string[] = [];
    eng.onEvent((e) => {
      events.push(e.eventName);
    });
    await eng.open();
    await settle(); // the server has the connection before it drops it
    const old = (eng as unknown as { socket: net.Socket }).socket;
    fake.dropAll();
    await settle();
    await eng.call('thing.get'); // heals: a new socket
    expect(fake.accepted).toBe(2);
    expect((eng as unknown as { socket: net.Socket }).socket).not.toBe(old);
    // The old socket object emitting data now (as a leaked one would) must change nothing.
    old.emit('data', Buffer.from('{"jsonrpc":"2.0","method":"event.leaked","params":{}}\n{"id":'));
    // A big reply in three chunks, with an event between two whole messages, on the CURRENT socket.
    const big = 'A'.repeat(300_000);
    fake.replies.set('plugin.getRawState', (sock, id) => {
      const msg = JSON.stringify({ jsonrpc: '2.0', id, result: { state: big } }) + '\n';
      sock.write(msg.slice(0, 100_000));
      setTimeout(() => sock.write(msg.slice(100_000, 200_000)), 10);
      setTimeout(() => sock.write(msg.slice(200_000)), 20);
    });
    const got = await eng.call<{ state: string }>('plugin.getRawState');
    expect(got).toMatchObject({ ok: true });
    expect(got.ok && got.data?.state.length).toBe(300_000);
    // The event belongs between complete messages, so wait for the actual reply.
    fake.broadcast('arrangementLevels');
    await settle();
    expect(events).toEqual(['arrangementLevels']); // once, and never the leaked one
  });

  it('a retired instance (closeSocket — the shared manager replaced it) never reconnects', async () => {
    const eng = make();
    await eng.open();
    eng.closeSocket();
    const r = await eng.call('thing.get');
    expect(r.ok).toBe(false);
    await settle();
    expect(fake.accepted).toBe(1);
  });

  it('the gauge: past MAX_LIVE_SOCKETS live sockets, an invariant error names the leak', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    for (let i = 0; i < EngineClientCore.MAX_LIVE_SOCKETS + 1; i++) await make().open();
    expect(EngineClientCore.liveSocketCount()).toBe(EngineClientCore.MAX_LIVE_SOCKETS + 1);
    expect(err.mock.calls.some((c) => String(c[0]).includes('invariant') && String(c[0]).includes('S-211'))).toBe(true);
  });

  it('an engine that stays down: ONE bounded reconnect for many failed calls — never a tight loop', async () => {
    const eng = make();
    await eng.open();
    const opens = jest.spyOn(EngineClientCore.prototype as unknown as { openSocket: () => Promise<void> }, 'openSocket');
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await fake.close();
    await settle();
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 10 }, () => eng.call('thing.get')));
    expect(results.every((r) => !r.ok)).toBe(true);
    // Each call allows 2 attempts, but they share the reconnects: far fewer than 10 × 2, each after the delay.
    expect(opens.mock.calls.length).toBeLessThanOrEqual(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
  });
});
