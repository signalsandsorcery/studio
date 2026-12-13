/**
 * Runtime half of the event contract (static half:
 * src/main/__tests__/tool-event-contract.test.ts).
 *
 * `ToolRegistry.execute` must:
 *   - throw `EventContractViolationError` under SAS_STRICT_EVENT_CONTRACT=1
 *     (jest.setup.js sets it) when a tool with declared `emits` succeeds
 *     without returning events;
 *   - only WARN (and still return the result) when strict mode is off —
 *     a missing event means stale UI, never a failed user mutation;
 *   - leave failures, event-returning successes, and emits-less tools alone.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { ToolRegistry, EventContractViolationError } from '../tool-registry';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import type {
  ToolDefinition,
  OperationResult,
} from '../../../shared/types/tool-registry.types';

function makeTool(
  name: string,
  overrides: Partial<ToolDefinition>,
  result: Partial<OperationResult>,
): ToolDefinition {
  return {
    name,
    description: `test tool ${name}`,
    inputSchema: { type: 'object', properties: {} },
    handler: async (): Promise<OperationResult> => ({
      success: true,
      action: name,
      message: 'ok',
      ...result,
    }),
    ...overrides,
  };
}

describe('ToolRegistry event-contract enforcement', () => {
  let registry: ToolRegistry;
  const originalStrict = process.env.SAS_STRICT_EVENT_CONTRACT;

  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();
    process.env.SAS_STRICT_EVENT_CONTRACT = '1';
  });

  afterEach(() => {
    registry.clear();
    if (originalStrict === undefined) delete process.env.SAS_STRICT_EVENT_CONTRACT;
    else process.env.SAS_STRICT_EVENT_CONTRACT = originalStrict;
    jest.restoreAllMocks();
  });

  it('strict mode: declared emits + success without events → throws', async () => {
    registry.register(
      makeTool('ec_violating_tool', { emits: ['scene:created'] }, {}),
    );
    await expect(registry.execute('ec_violating_tool', {})).rejects.toThrow(
      EventContractViolationError,
    );
  });

  it('strict mode: declared emits + success WITH events → passes and stamps provenance', async () => {
    registry.register(
      makeTool(
        'ec_compliant_tool',
        { emits: ['scene:created'] },
        {
          events: [makeDomainEvent('scene:created', { sceneId: 's1', name: 'Verse' })],
        },
      ),
    );
    const result = await registry.execute('ec_compliant_tool', {}, { provenance: 'agent' });
    expect(result.success).toBe(true);
    expect(result.events).toHaveLength(1);
    expect(result.events?.[0].provenance).toBe('agent');
  });

  it('strict mode: failure without events is NOT a violation', async () => {
    registry.register(
      makeTool(
        'ec_failing_tool',
        { emits: ['scene:created'] },
        { success: false, error: 'nope' },
      ),
    );
    const result = await registry.execute('ec_failing_tool', {});
    expect(result.success).toBe(false);
  });

  it('strict mode: tool without emits succeeds without events — no violation', async () => {
    registry.register(makeTool('ec_undeclared_tool', {}, {}));
    const result = await registry.execute('ec_undeclared_tool', {});
    expect(result.success).toBe(true);
  });

  it('non-strict: declared emits + success without events → warns, returns result', async () => {
    delete process.env.SAS_STRICT_EVENT_CONTRACT;
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    registry.register(
      makeTool('ec_warn_tool', { emits: ['scene:created'] }, {}),
    );
    const result = await registry.execute('ec_warn_tool', {});
    expect(result.success).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Event-contract violation: tool "ec_warn_tool"'),
    );
  });

  it('listTools surfaces emits + irreversible on ToolInfo', () => {
    registry.register(
      makeTool(
        'ec_info_tool',
        { emits: ['scene:created'], irreversible: true },
        {},
      ),
    );
    const info = registry.listTools().find((t) => t.name === 'ec_info_tool');
    expect(info?.emits).toEqual(['scene:created']);
    expect(info?.irreversible).toBe(true);
  });
});

// B125 additive failure evidence: real registry + actual Express execute handler, no listener/socket.
it.each([false, true])('characterizes latency failure dispatch/HTTP and LLM transport (over-cap=%s)', async (overCap) => {
  const { SASApiServer } = await import('../../api-server');
  const { LOCAL_OWNER_ACTOR } = await import('../../../shared/types/actor');
  const { truncateForLLM, LLM_OUTPUT_CAP } = await import('../../../shared/utils/operation-result-truncate');
  const registry = ToolRegistry.getInstance();
  registry.clear();
  const failure: OperationResult = {
    success: false, action: 'input_set_latency', error: 'SETTINGS_COMMIT_UNCERTAIN',
    message: 'The durable outcome is unknown.',
    errorDetails: { applied: false, persisted: 'unknown', reason: overCap ? 'sync failed: ' + 'diagnostic '.repeat(1000) : 'sync failed', phase: 'DirectorySync' },
    remediation: { category: 'engine_unreachable', retryable: false, reason: 'sync failed', fix: 'The durable outcome is unknown. Do not replay or roll back automatically.' },
  };
  registry.register(makeTool('latency_failure_fixture', { readOnly: true }, failure));
  const server = new SASApiServer();
  type Route = { route?: { path: string; stack: Array<{ handle: (req: unknown, res: unknown) => Promise<void> }> }; handle?: { stack?: Route[] } };
  const internal = server as unknown as { app: { router: { stack: Route[] } }; resolveActor: () => typeof LOCAL_OWNER_ACTOR };
  const actor = jest.spyOn(internal, 'resolveActor').mockReturnValue(LOCAL_OWNER_ACTOR);
  try {
    const dispatched = await registry.execute('latency_failure_fixture', {}, { actor: LOCAL_OWNER_ACTOR });
    expect(dispatched).toMatchObject(failure as unknown as Record<string, unknown>);
    const routes = internal.app.router.stack.flatMap(layer => layer.handle?.stack ?? []);
    const route = routes.find(layer => layer.route?.path === '/execute')?.route;
    expect(route).toBeDefined();
    let body = '';
    let status = 200;
    const response = {
      setHeader: jest.fn(),
      status: (value: number) => { status = value; return response; },
      json: (value: unknown) => { body = JSON.stringify(value); return response; },
    };
    await route!.stack[0].handle({ body: { action: 'latency_failure_fixture', params: {} } }, response);
    expect(status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ success: true, data: failure });
    if (overCap) {
      for (const raw of [body, JSON.stringify(dispatched)]) {
        expect(raw.length).toBeGreaterThan(LLM_OUTPUT_CAP);
        const truncated = truncateForLLM(raw);
        expect(truncated.length).toBeLessThanOrEqual(LLM_OUTPUT_CAP);
        const parsed = JSON.parse(truncated);
        const receipt = parsed.data ?? parsed;
        expect(receipt).toMatchObject({ success: false, action: failure.action, error: failure.error,
          errorDetails: { applied: false, persisted: 'unknown', phase: 'DirectorySync' },
          diagnosticsOmitted: true, remediation: { retryable: false } });
        expect(receipt.errorDetails.reason).toContain('[diagnostic omitted]');
        expect(receipt.remediation.fix).toContain('The durable outcome is unknown.');
        expect(receipt.remediation.fix).toContain('Do not replay or roll back automatically.');
        expect(receipt.changes).toBeUndefined();
      }
    } else {
      expect(JSON.parse(truncateForLLM(body))).toMatchObject({ data: { success: false, errorDetails: failure.errorDetails, remediation: failure.remediation } });
    }
    expect(JSON.parse(body).data.changes).toBeUndefined();
  } finally {
    actor.mockRestore(); registry.clear(); server.stop();
  }
});
