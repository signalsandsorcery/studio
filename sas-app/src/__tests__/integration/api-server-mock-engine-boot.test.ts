/**
 * Phase 5G — boots the real `SASApiServer` against the in-memory
 * `MockEngineClient`, then exercises the lightweight endpoints
 * (/health, /actions, /plan-for-goal) end-to-end.
 *
 * Establishes the harness pattern future apply-round-trip tests can copy:
 *
 *   1. installEngineOverride(createMockEngine())
 *   2. registerAllTools()
 *   3. server = new SASApiServer(); server.start()
 *   4. await fetch(`http://localhost:${actualPort}/api/v1/health`)
 *   5. server.stop(); setSharedEngineOverride(null)
 *
 * Stops short of DB-touching tools (scene_create / dsl_track_create) —
 * those need an in-memory SQLite + migration runner stand-up that's a
 * separate concern. This test pins the boot contract so the full
 * round-trip work in Phase 5H starts from a known-good integration
 * point.
 */

import * as http from 'http';
import {
  setSharedEngineOverride,
  hasSharedEngineOverride,
} from '../../audio-engine/engine-client';
import { createMockEngine } from '../../audio-engine/__test_helpers__/mock-engine-client';

// `SASApiServer.subscribeToDomainEvents` reads
// `DomainEventBus.getInstance()` at construction. ToolRegistry is the
// single chokepoint and a singleton — mock it for this test so we don't
// need to call the real `registerAllTools()` (which transitively pulls
// in the DB).
const mockExecute = jest.fn();
const mockHas = jest.fn();
const mockListTools = jest.fn();
jest.mock('../../main/services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      execute: mockExecute,
      has: mockHas,
      listTools: mockListTools,
      isReadOnly: () => false,
      reloadsUi: () => true, // S-389 follow-up: the renderer-reload gate
    }),
  },
}));

// `gatherCurrentState` (used by /plan-for-goal) calls
// `getSharedEngine()` directly — that's exactly what we want it
// to hit, with the override in place. No mocking needed there.

// project-binding-service is consulted by gatherCurrentState too.
const mockGetCurrentProject = jest.fn();
jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

// `gatherCurrentState` (used by /plan-for-goal) imports
// `getSharedEngine` at module-load time — by the time `beforeAll`
// installs our override the consumer already holds a reference to the real
// accessor. Stub the gatherer wholesale so /plan-for-goal exercises the
// router + chain renderer without touching the engine at all.
const mockGatherCurrentState = jest.fn();
const mockGetPrerequisiteChain = jest.fn();
jest.mock('../../main/services/prerequisite-graph', () => ({
  gatherCurrentState: (opts: unknown) => mockGatherCurrentState(opts),
  getPrerequisiteChain: (...args: unknown[]) => mockGetPrerequisiteChain(...args),
}));

import { SASApiServer } from '../../main/api-server';

/** These tests are about the routes; who may call them (by default only the holder of this boot's token) is tested in api-server-door.s387. */
process.env.SAS_API_AUTH = 'compat';

interface ApiResponse<T = unknown> {
  status: number;
  body: { success: boolean; data?: T; error?: string };
}

function fetchJson<T = unknown>(port: number, path: string): Promise<ApiResponse<T>> {
  return new Promise((resolve, reject) => {
    http
      .get(`http://localhost:${port}${path}`, (res) => {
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

function postJson<T = unknown>(
  port: number,
  path: string,
  payload: unknown,
): Promise<ApiResponse<T>> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(
      `http://localhost:${port}${path}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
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
      },
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

describe('Phase 5G — SASApiServer + mock engine boot', () => {
  let server: SASApiServer;
  let port: number;

  beforeAll(async () => {
    // Install the engine override before the API server boots so any
    // module-level engine resolution (none today, but future-proofing)
    // sees the mock.
    const { engine } = createMockEngine();
    setSharedEngineOverride(engine as unknown as Parameters<typeof setSharedEngineOverride>[0]);
    expect(hasSharedEngineOverride()).toBe(true);

    process.env.SAS_API_PORT = '0';
    server = new SASApiServer();
    server.start();
    delete process.env.SAS_API_PORT;

    // Poll for actual port — `start()` is sync but the listen callback
    // fires on next tick.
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
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    if (!port) throw new Error('SASApiServer did not bind a port');
  });

  afterAll(() => {
    server.stop();
    setSharedEngineOverride(null);
  });

  beforeEach(() => {
    mockExecute.mockReset();
    mockHas.mockReset();
    mockListTools.mockReset();
    mockGetCurrentProject.mockReset();
    mockGatherCurrentState.mockReset();
    mockGetPrerequisiteChain.mockReset();
  });

  // ── Lightweight liveness ────────────────────────────────────────────

  it('GET /health returns ok', async () => {
    const res = await fetchJson(port, '/api/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({ status: 'ok' });
  });

  it('GET /actions surfaces the registered tool list', async () => {
    mockListTools.mockReturnValue([
      { name: 'sas_inspect_project', description: 'inspect', inputSchema: { type: 'object' } },
      { name: 'make_beat', description: 'compose', inputSchema: { type: 'object' } },
    ]);
    const res = await fetchJson<Array<{ name: string }>>(port, '/api/v1/actions');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const names = (res.body.data ?? []).map((t) => t.name);
    expect(names).toEqual(['sas_inspect_project', 'make_beat']);
  });

  // ── /execute round-trip ──────────────────────────────────────────────

  it('POST /execute dispatches to ToolRegistry and returns the envelope', async () => {
    mockHas.mockReturnValue(true);
    mockExecute.mockResolvedValue({
      success: true,
      action: 'sas_inspect_project',
      message: 'Inspected',
      changes: { project: { name: 'Test' } },
    });
    const res = await postJson<{ success: boolean; changes?: { project: { name: string } } }>(
      port,
      '/api/v1/execute',
      { action: 'sas_inspect_project', params: {} },
    );
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data?.changes?.project?.name).toBe('Test');
    expect(mockExecute).toHaveBeenCalledWith('sas_inspect_project', {}, expect.any(Object));
  });

  it('POST /execute returns 404 for unknown action', async () => {
    mockHas.mockReturnValue(false);
    const res = await postJson(port, '/api/v1/execute', {
      action: 'no_such_tool',
      params: {},
    });
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain('Unknown action');
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('POST /execute returns 400 when action is missing', async () => {
    const res = await postJson(port, '/api/v1/execute', {});
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('POST /plan-for-goal returns 400 for empty goal (no engine call needed)', async () => {
    const res = await postJson(port, '/api/v1/plan-for-goal', { goal: '' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  // ── Phase 5H — /plan-for-goal hits the goal-router end to end ─────────

  it('POST /plan-for-goal routes "make me a beat" → make_beat', async () => {
    mockGatherCurrentState.mockResolvedValue({
      boundProject: null,
      scenes: [],
      tracks: [],
      engineReachable: true,
    });
    mockGetPrerequisiteChain.mockReturnValue([
      {
        id: 'project_bound',
        status: 'missing',
        description: 'A bound project',
        observed: 'no project bound',
        cli: 'sas run create_project -p name="My Set"',
        mcp: { tool: 'create_project', args: { name: 'My Set' } },
      },
    ]);

    const res = await postJson(port, '/api/v1/plan-for-goal', {
      goal: 'make me a beat',
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const data = res.body.data as {
      tool?: string;
      goal?: string;
      prerequisiteChain?: Array<{ id: string; status: string }>;
    };
    expect(data?.tool).toBe('make_beat');
    expect(data?.goal).toBe('make me a beat');
    expect(data?.prerequisiteChain).toHaveLength(1);
    expect(data?.prerequisiteChain?.[0]?.id).toBe('project_bound');
    // Confirm gatherCurrentState was called with the routed role hint
    // (the goal-router infers it from "make me a beat").
    expect(mockGatherCurrentState).toHaveBeenCalledWith(expect.any(Object));
    // And the chain renderer was asked for `make_beat`'s prereq chain.
    expect(mockGetPrerequisiteChain).toHaveBeenCalledWith(
      'make_beat',
      expect.any(Object),
      'make me a beat',
    );
  });

  it.each([
    ['compose a full scene', 'compose_scene'],
    ['add a transition', 'create_transition_scene'],
    ['summarize the project', 'summarize_project'],
    ['revise the bass', 'revise_track'],
    ['revise the scene', 'revise_scene'],
  ])('routes %p to %p via the goal-router', async (goal, expectedTool) => {
    mockGatherCurrentState.mockResolvedValue({
      boundProject: null,
      scenes: [],
      tracks: [],
      engineReachable: true,
    });
    mockGetPrerequisiteChain.mockReturnValue([]);

    const res = await postJson(port, '/api/v1/plan-for-goal', { goal });

    expect(res.status).toBe(200);
    const data = res.body.data as { tool?: string };
    expect(data?.tool).toBe(expectedTool);
  });
});
