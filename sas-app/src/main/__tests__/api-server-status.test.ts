/**
 * S-135 — GET /api/v1/status answers (it was a 404, so `sas status` always
 * failed): the api / engine / database / auth / project lines `sas status`
 * prints. The engine is PEEKED, never connected; here it reads as down.
 */
import http from 'http';
import { SASApiServer } from '../api-server';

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
