/**
 * @jest-environment node
 *
 * S-393: the recording door proxy. A FAKE upstream (a local HTTP server on an ephemeral 127.0.0.1 port, never the
 * app's 9998-10010 or :7655) stands in for the app; the proxy forwards unchanged and records every /execute.
 */
import * as http from 'http';

import { parseExecuteExchange, startDoorProxy } from '../door-proxy';
import { AgentDoor } from '../drivers/types';
import { FakeDoor } from '../fake-door';

interface UpstreamHit {
  method: string | undefined;
  url: string | undefined;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function fakeUpstream(): Promise<{ url: string; hits: UpstreamHit[]; close: () => Promise<void> }> {
  const hits: UpstreamHit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url === '/api/v1/execute') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'X-SAS-Intent-Id': 'int_77' });
        res.end(JSON.stringify({ success: true, data: { success: true, action: 'scene_create', changes: { sceneId: 'scene_1' } }, intentId: 'int_77' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, data: { status: 'ok' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no address');
  return { url: `http://127.0.0.1:${address.port}`, hits, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

describe('startDoorProxy', () => {
  it('forwards every request unchanged and records /execute calls into the agent door', async () => {
    const upstream = await fakeUpstream();
    const agent = new AgentDoor(new FakeDoor(), 'run_1', 'goal_1', 'g', 'test/1');
    const proxy = await startDoorProxy({ upstream: upstream.url, agent });
    try {
      expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const res = await fetch(`${proxy.url}/api/v1/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok', 'X-SAS-Run-Id': 'run_1' },
        body: JSON.stringify({ action: 'scene_create', params: { name: 'A' } }),
      });
      expect(await res.json()).toEqual({ success: true, data: { success: true, action: 'scene_create', changes: { sceneId: 'scene_1' } }, intentId: 'int_77' });
      const health = await fetch(`${proxy.url}/api/v1/health`);
      expect(await health.json()).toEqual({ success: true, data: { status: 'ok' } });

      expect(upstream.hits.map((h) => [h.method, h.url])).toEqual([
        ['POST', '/api/v1/execute'],
        ['GET', '/api/v1/health'],
      ]);
      expect(upstream.hits[0].headers).toMatchObject({ authorization: 'Bearer tok', 'x-sas-run-id': 'run_1' });
      expect(JSON.parse(upstream.hits[0].body)).toEqual({ action: 'scene_create', params: { name: 'A' } });

      const calls = agent.calls();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ tool: 'scene_create', params: { name: 'A' }, outcome: { httpStatus: 200, envelopeOk: true, intentId: 'int_77', result: { changes: { sceneId: 'scene_1' } } } });
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('answers 502 when the app is gone, and refuses a non-http upstream', async () => {
    const agent = new AgentDoor(new FakeDoor(), 'run_1', 'goal_1', 'g', 'test/1');
    const upstream = await fakeUpstream();
    const deadUrl = upstream.url;
    await upstream.close();
    const proxy = await startDoorProxy({ upstream: deadUrl, agent });
    try {
      const res = await fetch(`${proxy.url}/api/v1/health`);
      expect(res.status).toBe(502);
    } finally {
      await proxy.close();
    }
    await expect(startDoorProxy({ upstream: 'https://example.invalid', agent })).rejects.toThrow(/http:\/\/ only/);
  });
});

describe('parseExecuteExchange', () => {
  it('reads the action, params, result, intent id and warnings; ignores a non-tool body', () => {
    const call = parseExecuteExchange(
      Buffer.from(JSON.stringify({ action: 'x', params: { a: 1 } })),
      200,
      { 'x-sas-run-warning': 'unknown-run' },
      Buffer.from(JSON.stringify({ success: true, data: { success: false, error: 'nope' } }))
    );
    expect(call).toEqual({
      tool: 'x',
      params: { a: 1 },
      outcome: { httpStatus: 200, envelopeOk: true, result: { success: false, error: 'nope' }, error: null, intentId: null, warnings: ['unknown-run'] },
    });
    expect(parseExecuteExchange(Buffer.from('nope'), 200, {}, Buffer.from('{}'))).toBeNull();
    const refused = parseExecuteExchange(Buffer.from('{"action":"zz"}'), 404, {}, Buffer.from('{"success":false,"error":"Unknown action: zz"}'));
    expect(refused?.outcome).toMatchObject({ envelopeOk: false, result: null, error: 'Unknown action: zz' });
  });
});
