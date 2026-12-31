/**
 * @jest-environment node
 *
 * S-392 through the real HTTP door: /api/v1/runs (start / get / events / end / list) over the run tools and a
 * temp-dir RunRecorder; X-SAS-Run-Id validated against open runs (unknown → a warning header, never 401, the call
 * still runs); run:* events on the SSE stream; GET /api/v1/consent (read-only ledger view).
 */
import http from 'http';
import net, { type AddressInfo } from 'net';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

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
import { RunRecorder } from '../services/run-recorder';
import { ConsentLedger } from '../services/consent-ledger';
import { runTools } from '../tools/run-tools';
import { makeDomainEvent } from '../../shared/types/domain-events';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { LOCAL_OWNER_ACTOR } from '../../shared/types/actor';

/** These tests are about the routes; who may call them (by default only the holder of this boot's token) is tested in api-server-door.s387. */
process.env.SAS_API_AUTH = 'compat';
/** Only a caller that is known may say what it is. */
const cliToken = () => ({ Authorization: `Bearer ${ApiDoor.getInstance().ensureCliToken().token}` });

interface Res { status: number; body: string; headers: http.IncomingHttpHeaders }

function request(port: number, method: string, urlPath: string, data?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = data === undefined ? undefined : JSON.stringify(data);
    const req = http.request(`http://127.0.0.1:${port}${urlPath}`, {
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

function readSse(port: number, urlPath: string, count: number): Promise<Array<{ event: string; data: unknown }>> {
  return new Promise((resolve) => {
    const frames: Array<{ event: string; data: unknown }> = [];
    let buf = '';
    const req = http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
      res.on('data', (c: Buffer) => {
        buf += c.toString();
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (block.startsWith(':')) continue;
          const f: { event: string; data: unknown } = { event: '', data: null };
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) f.event = line.slice(7);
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
    req.on('error', () => resolve(frames));
    setTimeout(() => { req.destroy(); resolve(frames); }, 2000);
  });
}

describe('/api/v1/runs and run-id validation (S-392)', () => {
  let server: SASApiServer;
  let port = 0;
  let root = '';

  beforeAll((done) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-api-runs-'));
    RunRecorder.resetForTests({ rootDir: root });
    IntentLog.resetForTests(new MemoryIntentStore());
    EventStream.resetForTests({ streamId: 'http392' });
    ApiDoor.resetForTests();
    ConsentLedger.resetForTests();
    const registry = ToolRegistry.getInstance();
    registry.clear();
    registry.registerAll(runTools, { scope: 'project' });
    registry.register({
      name: 'touch_scene',
      description: 'test tool',
      inputSchema: { type: 'object', properties: {}, required: [] },
      emits: ['scene:activated'],
      handler: async (): Promise<OperationResult> => ({
        success: true, action: 'touch_scene', message: 'ok', events: [makeDomainEvent('scene:activated', { sceneId: 's1' })],
      }),
    });
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const free = (probe.address() as AddressInfo).port;
      probe.close(() => {
        process.env.SAS_API_PORT = String(free);
        server = new SASApiServer();
        server.start();
        setTimeout(() => { port = server.getPort(); done(); }, 200);
      });
    });
  });

  afterAll(() => {
    server.stop();
    delete process.env.SAS_API_PORT;
    RunRecorder.resetForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('start → work bound by X-SAS-Run-Id → get / events → end, recorded under the temp root', async () => {
    const started = await request(port, 'POST', '/api/v1/runs', { goalId: 'goal_1', label: 'demo' }, { ...cliToken(), 'X-Provenance': 'cli' });
    expect(started.status).toBe(200);
    const sb = JSON.parse(started.body) as { data: OperationResult; intentId: string };
    expect(sb.data.success).toBe(true);
    const runId = (sb.data.changes as { runId: string }).runId;
    expect(runId).toMatch(/^run_/);
    expect(started.headers['x-sas-intent-id']).toBe(sb.intentId);
    expect(fs.existsSync(path.join(root, runId, 'metadata.json'))).toBe(true);

    const work = await request(port, 'POST', '/api/v1/execute', { action: 'touch_scene' }, { 'X-SAS-Run-Id': runId });
    expect(work.status).toBe(200);
    expect(work.headers['x-sas-run-warning']).toBeUndefined();
    expect(JSON.parse(work.body).data.events[0].actor.runId).toBe(runId);

    const got = JSON.parse((await request(port, 'GET', `/api/v1/runs/${runId}`)).body) as { data: { changes: { run: Record<string, unknown> } } };
    expect(got.data.changes.run).toMatchObject({ runId, goalId: 'goal_1', label: 'demo', status: 'open', startedBy: { surface: 'cli' } });

    const ev = JSON.parse((await request(port, 'GET', `/api/v1/runs/${runId}/events?since=0`)).body) as {
      data: { changes: { timeline: { lines: Array<Record<string, unknown>>; next: number } } };
    };
    const kinds = ev.data.changes.timeline.lines.map((l) => `${String(l.kind)}:${String(l.attributed ?? '')}`);
    expect(kinds).toContain('event:true');
    expect(kinds).toContain('intent:true');

    const ended = await request(port, 'POST', `/api/v1/runs/${runId}/end`, { status: 'completed', note: 'ok' });
    expect(JSON.parse(ended.body).data).toMatchObject({ success: true, changes: { runId, status: 'completed' } });
    expect(fs.existsSync(path.join(root, runId, 'after.json'))).toBe(true);

    const again = JSON.parse((await request(port, 'POST', `/api/v1/runs/${runId}/end`, {})).body) as { data: OperationResult };
    expect(again.data).toMatchObject({ success: false, error: 'run_not_open' });

    const list = JSON.parse((await request(port, 'GET', '/api/v1/runs')).body) as { data: { changes: { runs: Array<{ runId: string }> } } };
    expect(list.data.changes.runs.map((r) => r.runId)).toContain(runId);

    // After it closed, a call naming it is warned about but still served.
    const late = await request(port, 'POST', '/api/v1/execute', { action: 'touch_scene' }, { 'X-SAS-Run-Id': runId });
    expect(late.status).toBe(200);
    expect(late.headers['x-sas-run-warning']).toBe('unknown-run');
  });

  it('an unknown run id is a warning header in compat mode, never 401; whoami says whether the run is open', async () => {
    const res = await request(port, 'POST', '/api/v1/execute', { action: 'touch_scene' }, { 'X-SAS-Run-Id': 'run_ghost' });
    expect(res.status).toBe(200);
    expect(res.headers['x-sas-run-warning']).toBe('unknown-run');
    expect(JSON.parse(res.body).data.success).toBe(true);
    const who = JSON.parse((await request(port, 'GET', '/api/v1/whoami', undefined, { 'X-SAS-Run-Id': 'run_ghost' })).body) as {
      data: { actor: { runId?: string }; run: { id: string; open: boolean } };
    };
    expect(who.data.actor.runId).toBe('run_ghost');
    expect(who.data.run).toEqual({ id: 'run_ghost', open: false });
  });

  it('GET of an unknown run is 404', async () => {
    expect((await request(port, 'GET', '/api/v1/runs/run_nope')).status).toBe(404);
    expect((await request(port, 'GET', '/api/v1/runs/run_nope/events')).status).toBe(404);
  });

  it('run:started / run:ended reach the SSE stream', async () => {
    const started = JSON.parse((await request(port, 'POST', '/api/v1/runs', {})).body) as { data: OperationResult };
    const runId = (started.data.changes as { runId: string }).runId;
    await request(port, 'POST', `/api/v1/runs/${runId}/end`, { status: 'aborted' });
    const frames = await readSse(port, '/api/v1/events/stream?since=http392:0', 200);
    const types = frames
      .filter((f) => f.event === 'domainEvent')
      .map((f) => f.data as { type: string; payload: { runId?: string } })
      .filter((d) => d.payload.runId === runId)
      .map((d) => d.type);
    expect(types).toEqual(['run:started', 'run:ended']);
  });

  it('GET /api/v1/consent shows the classes, the env policy and the grants (read-only)', async () => {
    process.env.SAS_HEADLESS_CONSENT = 'allow:web;deny:install';
    try {
      ConsentLedger.getInstance().grant({ participantId: 'door:x', consentClass: 'download', scope: 'session', grantedBy: LOCAL_OWNER_ACTOR });
      const body = JSON.parse((await request(port, 'GET', '/api/v1/consent')).body) as { data: Record<string, unknown> };
      expect(body.data).toMatchObject({
        classes: ['download', 'install', 'paid', 'destructive', 'shell', 'screen', 'web', 'read_local', 'capture'],
        policy: { allow: ['web'], deny: ['install'] },
        grants: [{ participantId: 'door:x', consentClass: 'download', scope: 'session' }],
        autoConsent: false,
      });
      expect((await request(port, 'POST', '/api/v1/consent', {})).status).toBe(404);
    } finally {
      delete process.env.SAS_HEADLESS_CONSENT;
    }
  });
});
