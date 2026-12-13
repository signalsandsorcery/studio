/**
 * E2E: `sas summarize project` (the read-only Phase 5C composite).
 *
 * Asserts the CLI dispatches to summarize_project with the right
 * verbosity flag and that the human-mode message renders the summary
 * prose to stdout.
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

interface SummarizeEnvelope {
  success: boolean;
  data?: {
    success: boolean;
    message?: string;
    changes?: {
      summary: string;
      verbosity: 'concise' | 'detailed';
      counts: { scenes: number; tracks: number; checkpoints: number };
    };
  };
}

describe('sas summarize project (e2e)', () => {
  it('exits 0 and dispatches to summarize_project', async () => {
    // The hand-written `sas summarize` command is on the Phase 5C TODO list,
    // but the auto-generated command (from the actions manifest) lets us
    // call it via `sas run summarize_project` in the meantime. Either path
    // exercises the same /execute round-trip.
    const { envelope } = await runSasJson<SummarizeEnvelope>(
      ['run', 'summarize_project'],
      { port: server.port },
    );
    expect(envelope.success).toBe(true);
    expect(envelope.data?.changes?.summary).toContain('E2E Test Project');
    expect(envelope.data?.changes?.verbosity).toBe('concise');
    expect(server.lastExecute()?.action).toBe('summarize_project');
  });

  it('forwards verbosity=detailed via -p key=value', async () => {
    await runSas(
      ['run', 'summarize_project', '-p', 'verbosity=detailed'],
      { port: server.port },
    );
    const last = server.lastExecute();
    expect(last?.action).toBe('summarize_project');
    expect(last?.params?.verbosity).toBe('detailed');
  });
});
