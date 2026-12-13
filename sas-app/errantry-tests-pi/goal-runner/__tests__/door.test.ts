/**
 * @jest-environment node
 *
 * S-393: the HTTP door client against a FAKE fetch (no network), the SSE parser, and door discovery.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { discoverDoor, HttpDoor, RUNNER_USER_AGENT, SseParser, type FetchLike } from '../door';

interface Seen {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: string | undefined;
}

function fakeFetch(answer: (seen: Seen) => { status?: number; json?: unknown; headers?: Record<string, string>; body?: unknown }): { fetch: FetchLike; seen: Seen[] } {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    const s: Seen = { url, method: init?.method, headers: init?.headers ?? {}, body: init?.body };
    seen.push(s);
    const a = answer(s);
    const headers = a.headers ?? {};
    return {
      status: a.status ?? 200,
      headers: { get: (name: string): string | null => headers[name] ?? null },
      json: async (): Promise<unknown> => a.json,
      text: async (): Promise<string> => JSON.stringify(a.json ?? null),
      body: a.body,
    };
  };
  return { fetch, seen };
}

describe('SseParser', () => {
  it('assembles frames across chunk boundaries, joins data lines, ignores comments, keeps non-JSON as text', () => {
    const p = new SseParser();
    const frames = [
      ...p.push(':\n\nevent: stream\ndata: {"streamId":"abc",'),
      ...p.push('"seq":3}\n\nid: abc:4\r\nevent: domainEvent\r\ndata: {"type":"scene:created",\r\ndata: "seq":4}\r\n\r\n'),
      ...p.push('data: plain text\n\n'),
    ];
    expect(frames).toEqual([
      { id: null, event: 'stream', data: { streamId: 'abc', seq: 3 } },
      { id: 'abc:4', event: 'domainEvent', data: { type: 'scene:created', seq: 4 } },
      { id: null, event: 'message', data: 'plain text' },
    ]);
  });
});

describe('HttpDoor', () => {
  it('sends the token, the run id and its User-Agent, never X-Provenance', async () => {
    const { fetch, seen } = fakeFetch(() => ({ json: { success: true, data: { success: true, changes: { a: 1 } }, intentId: 'int_1' }, headers: { 'X-SAS-Run-Warning': 'unknown-run' } }));
    const door = new HttpDoor({ url: 'http://127.0.0.1:7655/', token: 'sas_tok', fetchImpl: fetch });
    const out = await door.execute('scene_create', { name: 'A' }, { runId: 'run_x', userAgent: 'agent/1' });
    expect(seen[0].url).toBe('http://127.0.0.1:7655/api/v1/execute');
    expect(seen[0].headers).toEqual({ 'User-Agent': 'agent/1', 'Content-Type': 'application/json', Authorization: 'Bearer sas_tok', 'X-SAS-Run-Id': 'run_x' });
    expect(JSON.parse(seen[0].body ?? '')).toEqual({ action: 'scene_create', params: { name: 'A' } });
    expect(out).toEqual({ httpStatus: 200, envelopeOk: true, result: { success: true, changes: { a: 1 } }, error: null, intentId: 'int_1', warnings: ['unknown-run'] });
    await door.execute('x', {});
    expect(seen[1].headers).toEqual({ 'User-Agent': RUNNER_USER_AGENT, 'Content-Type': 'application/json', Authorization: 'Bearer sas_tok' });
  });

  it('reports a refused action and a transport error without throwing', async () => {
    const refused = new HttpDoor({ url: 'http://d', fetchImpl: fakeFetch(() => ({ status: 404, json: { success: false, error: 'Unknown action: nope' } })).fetch });
    expect(await refused.execute('nope', {})).toMatchObject({ httpStatus: 404, envelopeOk: false, result: null, error: 'Unknown action: nope' });
    const down = new HttpDoor({
      url: 'http://d',
      fetchImpl: async () => {
        throw new Error('connect ECONNREFUSED');
      },
    });
    expect(await down.execute('x', {})).toMatchObject({ httpStatus: 0, envelopeOk: false, error: 'connect ECONNREFUSED' });
    expect(await down.health()).toEqual({ ok: false, status: 0, error: 'connect ECONNREFUSED' });
  });

  it('reads whoami, actions and intents', async () => {
    const { fetch, seen } = fakeFetch((s) => {
      if (s.url.endsWith('/whoami')) {
        return { json: { success: true, data: { actor: { participantId: 'local:cli-door', kind: 'agent', surface: 'http', verified: true }, legacyProvenance: 'agent', auth: 'compat', intentLogDurable: true, streamId: 'abc' } } };
      }
      if (s.url.includes('/actions')) return { json: { success: true, data: [{ name: 'goal_create' }, { nope: 1 }] } };
      return { json: { success: true, data: { intents: [{ seq: 5, intentId: 'i', tool: 'scene_create' }, { bad: true }] } } };
    });
    const door = new HttpDoor({ url: 'http://d', fetchImpl: fetch });
    expect((await door.whoami()).auth).toBe('compat');
    expect(await door.actions()).toEqual([{ name: 'goal_create' }]);
    expect(seen[1].url).toBe('http://d/api/v1/actions?all=true');
    const rows = await door.intents({ since: 4, limit: 1000 });
    expect(rows.map((r) => r.seq)).toEqual([5]);
    expect(seen[2].url).toBe('http://d/api/v1/intents?since=4&project=all&limit=1000');
  });

  it('streams events from ?since= until stopped', async () => {
    const chunks = ['event: stream\ndata: {"streamId":"abc","seq":2}\n\n', 'id: abc:3\nevent: domainEvent\ndata: {"seq":3}\n\n'];
    let cancelled = false;
    const body = {
      getReader: () => ({
        read: async (): Promise<{ done: boolean; value?: Uint8Array }> => {
          const next = chunks.shift();
          if (next !== undefined) return { done: false, value: new TextEncoder().encode(next) };
          return new Promise((resolve) => {
            const t = setInterval(() => {
              if (cancelled) {
                clearInterval(t);
                resolve({ done: true });
              }
            }, 1);
          });
        },
        cancel: async (): Promise<void> => {
          cancelled = true;
        },
      }),
    };
    const { fetch, seen } = fakeFetch(() => ({ body }));
    const door = new HttpDoor({ url: 'http://d', token: 't', fetchImpl: fetch });
    const capture = await door.openEvents({ since: 'abc:2', settleMs: 5 });
    const frames = await capture.stop();
    expect(seen[0].url).toBe('http://d/api/v1/events/stream?since=abc%3A2');
    expect(seen[0].headers.Accept).toBe('text/event-stream');
    expect(frames).toEqual([
      { id: null, event: 'stream', data: { streamId: 'abc', seq: 2 } },
      { id: 'abc:3', event: 'domainEvent', data: { seq: 3 } },
    ]);
  });
});

describe('discoverDoor', () => {
  it('prefers env, then the discovery file, then the default', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's393-door-'));
    const file = path.join(dir, 'api.json');
    fs.writeFileSync(file, JSON.stringify({ url: 'http://127.0.0.1:7700', token: 'from-file' }));
    expect(discoverDoor({ SAS_API_DISCOVERY_FILE: file })).toEqual({ url: 'http://127.0.0.1:7700', token: 'from-file' });
    expect(discoverDoor({ SAS_API_DISCOVERY_FILE: file, SAS_API_URL: 'http://x', SAS_API_TOKEN: 'env' })).toEqual({ url: 'http://x', token: 'env' });
    expect(discoverDoor({ SAS_API_DISCOVERY_FILE: path.join(dir, 'missing.json') })).toEqual({ url: 'http://127.0.0.1:7655', token: undefined });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('async jobs (startAsyncJob contract) — found by the live replay', () => {
  it('waits for a jobId answer and returns the job result as the call result (data → changes)', async () => {
    const { fetch, seen } = fakeFetch((s) => {
      if (s.url.endsWith('/api/v1/execute')) {
        return { json: { success: true, data: { success: true, action: 'scene_create', message: 'started', changes: { jobId: 'job-7' } }, intentId: 'int_1' } };
      }
      return { json: { success: true, data: { id: 'job-7', status: 'completed', result: { sceneId: '12', dbSceneId: 'uuid-1' } } } };
    });
    const door = new HttpDoor({ url: 'http://d', fetchImpl: fetch });
    const out = await door.execute('scene_create', { name: 'A' }, { runId: 'run_1' });
    expect(out.job).toEqual({ jobId: 'job-7', status: 'completed' });
    expect(out.result).toMatchObject({ success: true, changes: { sceneId: '12', dbSceneId: 'uuid-1' } });
    expect(out.intentId).toBe('int_1');
    expect(seen[1].url).toBe('http://d/api/v1/jobs/job-7/wait?timeout=30000');
    expect(seen[1].headers['X-SAS-Run-Id']).toBe('run_1');
  });

  it('a failed job is a failed call; awaitJob:false returns the jobId answer untouched', async () => {
    const failing = fakeFetch((s) =>
      s.url.endsWith('/api/v1/execute')
        ? { json: { success: true, data: { success: true, action: 'x', message: 'started', changes: { jobId: 'j' } } } }
        : { json: { success: true, data: { id: 'j', status: 'failed', error: 'engine boom' } } }
    );
    const out = await new HttpDoor({ url: 'http://d', fetchImpl: failing.fetch }).execute('x', {});
    expect(out.result).toMatchObject({ success: false, error: 'engine boom' });
    expect(out.job?.status).toBe('failed');

    const raw = fakeFetch(() => ({ json: { success: true, data: { success: true, action: 'x', message: 'started', changes: { jobId: 'j' } } } }));
    const untouched = await new HttpDoor({ url: 'http://d', fetchImpl: raw.fetch }).execute('x', {}, { awaitJob: false });
    expect(untouched.result?.changes).toEqual({ jobId: 'j' });
    expect(raw.seen).toHaveLength(1);
  });
});
