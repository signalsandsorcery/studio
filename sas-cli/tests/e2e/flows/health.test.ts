/**
 * E2E: `sas health` round-trips against the test server.
 *
 * Smoke check that the e2e harness (test server + subprocess driver)
 * actually wires up. If this passes, the more substantive flow tests
 * can run.
 */

import { runSas, runSasJson, ensureCliBuilt } from '../helpers/sas';
import { startTestServer, type TestServerHandle } from '../helpers/test-server';

let server: TestServerHandle;

beforeAll(() => {
  ensureCliBuilt();
});

beforeEach(async () => {
  server = await startTestServer();
});

afterEach(async () => {
  await server.stop();
});

describe('sas health (e2e)', () => {
  it('exits 0 and prints "ok" against a healthy server', async () => {
    const res = await runSas(['health'], { port: server.port });
    expect(res.exitCode).toBe(0);
    expect(res.stdout.toLowerCase()).toContain('ok');
  });

  it('--json emits the full envelope verbatim', async () => {
    const { envelope } = await runSasJson<{ success: boolean; data?: { status?: string } }>(
      ['health'],
      { port: server.port },
    );
    expect(envelope.success).toBe(true);
    expect(envelope.data?.status).toBe('ok');
  });

  it('exits non-zero when the server is unreachable', async () => {
    // Pick a port that's almost certainly not listening.
    const res = await runSas(['health'], { port: 1, timeoutMs: 8000 });
    expect(res.exitCode).not.toBe(0);
  });
});
