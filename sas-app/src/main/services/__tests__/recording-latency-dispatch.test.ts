/** Actual latency tool, registry classification/dispatch and HTTP route; no listener or storage. */
const mockSet = jest.fn();
const mockGet = jest.fn();
const mockForbidden = jest.fn(() => { throw new Error('Legacy access forbidden'); });
let mockProject = { id: 'core:first', openedAt: 1, openEpoch: 1 };
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: async () => ({
  captureCoreRecordingLatencyPeer: () => ({ assertCurrent: () => undefined, setOnce: mockSet, getOnce: mockGet }),
}) }));
jest.mock('../core-project-state', () => ({ getCurrentCoreProject: () => mockProject,
  isCoreProjectOpen: () => true, isCoreProjectOpening: () => false, isCoreProjectClosing: () => false }));
jest.mock('../../index', () => ({ store: { get: mockForbidden, set: mockForbidden } }));
jest.mock('../../../music-engine/services/project-binding-service', () => ({ projectBindingService: { getCurrentProject: mockForbidden } }));
jest.mock('../intent-log', () => ({ IntentLog: { newIntentId: () => 'fixture-intent', getInstance: () => ({
  begin: () => ({}), end: () => undefined, recordUndo: () => undefined,
}) } }));
jest.mock('../intent-undo', () => ({ declaredFieldKeys: () => [], beginIntentUndo: mockForbidden, finishIntentUndo: () => undefined }));
// Keep unrelated tool modules out; the registered latency handler itself is the production implementation.
jest.mock('../../tools/core/core-tool-handlers', () => ({ CORE_TOOL_HANDLERS:
  jest.requireActual('../../tools/core/core-recording-latency-handlers').CORE_RECORDING_LATENCY_TOOL_HANDLERS }));
import { ToolRegistry, type ToolExecutionPolicy } from '../tool-registry';
import { input_set_latency } from '../../tools/recording-tools';
import { SASApiServer } from '../../api-server';
import { LOCAL_OWNER_ACTOR } from '../../../shared/types/actor';
import { CORE_PLANNING_READ_TOOLS } from '../../tools/tool-core-classification';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

beforeEach(() => {
  mockProject = { id: 'core:first', openedAt: 1, openEpoch: 1 };
  mockSet.mockReset(); mockGet.mockReset(); mockForbidden.mockClear();
  ToolRegistry.getInstance().clear(); ToolRegistry.getInstance().register(input_set_latency);
});
afterEach(() => {
  expect(mockForbidden).not.toHaveBeenCalled();
  ToolRegistry.getInstance().clear(); jest.restoreAllMocks();
});
it.each(['ack-switch', 'ack-reopen', 'uncertain-switch'])('preserves %s evidence through actual latency registry and HTTP', async scenario => {
  const registry = ToolRegistry.getInstance();
  const armReply = (): void => {
    mockProject = { id: 'core:first', openedAt: 1, openEpoch: 1 };
    mockSet.mockImplementationOnce(async () => {
      mockProject = { id: scenario === 'ack-reopen' ? 'core:first' : 'core:second', openedAt: 1, openEpoch: 2 };
      return scenario === 'uncertain-switch'
        ? { ok: false, errorCode: 'SETTINGS_COMMIT_UNCERTAIN', error: 'directory sync failed',
          details: { applied: false, persisted: 'unknown', reason: 'directory sync failed', phase: 'DirectorySync' } }
        : { ok: true, data: { success: true } };
    });
  };
  const check = (result: OperationResult): void => {
    expect(result).toMatchObject({ success: false, action: 'input_set_latency',
      error: scenario === 'uncertain-switch' ? 'SETTINGS_COMMIT_UNCERTAIN' : 'PROJECT_CHANGED_WHILE_WAITING',
      errorDetails: scenario === 'uncertain-switch' ? { applied: false, persisted: 'unknown', reason: 'directory sync failed', phase: 'DirectorySync' }
        : { applied: true, persisted: true }, remediation: { retryable: false } });
    expect(result.remediation?.fix).toContain(scenario === 'uncertain-switch' ? 'The durable outcome is unknown.' : 'durably acknowledged');
    for (const key of ['changes', 'events', 'nextSteps'] as const) expect(result[key]).toBeUndefined();
  };
  expect(CORE_PLANNING_READ_TOOLS.has('input_set_latency')).toBe(false);
  armReply();
  let policy: ToolExecutionPolicy | undefined;
  check(await registry.execute('input_set_latency', { samples: 64 }, { actor: LOCAL_OWNER_ACTOR, onPolicy: p => { policy = p; } }));
  expect(policy?.readOnly).toBe(false); expect(() => policy!.assertCurrent()).not.toThrow();
  expect(mockSet).toHaveBeenCalledTimes(1); expect(mockGet).not.toHaveBeenCalled();
  armReply();
  const server = new SASApiServer();
  type Route = { route?: { path: string; stack: Array<{ handle: (req: unknown, res: unknown) => Promise<void> }> }; handle?: { stack?: Route[] } };
  const internal = server as unknown as { app: { router: { stack: Route[] } }; resolveActor: () => typeof LOCAL_OWNER_ACTOR; broadcastSSE: (event: string, data: unknown) => void };
  jest.spyOn(internal, 'resolveActor').mockReturnValue(LOCAL_OWNER_ACTOR);
  // Suppress only event-stream persistence; actual API policy checks and envelope logic still execute.
  const broadcast = jest.spyOn(internal, 'broadcastSSE').mockImplementation(() => undefined);
  try {
    const route = internal.app.router.stack.flatMap(layer => layer.handle?.stack ?? []).find(layer => layer.route?.path === '/execute')?.route;
    expect(route).toBeDefined();
    let body = ''; let status = 200;
    const response = { setHeader: jest.fn(), status: (v: number) => { status = v; return response; },
      json: (v: unknown) => { body = JSON.stringify(v); return response; } };
    await route!.stack[0].handle({ body: { action: 'input_set_latency', params: { samples: 64 } } }, response);
    expect(status).toBe(200); expect(JSON.parse(body).success).toBe(true); check(JSON.parse(body).data);
    expect(mockSet).toHaveBeenCalledTimes(2); expect(mockGet).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith('mutation', expect.objectContaining({ result: expect.objectContaining({ success: false }) }));
  } finally { server.stop(); }
});
