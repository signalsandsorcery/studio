/**
 * S-483: the core lifecycle methods on the real engine client, against a fake core on a loopback socket (an
 * ephemeral port, never 9998–10010). Pins the method names and params the app sends and that the core's events reach
 * the session's subscriber, through `makeCoreProjectClient`.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import * as net from 'net';
import { EngineClient } from '../../../audio-engine/engine-client';
import { makeCoreProjectClient } from '../core-project-client';

interface Rpc {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

let server: net.Server | null = null;
let engine: EngineClient | null = null;

afterEach(async () => {
  await engine?.shutdown().catch(() => undefined);
  engine = null;
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
});

async function fakeCore(answer: (rpc: Rpc, send: (msg: unknown) => void) => void): Promise<{ port: number; seen: Rpc[] }> {
  const seen: Rpc[] = [];
  server = net.createServer((sock) => {
    let buf = '';
    const send = (msg: unknown): void => {
      sock.write(`${JSON.stringify(msg)}\n`);
    };
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
        if (!line.trim()) continue;
        const rpc = JSON.parse(line) as Rpc;
        seen.push(rpc);
        answer(rpc, send);
      }
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  const port = (server!.address() as net.AddressInfo).port;
  expect(port < 9998 || port > 10010).toBe(true);
  return { port, seen };
}

describe('core project wire (fake core over a socket)', () => {
  it('sends project.open {path}, project.snapshot, project.save {}, project.saveAs {path}, project.close {} and reads the replies', async () => {
    const pkg = '/tmp/s483-wire/Song.sasproject';
    const copy = '/tmp/s483-wire/Copy.sasproject';
    const { port, seen } = await fakeCore((rpc, send) => {
      const reply = (result: unknown): void => send({ jsonrpc: '2.0', id: rpc.id, result });
      switch (rpc.method) {
        case 'project.open':
          send({ jsonrpc: '2.0', method: 'event.projectNotice', params: { kind: 'fellBack', generation: 2 } });
          reply({ success: true, path: pkg, seq: 3, committed: { generation: 2, lastSeq: 3 }, replayed: 1, mode: 'readWrite', stale: [], notices: [{ kind: 'fellBack', generation: 2 }] });
          break;
        case 'project.snapshot':
          reply({ seq: 3, committed: { generation: 2, lastSeq: 3 }, mode: 'readWrite', readOnly: null, undo: { depth: 1, redoDepth: 0 }, session: {}, stale: [], schedule: null, project: { id: 'u-w', name: 'Song', tempo: 100 } });
          break;
        case 'project.save':
          reply({ success: false, errorCode: 'SAVE_NOTHING_TO_SAVE' });
          break;
        case 'project.saveAs':
          reply({ success: true, path: copy, projectId: 'u-c', committed: { generation: 1, lastSeq: 3 }, fallback: false });
          break;
        case 'project.close':
          reply({ success: true });
          break;
        default:
          send({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } });
      }
    });
    engine = new EngineClient({ enginePort: port });
    await engine.initialize();
    const events: Array<{ name: string; params: Record<string, unknown> }> = [];
    const live = engine;
    const client = makeCoreProjectClient(
      () => Promise.resolve(live),
      (listener) => live.onEvent((e) => listener({ eventName: e.eventName, params: e.params }))
    );
    client.onEvent((name, params) => events.push({ name, params }));

    const opened = await client.open(pkg);
    expect(opened).toEqual({ ok: true, data: { path: pkg, seq: 3, committed: { generation: 2, lastSeq: 3 }, replayed: 1, mode: 'readWrite', notices: [{ kind: 'fellBack', generation: 2 }] } });
    expect(await client.snapshotHead()).toMatchObject({ ok: true, data: { project: { id: 'u-w', name: 'Song', tempo: 100 }, readOnly: null } });
    expect(await client.save()).toEqual({ ok: true, data: { nothingToSave: true } });
    expect(await client.saveAs(copy)).toMatchObject({ ok: true, data: { path: copy, projectId: 'u-c' } });
    // S-614: a clean close of a core before S-588 says nothing about `saved` (null, never false).
    expect(await client.close()).toEqual({ ok: true, data: { saved: null, refused: false, code: null, path: null, unsavedCount: null, failed: null } });

    expect(seen.map((r) => [r.method, r.params])).toEqual([
      ['project.open', { path: pkg }],
      ['project.snapshot', {}],
      ['project.save', {}],
      ['project.saveAs', { path: copy }],
      ['project.close', {}],
    ]);
    expect(events).toEqual([{ name: 'projectNotice', params: { kind: 'fellBack', generation: 2 } }]);
  });

  it('project.saveAs carries replace only when asked, reads `replaced`, and a refusal keeps its details', async () => {
    const taken = '/tmp/s483-wire/Taken.sasproject';
    const { port, seen } = await fakeCore((rpc, send) => {
      const p = rpc.params as { path?: string; replace?: unknown };
      if (rpc.method !== 'project.saveAs') return send({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } });
      if (p.path === '/tmp/s483-wire/Hfs.sasproject') {
        // As the core answers a refusal: a JSON-RPC error whose data carries the code and the details.
        return send({ jsonrpc: '2.0', id: rpc.id, error: { code: -32000, message: 'no swap here', data: { errorCode: 'SAVE_AS_REPLACE_UNSUPPORTED', details: { path: p.path, why: 'this volume has no atomic swap: choose another name' } } } });
      }
      if (p.replace !== true) return send({ jsonrpc: '2.0', id: rpc.id, error: { code: -32000, message: 'a project is there', data: { errorCode: 'SAVE_AS_EXISTS', details: { path: p.path } } } });
      return send({ jsonrpc: '2.0', id: rpc.id, result: { success: true, path: taken, projectId: 'u-c', committed: { generation: 1, lastSeq: 3 }, fallback: false, replaced: true } });
    });
    engine = new EngineClient({ enginePort: port });
    await engine.initialize();
    const live = engine;
    const client = makeCoreProjectClient(() => Promise.resolve(live), () => () => undefined);
    expect(await client.saveAs(taken)).toMatchObject({ ok: false, errorCode: 'SAVE_AS_EXISTS' });
    expect(await client.saveAs(taken, false)).toMatchObject({ ok: false, errorCode: 'SAVE_AS_EXISTS' });
    expect(await client.saveAs(taken, true)).toEqual({ ok: true, data: { path: taken, projectId: 'u-c', committed: { generation: 1, lastSeq: 3 }, fallback: false, replaced: true } });
    expect(await client.saveAs('/tmp/s483-wire/Hfs.sasproject', true)).toMatchObject({
      ok: false,
      errorCode: 'SAVE_AS_REPLACE_UNSUPPORTED',
      details: { why: 'this volume has no atomic swap: choose another name' },
    });
    expect(seen.map((r) => r.params)).toEqual([
      { path: taken },
      { path: taken },
      { path: taken, replace: true },
      { path: '/tmp/s483-wire/Hfs.sasproject', replace: true },
    ]);
  });

  it('a C++ engine (no project.saveAs) answers METHOD_NOT_FOUND, which reaches the caller typed', async () => {
    const { port } = await fakeCore((rpc, send) => send({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } }));
    engine = new EngineClient({ enginePort: port });
    await engine.initialize();
    const live = engine;
    const client = makeCoreProjectClient(() => Promise.resolve(live), () => () => undefined);
    expect(await client.saveAs('/tmp/x.sasproject')).toMatchObject({ ok: false, errorCode: 'METHOD_NOT_FOUND' });
  });
});
