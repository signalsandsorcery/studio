/**
 * E2E: multi-step CLI flows that exercise the remediation loop.
 *
 * The agent contract: when a tool fails, the failure envelope carries a
 * `remediation` (preferred) or `suggestion` block telling the caller
 * exactly how to recover. The CLI prints those blocks to stderr; an
 * agent (or this test) reads the structured `nextSteps[].mcp` /
 * `remediation.mcp` shape, calls the suggested action, then retries the
 * original intent.
 *
 * Each test below runs three stages:
 *   1. **First call** — the user's intent. Server returns a failure
 *      with structured remediation pointing at the recovery action.
 *   2. **Recovery call** — the test reads the remediation, invokes the
 *      suggested action. Server returns success and updates state so
 *      the original action will now work.
 *   3. **Retry** — the test re-invokes the original action. Server
 *      returns success (state has changed).
 *
 * The point isn't to test the SERVER's remediation generation (that's
 * exercised by sas-app unit tests). It's to prove the CLI exposes
 * enough of the envelope through its --json mode that an agent can
 * parse the suggestion structurally and act on it.
 */

import { runSas, runSasJson, ensureCliBuilt } from '../helpers/sas';
import { startTestServer, type TestServerHandle } from '../helpers/test-server';

beforeAll(() => {
  ensureCliBuilt();
});

interface ToolEnvelope<T = unknown> {
  success: boolean;
  data?: {
    success: boolean;
    action: string;
    message?: string;
    error?: string;
    suggestion?: string;
    remediation?: {
      reason: string;
      fix: string;
      cli?: string;
      mcp?: { tool: string; args: Record<string, unknown> };
      category: string;
    };
    nextSteps?: Array<{
      description: string;
      cli: string;
      mcp?: { tool: string; args: Record<string, unknown> };
      priority?: 'primary' | 'secondary';
    }>;
    changes?: Record<string, unknown>;
  };
}

// ---------------------------------------------------------------------------
// Scenario 1 — `revise track` against an unbound project recovers via
//              `list_projects` → `bind_project` → retry.
// ---------------------------------------------------------------------------

describe('multi-step recovery — no-project-bound → bind → retry', () => {
  let server: TestServerHandle;
  /** Whether the server is bound to a project. Flips on bind_project. */
  let projectBound = false;

  beforeEach(async () => {
    projectBound = false;
    server = await startTestServer({
      executeOverrides: {
        // First call: revise_track fails because no project is bound.
        // The remediation points at bind_project.
        revise_track: () => {
          if (!projectBound) {
            return {
              success: false,
              action: 'revise_track',
              message: 'No project is bound — open or create one first.',
              error: 'no_project_bound',
              remediation: {
                reason: 'A project must be bound before tracks can be revised.',
                fix: 'Bind a project, then re-run revise track.',
                cli: 'sas run bind_project -p projectId=test-project-1',
                mcp: {
                  tool: 'bind_project',
                  args: { projectId: 'test-project-1' },
                },
                category: 'no_project_bound',
              },
            };
          }
          // After bind: success.
          return {
            success: true,
            action: 'revise_track',
            message: 'Applied 1/1 steps · plan=plan-revise-recovered',
            changes: {
              mode: 'applied',
              plan: { id: 'plan-revise-recovered', type: 'track_revise', steps: [] },
              checkpoint: 'pre-apply-recovered',
              appliedSteps: 1,
              totalSteps: 1,
              perStepChanges: {},
            },
          };
        },
        bind_project: () => {
          projectBound = true;
          return {
            success: true,
            action: 'bind_project',
            message: 'Bound project',
            changes: { project: { id: 'test-project-1', name: 'E2E Test Project' } },
          };
        },
      },
    });
  });

  afterEach(async () => {
    await server.stop();
  });

  it('CLI surfaces a structured remediation that an agent can act on', async () => {
    // Stage 1: revise track fails.
    const failResult = await runSas(
      ['revise', 'track', 't-bass', '--direction', 'darker', '--json'],
      { port: server.port },
    );
    expect(failResult.exitCode).not.toBe(0);
    const failEnvelope = JSON.parse(failResult.stdout) as ToolEnvelope;
    expect(failEnvelope.success).toBe(true); // outer envelope is HTTP 200
    expect(failEnvelope.data?.success).toBe(false); // inner tool failed
    expect(failEnvelope.data?.error).toBe('no_project_bound');

    // The remediation must be present and structured (not just prose).
    const remediation = failEnvelope.data?.remediation;
    expect(remediation).toBeDefined();
    expect(remediation?.category).toBe('no_project_bound');
    expect(remediation?.mcp?.tool).toBe('bind_project');
    expect(remediation?.mcp?.args).toEqual({ projectId: 'test-project-1' });

    // Stage 2: act on the suggested fix. An agent would parse
    // `remediation.mcp.tool` + `args` and invoke that action.
    const recovered = await runSasJson<ToolEnvelope>(
      [
        'run',
        remediation!.mcp!.tool,
        '-p',
        `projectId=${String(remediation!.mcp!.args.projectId)}`,
      ],
      { port: server.port },
    );
    expect(recovered.envelope.data?.success).toBe(true);
    expect(recovered.envelope.data?.action).toBe('bind_project');

    // Stage 3: retry the original intent. Server now reports success.
    const retry = await runSasJson<ToolEnvelope>(
      ['revise', 'track', 't-bass', '--direction', 'darker'],
      { port: server.port },
    );
    expect(retry.envelope.data?.success).toBe(true);
    expect(retry.envelope.data?.action).toBe('revise_track');
    const c = retry.envelope.data?.changes as { mode?: string; plan?: { id: string } };
    expect(c?.mode).toBe('applied');
    expect(c?.plan?.id).toBe('plan-revise-recovered');

    // The server got exactly 3 /execute calls: fail → bind → success.
    expect(server.executeCallCount()).toBe(3);
  });

  it('human-mode failure message renders the remediation to stderr', async () => {
    // Without --json the user sees the rendered remediation block on
    // stderr, primary fix on stdout via `Try: …`. Both surfaces should
    // include the bind_project recovery hint.
    const res = await runSas(
      ['revise', 'track', 't-bass', '--direction', 'darker'],
      { port: server.port },
    );
    expect(res.exitCode).not.toBe(0);
    const combined = `${res.stdout}\n${res.stderr}`;
    // Error code + remediation rendered to stderr.
    expect(combined).toMatch(/no_project_bound/);
    expect(combined).toMatch(/project must be bound/i);
    // The structured `Try:` line points at the recovery action.
    expect(combined).toMatch(/bind_project|bind project/i);
  });
});

// ---------------------------------------------------------------------------
// Scenario 2 — `revise scene --direction X` fails when the scope leaves
//              no tracks; agent broadens scope=all and retries.
// ---------------------------------------------------------------------------

describe('multi-step recovery — no-tracks-in-scope → broaden scope → retry', () => {
  let server: TestServerHandle;
  let attemptCount = 0;

  beforeEach(async () => {
    attemptCount = 0;
    server = await startTestServer({
      executeOverrides: {
        revise_scene: (params: Record<string, unknown>) => {
          attemptCount++;
          const scope = String(params.scope ?? 'all');
          if (scope === 'rhythm' && attemptCount === 1) {
            return {
              success: false,
              action: 'revise_scene',
              message: "Scene 'verse-1' has no 'rhythm' tracks to revise.",
              error: 'no_tracks_in_scope',
              suggestion:
                "Try scope='all' to revise harmonic tracks too, or add a drum track first via add_instrument.",
              changes: { availableScopes: ['all', 'harmony'] },
            };
          }
          // Success on broader scope.
          return {
            success: true,
            action: 'revise_scene',
            message: `Applied 2/2 steps · plan=plan-revise-scene-${scope}`,
            changes: {
              mode: 'applied',
              plan: { id: `plan-revise-scene-${scope}`, type: 'scene_revise', steps: [] },
              revisedRoles: ['bass', 'pads'],
              checkpoint: `pre-apply-${scope}`,
              appliedSteps: 2,
              totalSteps: 2,
            },
          };
        },
      },
    });
  });

  afterEach(async () => {
    await server.stop();
  });

  it('agent broadens scope to recover from no_tracks_in_scope', async () => {
    // Stage 1: rhythm scope fails because no drum tracks exist.
    const fail = await runSasJson<ToolEnvelope>(
      ['revise', 'scene', '--direction', 'sparser', '--scope', 'rhythm'],
      { port: server.port, expectExit: 2 },
    );
    expect(fail.envelope.data?.error).toBe('no_tracks_in_scope');
    expect(fail.envelope.data?.suggestion).toMatch(/scope='all'/);
    const availableScopes = (fail.envelope.data?.changes as { availableScopes?: string[] })
      ?.availableScopes;
    expect(availableScopes).toEqual(['all', 'harmony']);

    // Stage 2: parse the suggestion and pick `all`. (A real agent would
    // pattern-match on the suggestion text or `availableScopes`.)
    const broaderScope = availableScopes?.[0] ?? 'all';

    // Stage 3: retry with the broader scope.
    const retry = await runSasJson<ToolEnvelope>(
      ['revise', 'scene', '--direction', 'sparser', '--scope', broaderScope],
      { port: server.port },
    );
    expect(retry.envelope.data?.success).toBe(true);
    const c = retry.envelope.data?.changes as { mode?: string; revisedRoles?: string[] };
    expect(c?.mode).toBe('applied');
    expect(c?.revisedRoles).toEqual(['bass', 'pads']);

    expect(server.executeCallCount()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Scenario 3 — plan validation fails with a suggestedFix; agent applies
//              the fix and re-validates successfully.
// ---------------------------------------------------------------------------

describe('multi-step recovery — invalid plan → apply suggestedFix → re-validate', () => {
  let server: TestServerHandle;
  let projectBound = false;

  beforeEach(async () => {
    projectBound = false;
    server = await startTestServer({
      executeOverrides: {
        sas_validate_plan: () => {
          if (!projectBound) {
            return {
              success: true,
              action: 'sas_validate_plan',
              message: 'Validation failed',
              changes: {
                validation: {
                  valid: false,
                  errors: [
                    {
                      path: '$.preconditions.project_bound',
                      code: 'missing_precondition',
                      message: 'No project bound — open or create one first.',
                      suggestedFix: {
                        tool: 'list_projects',
                        args: {},
                      },
                    },
                  ],
                  warnings: [],
                  preview: {
                    wouldCreate: { scenes: 1 },
                    riskLevel: 'low',
                    requiresConfirmation: false,
                  },
                },
              },
            };
          }
          return {
            success: true,
            action: 'sas_validate_plan',
            message: 'Validation passed',
            changes: {
              validation: {
                valid: true,
                errors: [],
                warnings: [],
                preview: {
                  wouldCreate: { scenes: 1 },
                  riskLevel: 'low',
                  requiresConfirmation: false,
                },
              },
            },
          };
        },
        list_projects: () => {
          projectBound = true;
          return {
            success: true,
            action: 'list_projects',
            message: 'Listed 1 project',
            changes: {
              projects: [{ id: 'p1', name: 'Test Project', activeSceneId: null }],
            },
          };
        },
      },
    });
  });

  afterEach(async () => {
    await server.stop();
  });

  it('agent extracts suggestedFix, calls it, re-validates successfully', async () => {
    // Build a synthetic plan to feed validate.
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-multi-step-'));
    const planFile = path.join(tmpDir, 'plan.json');
    try {
      fs.writeFileSync(
        planFile,
        JSON.stringify({
          id: 'plan-recovery-test',
          intent: 'make a beat',
          type: 'scene_create',
          preconditions: { project_bound: true },
          steps: [],
          rollback: { strategy: 'checkpoint_undo' },
          metadata: {
            created_at: '2026-05-04T00:00:00.000Z',
            created_by: 'cli',
            plan_schema_version: 1,
          },
        }),
      );

      // Stage 1: validate fails. Exit 1 (validation invalid, not a runtime error).
      const failJson = await runSas(['validate', planFile, '--json'], {
        port: server.port,
        expectExit: undefined,
      } as Parameters<typeof runSas>[1]);
      expect(failJson.exitCode).toBe(1);
      interface ValidationEnvelope {
        success: boolean;
        data?: {
          success: boolean;
          changes?: {
            validation?: {
              valid: boolean;
              errors: Array<{
                code: string;
                suggestedFix?: { tool: string; args: Record<string, unknown> };
              }>;
            };
          };
        };
      }
      const failEnv = JSON.parse(failJson.stdout) as ValidationEnvelope;
      const errors = failEnv.data?.changes?.validation?.errors ?? [];
      expect(errors).toHaveLength(1);
      const fix = errors[0].suggestedFix;
      expect(fix?.tool).toBe('list_projects');

      // Stage 2: apply the suggested fix.
      const fixCall = await runSasJson<ToolEnvelope>(
        ['run', fix!.tool],
        { port: server.port },
      );
      expect(fixCall.envelope.data?.success).toBe(true);
      expect(fixCall.envelope.data?.action).toBe('list_projects');

      // Stage 3: re-validate. Now passes.
      const passJson = await runSasJson<ToolEnvelope>(
        ['validate', planFile],
        { port: server.port },
      );
      const v = (passJson.envelope.data?.changes as {
        validation?: { valid: boolean };
      })?.validation;
      expect(v?.valid).toBe(true);

      expect(server.executeCallCount()).toBe(3); // validate × 2 + list_projects
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
