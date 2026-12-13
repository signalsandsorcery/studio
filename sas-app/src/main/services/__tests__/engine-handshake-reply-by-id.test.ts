/**
 * @jest-environment node
 *
 * #568: a fresh socket's reply is read by its id. The core sends its `event.*` notifications (no id) to every client,
 * a fresh one included, so an event can arrive before the reply. Taken as the reply it read as "no result": the
 * identity check refused a live core (the Windows packaged smoke's intermittent start failure). Here a local server
 * plays the core: an event line first, then the reply, in one chunk and in separate chunks.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import * as net from 'net';
import { requestOverFreshSocket } from '../engine-handshake';
import { ReplyReader } from '../engine-reply-reader';

const EVENT = JSON.stringify({ jsonrpc: '2.0', method: 'event.pluginHostStarted', params: { pid: 1 } });
const REPLY = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { version: 'sas-core 0.1.0', engine: 'sas-core' } });

let server: net.Server | null = null;

afterEach(async () => {
  const s = server;
  server = null;
  if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
});

/** A server that answers the first request line with `chunks`, written `gapMs` apart. */
function serve(chunks: string[], gapMs = 0): Promise<number> {
  return new Promise<number>((resolve) => {
    server = net.createServer((sock) => {
      sock.once('data', async () => {
        for (const c of chunks) {
          sock.write(c);
          if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve((server!.address() as net.AddressInfo).port));
  });
}

describe('#568: the reply by its id, never an event', () => {
  it('an event line before the reply, in one chunk: the reply is read', async () => {
    const port = await serve([`${EVENT}\n${REPLY}\n`]);
    const r = await requestOverFreshSocket(port, 'system.version', {}, 3000);
    expect(r).toEqual({ ok: true, result: { version: 'sas-core 0.1.0', engine: 'sas-core' } });
  });

  it('an event line, then the reply in a later chunk: the reply is read', async () => {
    const port = await serve([`${EVENT}\n`, `${EVENT}\n`, `${REPLY}\n`], 20);
    const r = await requestOverFreshSocket(port, 'system.version', {}, 3000);
    expect(r).toEqual({ ok: true, result: { version: 'sas-core 0.1.0', engine: 'sas-core' } });
  });

  it('an error reply after an event is still the error', async () => {
    const err = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'no such method' } });
    const port = await serve([`${EVENT}\n${err}\n`]);
    const r = await requestOverFreshSocket(port, 'system.methods', {}, 3000);
    expect(r).toEqual({ ok: false, error: 'system.methods: no such method', code: -32601 });
  });

  it('only events and no reply: no reply within the timeout (never an empty success)', async () => {
    const port = await serve([`${EVENT}\n`]);
    const r = await requestOverFreshSocket(port, 'system.version', {}, 300);
    expect(r.ok).toBe(false);
  });
});

describe('ReplyReader', () => {
  it('skips notifications and other ids, returns the reply to its id', () => {
    const rr = new ReplyReader(1);
    expect(rr.push(`${EVENT}\n`)).toBeNull();
    expect(rr.push(JSON.stringify({ jsonrpc: '2.0', id: 2, result: 'other' }) + '\n')).toBeNull();
    expect(rr.push(REPLY.slice(0, 10))).toBeNull();
    expect(rr.push(`${REPLY.slice(10)}\n`)).toEqual({ kind: 'reply', msg: JSON.parse(REPLY) });
  });

  it('refuses an unparseable line and an oversized buffer', () => {
    expect(new ReplyReader(1).push('not json\n')).toEqual({ kind: 'error', error: 'unparseable reply' });
    expect(new ReplyReader(1, 8).push('0123456789')).toEqual({ kind: 'error', error: 'reply larger than 8 bytes' });
  });
});
