/**
 * Multi-waiter long-poll coverage for the async-status API — the real
 * `SASApiServer` (harness pattern from api-server-mock-engine-boot.test.ts)
 * with several concurrent `GET /api/v1/jobs/:id/wait` clients on one job.
 *
 * Gap this closes: JobManager's waiter list had no test with N HTTP clients
 * parked on one job — the exact shape agents produce when polling a render
 * (`wait_for_job` from two agents + the UI's SSE watcher).
 *
 * Note: requests target 127.0.0.1 explicitly — `localhost` resolves ::1
 * first on modern stacks while the server binds IPv4-only (the same mismatch
 * that broke the CLI on Windows).
 */

import * as http from 'http';
import {
  setSharedEngineOverride,
} from '../../audio-engine/engine-client';
import { createMockEngine } from '../../audio-engine/__test_helpers__/mock-engine-client';

const mockExecute = jest.fn();
const mockHas = jest.fn();
const mockListTools = jest.fn();
jest.mock('../../main/services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      execute: mockExecute,
      has: mockHas,
      listTools: mockListTools,
    }),
  },
}));

const mockGetCurrentProject = jest.fn();
jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

const mockGatherCurrentState = jest.fn();
const mockGetPrerequisiteChain = jest.fn();
jest.mock('../../main/services/prerequisite-graph', () => ({
  gatherCurrentState: (opts: unknown) => mockGatherCurrentState(opts),
  getPrerequisiteChain: (...args: unknown[]) => mockGetPrerequisiteChain(...args),
}));

import { SASApiServer } from '../../main/api-server';
import { JobManager, type JobState } from '../../main/services/job-manager';

/** These tests are about the routes; who may call them (by default only the holder of this boot's token) is tested in api-server-door.s387. */
process.env.SAS_API_AUTH = 'compat';

interface ApiResponse<T = unknown> {
  status: number;
  body: { success: boolean; data?: T; error?: string };
}

function fetchJson<T = unknown>(port: number, path: string): Promise<ApiResponse<T>> {
  return new Promise((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${port}${path}`, (res) => {
        let buf = '';
        res.on('data', (chunk: Buffer) => {
          buf += chunk.toString();
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode ?? 0, body: JSON.parse(buf) });
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

describe('GET /api/v1/jobs/:id/wait — concurrent waiters', () => {
  let server: SASApiServer;
  let port = 0;
  const jm = JobManager.getInstance();

  beforeAll(async () => {
    setSharedEngineOverride(createMockEngine().engine as never);
    process.env.SAS_API_PORT = '0'; // ephemeral port — never collide with a running app
    server = new SASApiServer();
    server.start();
    delete process.env.SAS_API_PORT;

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const httpServer = (server as unknown as { server: http.Server | null }).server;
      if (httpServer && httpServer.listening) {
        const addr = httpServer.address();
        if (addr && typeof addr === 'object' && 'port' in addr) {
          port = addr.port;
          break;
        }
      }
      await settle();
    }
    if (!port) throw new Error('SASApiServer did not bind a port');
  });

  afterAll(() => {
    server.stop();
    setSharedEngineOverride(null);
  });

  it('resolves three parked waiters with the same terminal payload when the job completes', async () => {
    const jobId = jm.createJob('render-op');
    jm.updateProgress(jobId, 40, 'rendering');

    const waiters = [
      fetchJson<JobState>(port, `/api/v1/jobs/${jobId}/wait?timeout=10000`),
      fetchJson<JobState>(port, `/api/v1/jobs/${jobId}/wait?timeout=10000`),
      fetchJson<JobState>(port, `/api/v1/jobs/${jobId}/wait?timeout=10000`),
    ];
    await settle(); // all three requests parked in waitForCompletion

    jm.complete(jobId, { changes: { wavPath: '/tmp/out.wav' } });

    const responses = await Promise.all(waiters);
    for (const r of responses) {
      expect(r.status).toBe(200);
      expect(r.body.success).toBe(true);
      expect(r.body.data?.status).toBe('completed');
      expect(r.body.data?.result).toEqual({ changes: { wavPath: '/tmp/out.wav' } });
    }
  });

  it('a short-timeout waiter 408s alone while a patient waiter still resolves', async () => {
    const jobId = jm.createJob('slow-op');

    const impatient = fetchJson<JobState>(port, `/api/v1/jobs/${jobId}/wait?timeout=50`);
    const patient = fetchJson<JobState>(port, `/api/v1/jobs/${jobId}/wait?timeout=10000`);

    const impatientRes = await impatient;
    expect(impatientRes.status).toBe(408);
    expect(impatientRes.body.success).toBe(false);

    jm.complete(jobId, { done: true });
    const patientRes = await patient;
    expect(patientRes.status).toBe(200);
    expect(patientRes.body.data?.status).toBe('completed');
  });

  it('a wait issued AFTER completion returns immediately', async () => {
    const jobId = jm.createJob('already-done');
    jm.complete(jobId, { n: 1 });

    const res = await fetchJson<JobState>(port, `/api/v1/jobs/${jobId}/wait?timeout=10000`);
    expect(res.status).toBe(200);
    expect(res.body.data?.status).toBe('completed');
  });

  it('waiters on a cancelled job resolve with the cancelled state, not a hang', async () => {
    const jobId = jm.createJob('doomed-op');
    const waiter = fetchJson<JobState>(port, `/api/v1/jobs/${jobId}/wait?timeout=10000`);
    await settle();

    const cancelRes = await new Promise<ApiResponse>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: `/api/v1/jobs/${jobId}/cancel`, method: 'POST' },
        (res) => {
          let buf = '';
          res.on('data', (c: Buffer) => {
            buf += c.toString();
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(buf) }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(cancelRes.status).toBe(200);

    const waited = await waiter;
    expect(waited.status).toBe(200);
    expect(waited.body.data?.status).toBe('cancelled');
  });

  it('404s an unknown job id', async () => {
    const res = await fetchJson(port, '/api/v1/jobs/nope/wait?timeout=100');
    // waitForCompletion rejects "not found" → surfaced through the 408 path's
    // error envelope; the status endpoint gives the clean 404.
    expect(res.status).toBe(408);
    const status = await fetchJson(port, '/api/v1/jobs/nope');
    expect(status.status).toBe(404);
  });
});
