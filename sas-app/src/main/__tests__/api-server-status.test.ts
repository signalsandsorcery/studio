/**
 * S-135 — GET /api/v1/status answers (it was a 404, so `sas status` always
 * failed): the api / engine / database / auth / project lines `sas status`
 * prints. The engine is PEEKED, never connected; here it reads as down.
 */
import { FOREIGN_PAGES, FROM_HERE } from './local-pages.fixture';
import http from 'http';
import os from 'os';
import { SASApiServer } from '../api-server';

/** These tests are about the routes; who may call them (by default only the holder of this boot's token) is tested in api-server-door.s387. */
process.env.SAS_API_AUTH = 'compat';

let mockLeft: { projectName: string; changes: number; cause: string } | null = null;
jest.mock('../services/core-project-session', () => ({ ...(jest.requireActual('../services/core-project-session') as object), unsavedInMemory: async () => mockLeft }));
jest.mock('../services/tool-registry', () => ({
  ToolRegistry: { getInstance: () => ({ listTools: () => [], execute: jest.fn(), has: () => false, isReadOnly: () => false, reloadsUi: () => true }) },
}));
jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1', name: 'boomfap' }) },
}));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.reject(new Error('must never be called by /status')),
  isSharedEngineConnected: () => false,
}));

function httpGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get(`http://localhost:${port}${path}`, (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        res.on('end', () => resolve({ status: res.statusCode || 0, body }));
      })
      .on('error', reject);
  });
}

describe('GET /api/v1/status (S-135)', () => {
  let server: SASApiServer;
  const PORT = 17697;

  beforeAll((done) => {
    process.env.SAS_API_PORT = String(PORT);
    server = new SASApiServer();
    server.start();
    setTimeout(done, 200);
  });
  afterAll(() => {
    server.stop();
    delete process.env.SAS_API_PORT;
  });

  const asked = (host: string, method: string, path: string, more: Record<string, string> = {}): Promise<number | undefined> => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: PORT, path, method, headers: { Host: host, ...more } }, (res) => { res.destroy(); resolve(res.statusCode); }).on('error', reject).end();
  });
  const ROUTES = [['GET', '/api/v1/health'], ['GET', '/api/v1/events/stream'], ['POST', '/api/v1/execute'], ['OPTIONS', '/api/v1/execute']] as const;

  it('refuses a page that points its own name at this computer, on every route', async () => {
    for (const host of [`evil.example:${PORT}`, 'localhost.evil.example', '192.168.1.7']) {
      expect([host, ...await Promise.all(ROUTES.map(([method, path]) => asked(host, method, path)))]).toEqual([host, 403, 403, 403, 403]);
    }
  });

  it('refuses a page from elsewhere that asks 127.0.0.1 itself, also where a route needs no body; a page of this computer and a program are served', async () => {
    const host = `127.0.0.1:${PORT}`;
    for (const page of FOREIGN_PAGES) {
      const got = await Promise.all([...ROUTES, ['POST', '/api/v1/runs'], ['POST', '/api/v1/jobs/x/cancel']].map(([method, path]) => asked(host, method!, path!, page)));
      expect([page, new Set(got)]).toEqual([page, new Set([403])]);
    }
    for (const page of FROM_HERE) expect([page, await asked(host, 'GET', '/api/v1/health', page)]).toEqual([page, 200]);
  });

  it('answers by every name of this computer, and by its network names once it was opened to the network', async () => {
    for (const host of [`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`, `host.docker.internal:${PORT}`]) expect([host, await asked(host, 'GET', '/api/v1/health')]).toEqual([host, 200]);
    const own = `${os.hostname().toLowerCase().replace(/\.local$/, '')}.local:${PORT}`;
    expect(await asked(own, 'GET', '/api/v1/health')).toBe(403);
    process.env.SAS_API_BIND_HOST = '0.0.0.0';
    try { expect(await asked(own, 'GET', '/api/v1/health')).toBe(200); } finally { delete process.env.SAS_API_BIND_HOST; }
  });

  it('quits when it is asked to by POST, after it has answered; a page from elsewhere can not', async () => {
    const quit = jest.fn();
    expect(await asked(`127.0.0.1:${PORT}`, 'POST', '/api/v1/quit')).toBe(503);
    server.setQuit(quit);
    expect(await asked(`127.0.0.1:${PORT}`, 'POST', '/api/v1/quit', { origin: 'https://evil.example' })).toBe(403);
    expect(await asked(`127.0.0.1:${PORT}`, 'GET', '/api/v1/quit')).toBe(404);
    expect(quit).not.toHaveBeenCalled();
    expect(await asked(`127.0.0.1:${PORT}`, 'POST', '/api/v1/quit')).toBe(202);
    expect(quit.mock.calls).toEqual([[false]]);
  });

  it('refuses to quit while changes could not be saved, unless they may go', async () => {
    const quit = jest.fn();
    server.setQuit(quit);
    mockLeft = { projectName: 'Song', changes: 2, cause: 'disk-full' };
    const post = async (body?: object) => {
      const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        http.request({ host: '127.0.0.1', port: PORT, path: '/api/v1/quit', method: 'POST', headers: { 'Content-Type': 'application/json' } }, resolve).on('error', reject).end(body ? JSON.stringify(body) : undefined);
      });
      let text = '';
      for await (const part of res) text += String(part);
      return [res.statusCode, JSON.parse(text)];
    };
    for (const body of [undefined, {}, { discardUnsaved: 'yes' }]) {
      expect(await post(body)).toEqual([409, { success: false, errorCode: 'OUTGOING_UNSAVED', error: expect.stringMatching(/^The last 2 changes to "Song" are not saved, .*sas quit --discard-unsaved/) }]);
    }
    expect(quit).not.toHaveBeenCalled();
    expect(await post({ discardUnsaved: true })).toEqual([202, { success: true, data: { quitting: true, pid: process.pid, dropped: mockLeft } }]);
    expect(quit.mock.calls).toEqual([[true]]);
    mockLeft = null;
    await post({ discardUnsaved: true });
    expect(quit.mock.calls).toEqual([[true], [false]]);
  });

  it('answers 200 with one ok-line per service (not a 404)', async () => {
    const res = await httpGet(PORT, '/api/v1/status');
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as { success: boolean; data: Record<string, { ok: boolean }> };
    expect(body.success).toBe(true);
    expect(Object.keys(body.data).sort()).toEqual(['api', 'auth', 'database', 'engine', 'project']);
    expect(body.data.api.ok).toBe(true);
    expect(body.data.engine).toEqual({ ok: false, connected: false });
    expect(body.data.project).toEqual({ ok: true, name: 'boomfap', id: 'p1' });
  });
});
