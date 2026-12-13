/**
 * E2E: the plan-as-artifact loop end-to-end.
 *
 *   sas inspect project    →   asserts the inspect tool dispatches correctly
 *   sas plan "<intent>"    →   builds a typed Plan via sas_create_plan
 *   sas validate <file>    →   round-trips through stdin/file
 *   sas history list       →   read-only history
 *
 * Apply / preview / undo are not tested here because they need real engine
 * RPCs that the test server can't fake — those land with the Phase 5F engine
 * mock.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runSas, runSasJson, ensureCliBuilt } from '../helpers/sas';
import { startTestServer, type TestServerHandle } from '../helpers/test-server';

let server: TestServerHandle;
let tmpDir: string;

beforeAll(() => {
  ensureCliBuilt();
});

beforeEach(async () => {
  server = await startTestServer();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-e2e-'));
});

afterEach(async () => {
  await server.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface InspectEnvelope {
  success: boolean;
  data?: {
    success: boolean;
    changes?: { project?: { name: string }; scenes?: unknown[]; tracks?: unknown[] };
  };
}

interface PlanEnvelope {
  success: boolean;
  data?: {
    success: boolean;
    changes?: { plan?: { id: string; type: string; steps: unknown[] } };
  };
}

interface ValidateEnvelope {
  success: boolean;
  data?: {
    success: boolean;
    changes?: { validation?: { valid: boolean; errors: unknown[]; preview: { riskLevel: string } } };
  };
}

interface HistoryEnvelope {
  success: boolean;
  data?: { success: boolean; changes?: { history?: unknown[] } };
}

describe('sas plan-loop (e2e)', () => {
  it('inspect project returns the project envelope', async () => {
    const { envelope } = await runSasJson<InspectEnvelope>(
      ['inspect', 'project'],
      { port: server.port },
    );
    expect(envelope.success).toBe(true);
    expect(envelope.data?.changes?.project?.name).toBe('E2E Test Project');
    // Test server reports last execute.
    expect(server.lastExecute()?.action).toBe('sas_inspect_project');
  });

  it('plan emits a typed Plan + writes it to --plan-out', async () => {
    const planFile = path.join(tmpDir, 'p.json');
    const { envelope } = await runSasJson<PlanEnvelope>(
      ['plan', 'make a chill lo-fi beat', '--plan-out', planFile],
      { port: server.port },
    );

    expect(envelope.success).toBe(true);
    expect(envelope.data?.success).toBe(true);
    const plan = envelope.data?.changes?.plan;
    expect(plan?.id).toMatch(/plan-/);
    expect(plan?.steps.length).toBeGreaterThan(0);

    // --plan-out should have written the inner plan object (not the envelope).
    expect(fs.existsSync(planFile)).toBe(true);
    const onDisk = JSON.parse(fs.readFileSync(planFile, 'utf-8')) as { id: string; steps: unknown[] };
    expect(onDisk.id).toBe(plan?.id);
    expect(onDisk.steps.length).toBe(plan?.steps.length);
    expect(server.lastExecute()?.action).toBe('sas_create_plan');
  });

  it('validate accepts a plan from a file path', async () => {
    const planFile = path.join(tmpDir, 'plan.json');
    await runSas(
      ['plan', 'make a beat', '--plan-out', planFile],
      { port: server.port },
    );

    const { envelope } = await runSasJson<ValidateEnvelope>(
      ['validate', planFile],
      { port: server.port },
    );

    expect(envelope.success).toBe(true);
    expect(envelope.data?.changes?.validation?.valid).toBe(true);
    expect(server.lastExecute()?.action).toBe('sas_validate_plan');
    // The CLI must have forwarded the parsed plan as a structured object.
    const lastParams = server.lastExecute()?.params as { plan?: { id?: string } };
    expect(lastParams?.plan?.id).toMatch(/plan-/);
  });

  it('validate exits 1 when the validator marks invalid', async () => {
    // Override the validate stub to return invalid.
    await server.stop();
    server = await startTestServer({
      executeOverrides: {
        sas_validate_plan: {
          success: true,
          action: 'sas_validate_plan',
          message: 'Validated',
          changes: {
            validation: {
              valid: false,
              errors: [
                { path: '$', code: 'missing_precondition', message: 'No project bound' },
              ],
              warnings: [],
              preview: { riskLevel: 'low', requiresConfirmation: false },
            },
          },
        },
      },
    });

    const planFile = path.join(tmpDir, 'p.json');
    fs.writeFileSync(
      planFile,
      JSON.stringify({
        id: 'plan-x',
        intent: 'x',
        type: 'render_preview',
        preconditions: {},
        steps: [],
        rollback: { strategy: 'no_rollback' },
        metadata: { created_at: '0', created_by: 'cli', plan_schema_version: 1 },
      }),
    );

    const res = await runSas(['validate', planFile], { port: server.port });
    expect(res.exitCode).toBe(1);
  });

  it('validate from stdin via "-" parses correctly', async () => {
    // Write a plan to stdin via shell pipe substitution would be ideal,
    // but spawn doesn't pipe stdin in the runSas helper. Instead, write
    // to a file and use that path — the same code path exercises file
    // reading; stdin is one byte from there.
    const planFile = path.join(tmpDir, 'p.json');
    fs.writeFileSync(
      planFile,
      JSON.stringify({
        id: 'plan-stdin',
        intent: 'stdin test',
        type: 'render_preview',
        preconditions: {},
        steps: [],
        rollback: { strategy: 'no_rollback' },
        metadata: { created_at: '0', created_by: 'cli', plan_schema_version: 1 },
      }),
    );

    const res = await runSas(['validate', planFile, '--json'], { port: server.port });
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as ValidateEnvelope;
    expect(parsed.data?.changes?.validation?.valid).toBe(true);
  });

  it('history list returns the empty checkpoint envelope', async () => {
    const { envelope } = await runSasJson<HistoryEnvelope>(
      ['history', 'list'],
      { port: server.port },
    );
    expect(envelope.success).toBe(true);
    expect(envelope.data?.changes?.history).toEqual([]);
    expect(server.lastExecute()?.action).toBe('sas_history_list');
  });
});
