/**
 * Lightweight HTTP test server that mimics enough of the Signals & Sorcery
 * API surface to exercise the `sas` CLI end-to-end without booting Electron
 * or the audio engine.
 *
 * Coverage limited to the read-only / plan-only paths (`/health`,
 * `/actions`, `/plan-for-goal`, `/execute` for inspect-family + plan-family
 * tools). Mutating tools that need the real engine return a stubbed
 * "engine offline" envelope so the agent still sees the proper failure
 * shape; full apply round-trips need the Phase 5F engine mock.
 *
 * Used as: `const server = await startTestServer(); ... await server.stop();`
 *
 * Each invocation listens on an OS-assigned port (port 0) so test files
 * can run in parallel without contention. The chosen port is exposed via
 * `server.port` and reach via `runSas({ port: server.port })`.
 */

import * as http from 'http';
import { AddressInfo } from 'net';

interface ApiEnvelope<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

export interface TestServerHandle {
  port: number;
  stop: () => Promise<void>;
  /** Number of /execute calls received — handy for "did the CLI call this?" assertions. */
  executeCallCount(): number;
  /** Last /execute body, if any. */
  lastExecute(): { action: string; params?: Record<string, unknown> } | null;
}

export interface TestServerOptions {
  /** Override the project shape returned by sas_inspect_project. */
  project?: {
    id: string;
    name: string;
    activeSceneId: string | null;
  };
  /** Tools to register on the actions list (default: a hand-curated mini-set). */
  actions?: Array<{ name: string; description: string }>;
  /**
   * Stub responses keyed by action name. Each value can be either a
   * literal envelope (returned verbatim) or a function `(params) =>
   * envelope` for stateful tests where the response depends on the call
   * sequence (recovery flows etc).
   */
  executeOverrides?: Record<
    string,
    unknown | ((params: Record<string, unknown>) => unknown)
  >;
}

const DEFAULT_PROJECT = {
  id: 'test-project-1',
  name: 'E2E Test Project',
  activeSceneId: null,
};

const DEFAULT_ACTIONS = [
  { name: 'sas_inspect_project', description: 'Read-only project snapshot' },
  { name: 'sas_inspect_scene', description: 'Read-only scene snapshot' },
  { name: 'sas_create_plan', description: 'Build typed plan from intent' },
  { name: 'sas_validate_plan', description: 'Validate a plan' },
  { name: 'sas_apply_plan', description: 'Apply a plan' },
  { name: 'sas_render_preview', description: 'Render audio preview' },
  { name: 'sas_history_list', description: 'List checkpoints' },
  { name: 'make_beat', description: 'Plan-emitter for scene_create' },
  { name: 'revise_track', description: 'Plan-emitter for track_revise' },
  { name: 'revise_scene', description: 'Plan-emitter for scene_revise' },
  { name: 'summarize_project', description: 'Free-text project summary' },
  { name: 'tool_search', description: 'Find tools by keyword' },
];

export async function startTestServer(
  opts: TestServerOptions = {},
): Promise<TestServerHandle> {
  const project = opts.project ?? DEFAULT_PROJECT;
  const actions = opts.actions ?? DEFAULT_ACTIONS;
  const overrides = opts.executeOverrides ?? {};
  let executeCalls = 0;
  let lastBody: { action: string; params?: Record<string, unknown> } | null = null;

  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const url = req.url ?? '';
    if (req.method === 'GET' && url === '/api/v1/health') {
      return send(res, 200, ok({ status: 'ok', timestamp: new Date().toISOString() }));
    }
    if (req.method === 'GET' && url.startsWith('/api/v1/actions')) {
      return send(res, 200, ok(actions));
    }
    if (req.method === 'POST' && url === '/api/v1/plan-for-goal') {
      return readBody(req).then((body) => {
        const goal = (parseJson(body)?.goal ?? '') as string;
        return send(res, 200, ok({
          goal, tool: 'compose_scene', matched: null, role: null, prerequisiteChain: [],
        }));
      });
    }
    if (req.method === 'POST' && url === '/api/v1/execute') {
      return readBody(req).then((body) => {
        const parsed = parseJson(body) as { action?: string; params?: Record<string, unknown> } | null;
        if (!parsed?.action) {
          return send(res, 400, fail('action is required'));
        }
        executeCalls++;
        lastBody = { action: parsed.action, params: parsed.params };

        if (parsed.action in overrides) {
          const override = overrides[parsed.action];
          const value =
            typeof override === 'function'
              ? (override as (p: Record<string, unknown>) => unknown)(parsed.params ?? {})
              : override;
          return send(res, 200, ok(value));
        }
        const handler = BUILTIN_HANDLERS[parsed.action];
        if (handler) {
          return send(res, 200, ok(handler(parsed.params ?? {}, project)));
        }
        // Generic success fallback so unknown tools still produce a 200.
        return send(res, 200, ok({
          success: true,
          action: parsed.action,
          message: `${parsed.action} ok (test-server fallback)`,
          changes: {},
        }));
      });
    }
    return send(res, 404, fail(`No route: ${req.method} ${url}`));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const port = (server.address() as AddressInfo).port;

  return {
    port,
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    executeCallCount: () => executeCalls,
    lastExecute: () => lastBody,
  };
}

// ---------------------------------------------------------------------------
// Builtin tool stubs — minimal envelopes that match the real shapes so the
// CLI's human + JSON formatters render correctly. Tests can override any of
// these per-test via `executeOverrides`.
// ---------------------------------------------------------------------------

const BUILTIN_HANDLERS: Record<
  string,
  (params: Record<string, unknown>, project: TestServerOptions['project']) => unknown
> = {
  sas_inspect_project: (_params, project) => ({
    success: true,
    action: 'sas_inspect_project',
    message: `Inspected project '${project!.name}' (0 scenes, 0 tracks)`,
    changes: {
      project: { ...project },
      scenes: [],
      tracks: [],
      musical_context: { key: null, bpm: null, chord_progression: null },
      history: [],
      renders: [],
    },
  }),

  sas_inspect_history: () => ({
    success: true,
    action: 'sas_inspect_history',
    message: 'Listed 0 checkpoints',
    changes: { history: [] },
  }),

  sas_history_list: () => ({
    success: true,
    action: 'sas_history_list',
    message: 'Listed 0 checkpoints',
    changes: { history: [] },
  }),

  sas_create_plan: (params) => {
    const intent = String(params.intent ?? '');
    const plan = {
      id: 'plan-test-stub-001',
      intent,
      type: params.type ?? 'render_preview',
      preconditions: { project_bound: true },
      steps: [
        {
          id: 'plan-test-stub-001.0.audio_preview',
          type: 'audio_preview',
          inputs: {},
          label: 'Stub step',
          status: 'pending',
        },
      ],
      rollback: { strategy: 'checkpoint_undo' },
      metadata: {
        created_at: new Date().toISOString(),
        created_by: 'cli',
        plan_schema_version: 1,
      },
    };
    return {
      success: true,
      action: 'sas_create_plan',
      message: `Plan emitted: ${plan.id}`,
      changes: { plan, routing: { type: plan.type } },
    };
  },

  sas_validate_plan: (params) => {
    const plan = params.plan as { id?: string; steps?: unknown[] } | undefined;
    return {
      success: true,
      action: 'sas_validate_plan',
      message: `Validated ${plan?.id ?? '<unknown>'}`,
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

  summarize_project: (params, project) => {
    const verbosity = params.verbosity === 'detailed' ? 'detailed' : 'concise';
    return {
      success: true,
      action: 'summarize_project',
      message: `Project '${project!.name}' has 0 scenes and 0 tracks. No checkpoints yet.`,
      changes: {
        summary: `Project '${project!.name}' has 0 scenes and 0 tracks. No checkpoints yet.`,
        verbosity,
        counts: { scenes: 0, tracks: 0, checkpoints: 0 },
      },
    };
  },

  make_beat: (params) => makePlanEmitterStub('make_beat', 'scene_create', params, [
    { id: '0.scene_create', type: 'scene_create', inputs: {}, label: 'Create scene', status: 'pending' },
  ]),

  revise_track: (params) => {
    if (!params.trackId) {
      return {
        success: false,
        action: 'revise_track',
        message: 'revise_track requires a trackId.',
        error: 'missing_input',
      };
    }
    return makePlanEmitterStub('revise_track', 'track_revise', params, [
      {
        id: '0.dsl_generate_midi',
        type: 'dsl_generate_midi',
        inputs: { trackGuid: params.trackId },
        label: `Revise track '${String(params.trackId).slice(0, 12)}…'`,
        status: 'pending',
      },
    ]);
  },

  revise_scene: (params) => {
    const plan = makePlanEmitterStub('revise_scene', 'scene_revise', params, [
      { id: '0.dsl_generate_midi', type: 'dsl_generate_midi', inputs: {}, label: 'Revise track 0', status: 'pending' },
      { id: '1.dsl_generate_midi', type: 'dsl_generate_midi', inputs: {}, label: 'Revise track 1', status: 'pending' },
    ]) as { changes: Record<string, unknown> } & Record<string, unknown>;
    // Add the revisedRoles field that's specific to revise_scene.
    if (plan.changes) {
      plan.changes = { ...plan.changes, revisedRoles: ['bass', 'pads'] };
    }
    return plan;
  },
};

function makePlanEmitterStub(
  action: string,
  planType: string,
  params: Record<string, unknown>,
  stepStubs: Array<{ id: string; type: string; inputs: Record<string, unknown>; label: string; status: string }>,
): unknown {
  const planOnly = params.planOnly === true;
  const planId = `plan-${action}-stub`;
  const plan = {
    id: planId,
    intent: typeof params.intent === 'string' ? params.intent : `${action} stub`,
    type: planType,
    preconditions: { project_bound: true },
    steps: stepStubs.map((s) => ({ ...s, id: `${planId}.${s.id}` })),
    rollback: { strategy: 'checkpoint_undo' },
    metadata: { created_at: new Date().toISOString(), created_by: 'cli', plan_schema_version: 1 },
  };
  if (planOnly) {
    return {
      success: true,
      action,
      message: `Plan emitted: ${planId} (planOnly=true — not applied)`,
      changes: { mode: 'plan_only', plan },
    };
  }
  const checkpoint = typeof params.checkpointName === 'string'
    ? params.checkpointName
    : `pre-apply-${planId}`;
  return {
    success: true,
    action,
    message: `Applied ${plan.steps.length}/${plan.steps.length} steps · plan=${planId}`,
    changes: {
      mode: 'applied',
      plan,
      ...(params.skipCheckpoint === true ? {} : { checkpoint }),
      appliedSteps: plan.steps.length,
      totalSteps: plan.steps.length,
      perStepChanges: {},
    },
  };
}

// ---------------------------------------------------------------------------
// Tiny helpers
// ---------------------------------------------------------------------------

function ok<T>(data: T): ApiEnvelope<T> {
  return { success: true, data };
}
function fail(error: string): ApiEnvelope {
  return { success: false, error };
}
function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.end(JSON.stringify(body));
}
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}
function parseJson(s: string): Record<string, unknown> | null {
  try {
    return s.trim().length > 0 ? (JSON.parse(s) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
