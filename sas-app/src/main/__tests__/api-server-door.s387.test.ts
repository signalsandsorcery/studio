/**
 * @jest-environment node
 *
 * S-387 through the real HTTP door: tokens verify WHO is calling without changing the gating, compat vs strict
 * mode, the intent id on /execute, /whoami, /intents, SSE frame ids + replay, and the manifest's new fields.
 * The registry is real (a test tool is registered); the engine and project binding are mocked.
 */
import http from 'http';
import net, { type AddressInfo } from 'net';

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => null },
}));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve({ getSceneList: async () => ({ ok: true, data: [] }), getTrackList: async () => ({ ok: true, data: [] }), onEvent: () => () => {} }),
}));

import { SASApiServer } from '../api-server';
import { ToolRegistry } from '../services/tool-registry';
import { ApiDoor } from '../services/api-door';
import { IntentLog, MemoryIntentStore } from '../services/intent-log';
import { EventStream } from '../services/event-stream';
import { makeDomainEvent } from '../../shared/types/domain-events';
import type { OperationResult } from '../../shared/types/tool-registry.types';

interface Res { status: number; body: string; headers: http.IncomingHttpHeaders }

function request(port: number, method: string, path: string, data?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = data === undefined ? undefined : JSON.stringify(data);
    const req = http.request(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}), ...headers },
    }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Read SSE frames until `count` frames (excluding comments) arrived, then close. */
function readSse(port: number, path: string, headers: Record<string, string>, count: number): Promise<Array<{ id?: string; event: string; data: unknown }>> {
  return new Promise((resolve, reject) => {
    const frames: Array<{ id?: string; event: string; data: unknown }> = [];
    let buf = '';
    const req = http.get(`http://127.0.0.1:${port}${path}`, { headers }, (res) => {
      res.on('data', (c: Buffer) => {
        buf += c.toString();
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (block.startsWith(':')) continue;
          const f: { id?: string; event: string; data: unknown } = { event: '', data: null };
          for (const line of block.split('\n')) {
            if (line.startsWith('id: ')) f.id = line.slice(4);
            else if (line.startsWith('event: ')) f.event = line.slice(7);
            else if (line.startsWith('data: ')) f.data = JSON.parse(line.slice(6)) as unknown;
          }
          frames.push(f);
          if (frames.length >= count) {
            req.destroy();
            resolve(frames);
            return;
          }
        }
      });
    });
    req.on('error', (e) => (frames.length >= count ? undefined : reject(e)));
    setTimeout(() => { req.destroy(); resolve(frames); }, 2000);
  });
}

describe('the S-387 door over HTTP', () => {
  let server: SASApiServer;
  let port = 0;
  let token = '';

  beforeAll((done) => {
    IntentLog.resetForTests(new MemoryIntentStore());
    EventStream.resetForTests({ streamId: 'http387' });
    ApiDoor.resetForTests();
    token = ApiDoor.getInstance().ensureCliToken().token;
    const registry = ToolRegistry.getInstance();
    registry.clear();
    registry.register({
      name: 'door_touch',
      description: 'test tool',
      inputSchema: { type: 'object', properties: { sceneId: { type: 'string' } }, required: [] },
      emits: ['scene:activated'],
      category: 'test',
      handler: async (p: Record<string, unknown>): Promise<OperationResult> => ({
        success: true, action: 'door_touch', message: 'ok', events: [makeDomainEvent('scene:activated', { sceneId: String(p.sceneId ?? 's') })],
      }),
    });
    registry.register({ name: 'door_peek', description: 'read', inputSchema: { type: 'object', properties: {}, required: [] }, readOnly: true, handler: async () => ({ success: true, action: 'door_peek', message: 'ok' }) });
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const free = (probe.address() as AddressInfo).port;
      probe.close(() => {
        process.env.SAS_API_PORT = String(free);
        process.env.SAS_API_AUTH = 'compat';
        server = new SASApiServer();
        server.start();
        setTimeout(() => { port = server.getPort(); done(); }, 200);
      });
    });
  });

  afterAll(() => {
    server.stop();
    delete process.env.SAS_API_PORT;
    delete process.env.SAS_API_AUTH;
  });

  const lastIntent = (): Record<string, unknown> => {
    const rows = IntentLog.getInstance().query({});
    return rows[rows.length - 1] as unknown as Record<string, unknown>;
  };

  it('a port that another program has is never published: only the one the door opened on', async () => {
    const write = jest.spyOn(ApiDoor.getInstance(), 'writeDiscoveryFile').mockReturnValue('(not written)');
    process.env.SAS_API_PORT = String(port); // the running server's
    const second = new SASApiServer();
    const timers = jest.spyOn(global, 'setInterval'), ended = jest.spyOn(global, 'clearInterval');
    second.enableDiscoveryFile();
    second.start();
    try {
      for (let i = 0; i < 100 && write.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 100));
      expect(second.getPort()).toBeGreaterThan(port);
      expect(write.mock.calls.map(([door]) => door.port)).toEqual([second.getPort()]);
      second.stop();
      const cleanups = timers.mock.results.filter((_, i) => timers.mock.calls[i]![1] === 1_800_000).map((made) => made.value);
      expect(cleanups.length).toBeGreaterThan(1);
      const cleared = ended.mock.calls.map(([timer]) => timer);
      expect(cleanups.filter((timer) => !cleared.includes(timer))).toEqual([]); // no clean-up timer stays behind
    } finally {
      timers.mockRestore();
      ended.mockRestore();
      second.stop();
      write.mockRestore();
    }
  });

  it('compat: a tokenless call is an unverified Actor with today\'s provenance (agent by default)', async () => {
    const res = await request(port, 'POST', '/api/v1/execute', { action: 'door_touch', params: {} });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { data: OperationResult; intentId: string };
    expect(body.data.events?.[0]).toMatchObject({ provenance: 'agent', actor: { participantId: 'anonymous:http', verified: false }, intentId: body.intentId });
    expect(res.headers['x-sas-intent-id']).toBe(body.intentId);
    expect(lastIntent()).toMatchObject({ intentId: body.intentId, tool: 'door_touch', status: 'applied' });
  });

  it('a valid token verifies the participant and keeps the header-derived gating', async () => {
    const plain = await request(port, 'POST', '/api/v1/execute', { action: 'door_touch' }, { Authorization: `Bearer ${token}` });
    expect(JSON.parse(plain.body).data.events[0]).toMatchObject({ provenance: 'agent', actor: { participantId: 'local:cli-door', verified: true, surface: 'http' } });
    const cli = await request(port, 'POST', '/api/v1/execute', { action: 'door_touch' }, { Authorization: `Bearer ${token}`, 'X-Provenance': 'cli' });
    expect(JSON.parse(cli.body).data.events[0]).toMatchObject({ provenance: 'cli', actor: { participantId: 'local:cli-door', verified: true, surface: 'cli' } });
    expect(plain.headers['x-sas-auth-warning']).toBeUndefined();
    // Unauthenticated callers cannot spoof X-Provenance (SAS-012)
    const spoof = await request(port, 'POST', '/api/v1/execute', { action: 'door_touch' }, { 'X-Provenance': 'cli' });
    expect(JSON.parse(spoof.body).data.events[0]).toMatchObject({ provenance: 'agent', actor: { verified: false } });
  });

  it('compat: an unknown token is served unverified with a warning header, never 401', async () => {
    const res = await request(port, 'POST', '/api/v1/execute', { action: 'door_touch' }, { Authorization: 'Bearer stale' });
    expect(res.status).toBe(200);
    expect(res.headers['x-sas-auth-warning']).toBe('unknown-token');
    expect(JSON.parse(res.body).data.events[0].actor.verified).toBe(false);
  });

  it('read-only executes carry no intent id', async () => {
    const res = await request(port, 'POST', '/api/v1/execute', { action: 'door_peek' }, { Authorization: `Bearer ${token}` });
    expect(JSON.parse(res.body).intentId).toBeUndefined();
    expect(res.headers['x-sas-intent-id']).toBeUndefined();
  });

  it('/whoami reports the Actor, its legacy provenance and the mode', async () => {
    const res = await request(port, 'GET', '/api/v1/whoami', undefined, { Authorization: `Bearer ${token}`, 'X-SAS-Run-Id': 'run_9' });
    expect(JSON.parse(res.body).data).toMatchObject({
      actor: { participantId: 'local:cli-door', verified: true, runId: 'run_9' },
      legacyProvenance: 'agent',
      auth: 'compat',
      intentLogDurable: false,
      streamId: 'http387',
    });
  });

  it('/intents lists the log after a seq', async () => {
    const all = JSON.parse((await request(port, 'GET', '/api/v1/intents?project=all')).body).data.intents as Array<{ seq: number; tool: string }>;
    expect(all.length).toBeGreaterThanOrEqual(3);
    const after = JSON.parse((await request(port, 'GET', `/api/v1/intents?project=all&since=${all[0].seq}`)).body).data.intents as unknown[];
    expect(after).toHaveLength(all.length - 1);
  });

  it('SSE: frames carry ids; a reconnect with Last-Event-ID replays what was missed', async () => {
    const first = await request(port, 'POST', '/api/v1/execute', { action: 'door_touch', params: { sceneId: 'mark' } });
    const intentId = JSON.parse(first.body).intentId as string;
    // The domain event of that call and its mutation frame are in the ring; replay from before them.
    const ring = EventStream.getInstance().since('http387:0').frames;
    const domain = ring.find((f) => f.channel === 'domainEvent' && (f.data as { intentId?: string }).intentId === intentId);
    expect(domain).toBeDefined();
    const before = `http387:${(domain?.seq ?? 1) - 1}`;
    const frames = await readSse(port, '/api/v1/events/stream', { 'Last-Event-ID': before }, 3);
    expect(frames[0]).toMatchObject({ event: 'stream', data: { streamId: 'http387' } });
    expect(frames[0].id).toBeUndefined();
    expect(frames[1]).toMatchObject({ event: 'domainEvent', id: `http387:${domain?.seq}` });
    expect((frames[1].data as { intentId: string }).intentId).toBe(intentId);
    expect(frames[2].event).toBe('mutation');
  });

  it('SSE: a position from another boot is announced as a replay gap', async () => {
    const frames = await readSse(port, '/api/v1/events/stream?since=deadbeef:5', {}, 2);
    expect(frames[1]).toMatchObject({ event: 'replay-gap', data: { reason: 'restarted', streamId: 'http387' } });
  });

  it('the manifest carries readOnly / asyncJob / category', async () => {
    const tools = JSON.parse((await request(port, 'GET', '/api/v1/actions?all=true')).body).data as Array<Record<string, unknown>>;
    expect(tools.find((t) => t.name === 'door_peek')).toMatchObject({ readOnly: true });
    expect(tools.find((t) => t.name === 'door_touch')).toMatchObject({ category: 'test' });
  });

  it('strict mode: no or unknown token → 401; /health stays open; a valid token passes', async () => {
    process.env.SAS_API_AUTH = 'strict';
    try {
      expect((await request(port, 'POST', '/api/v1/execute', { action: 'door_touch' })).status).toBe(401);
      expect((await request(port, 'GET', '/api/v1/actions', undefined, { Authorization: 'Bearer nope' })).status).toBe(401);
      expect((await request(port, 'GET', '/api/v1/health')).status).toBe(200);
      expect((await request(port, 'POST', '/api/v1/execute', { action: 'door_touch' }, { Authorization: `Bearer ${token}` })).status).toBe(200);
      const sse = await readSse(port, `/api/v1/events/stream?access_token=${token}`, {}, 1);
      expect(sse[0].event).toBe('stream');
    } finally {
      delete process.env.SAS_API_AUTH;
    }
  });
});
