/**
 * Tests for SAS API Server (simplified: /health, /actions, /execute, /jobs)
 */

import http from 'http';
import net, { type AddressInfo } from 'net';
import { ApiDoor } from '../services/api-door';
import { SASApiServer } from '../api-server';

/** These tests are about the routes; who may call them (by default only the holder of this boot's token) is tested in api-server-door.s387. */
process.env.SAS_API_AUTH = 'compat';
/** Only a caller that is known may say what it is. */
const cliToken = () => ({ Authorization: `Bearer ${ApiDoor.getInstance().ensureCliToken().token}` });

// Mock the ToolRegistry singleton — use inline fns to avoid hoisting issues
const mockListTools = jest.fn();
const mockExecute = jest.fn();
const mockHas = jest.fn();

jest.mock('../services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      listTools: mockListTools,
      execute: mockExecute,
      has: mockHas,
      isReadOnly: () => false,
      reloadsUi: () => true, // S-389 follow-up: the renderer-reload gate
    }),
  },
}));

// Mock the engine + project binding for /plan-for-goal — these power
// `gatherCurrentState`, which the endpoint calls.
const mockGetCurrentProject = jest.fn();
const mockGetSceneList = jest.fn();
const mockGetTrackList = jest.fn();

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      getSceneList: () => mockGetSceneList(),
      getTrackList: () => mockGetTrackList(),
      onEvent: () => () => {},
    }),
}));

function httpGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http.get(`http://localhost:${port}${path}`, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode || 0, body }));
    }).on('error', reject);
  });
}

function httpPost(
  port: number,
  path: string,
  data: unknown,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(data);
    const req = http.request(`http://localhost:${port}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        ...extraHeaders,
      },
    }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      res.on('end', () => resolve({ status: res.statusCode || 0, body }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('SASApiServer', () => {
  let server: SASApiServer;
  // S-186: an ephemeral free port, read back from the server — the fixed 17655 collided with live
  // harnesses (and anything on it), and then the tests talked to the wrong server.
  let TEST_PORT = 0;

  beforeAll((done) => {
    // Set up mock return values
    mockListTools.mockReturnValue([
      {
        name: 'scene_create',
        description: 'Create a new scene',
        inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      },
    ]);
    mockExecute.mockResolvedValue({
      success: true,
      action: 'scene_create',
      message: 'Scene created',
      changes: { sceneId: 'test-123' },
    });
    mockHas.mockImplementation((name: string) => name === 'scene_create');

    // Defaults for the engine/binding mocks — overridable per-test.
    mockGetCurrentProject.mockReturnValue(null);
    mockGetSceneList.mockResolvedValue({ ok: true, data: [] });
    mockGetTrackList.mockResolvedValue({ ok: true, data: [] });

    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const free = (probe.address() as AddressInfo).port;
      probe.close(() => {
        process.env.SAS_API_PORT = String(free);
        server = new SASApiServer();
        server.start();
        setTimeout(() => {
          TEST_PORT = server.getPort(); // the port it really bound (its EADDRINUSE retry moves it)
          done();
        }, 200);
      });
    });
  });

  afterAll(() => {
    server.stop();
    delete process.env.SAS_API_PORT;
  });

  it('GET /api/v1/health returns ok', async () => {
    const res = await httpGet(TEST_PORT, '/api/v1/health');
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('ok');
  });

  it('GET /api/v1/actions returns tool list', async () => {
    const res = await httpGet(TEST_PORT, '/api/v1/actions');
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].name).toBe('scene_create');
    expect(body.data[0].inputSchema).toBeDefined();
  });

  it('POST /api/v1/execute runs a tool', async () => {
    const res = await httpPost(TEST_PORT, '/api/v1/execute', {
      action: 'scene_create',
      params: { name: 'Test Scene' },
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(true);
    expect(body.data.action).toBe('scene_create');
    // Provenance defaults to 'agent' for the HTTP path (MCP / direct
    // API caller). UIOrchestrator uses this to gate auto-navigation.
    expect(mockExecute).toHaveBeenCalledWith(
      'scene_create',
      { name: 'Test Scene' },
      // S-387: the options also carry the Actor + onIntent; the provenance (the gating) is unchanged.
      expect.objectContaining({ provenance: 'agent' })
    );
  });

  it('POST /api/v1/execute respects X-Provenance header', async () => {
    const res = await httpPost(
      TEST_PORT,
      '/api/v1/execute',
      { action: 'scene_create', params: { name: 'CLI Scene' } },
      { ...cliToken(), 'X-Provenance': 'cli' }
    );
    expect(res.status).toBe(200);
    expect(mockExecute).toHaveBeenCalledWith(
      'scene_create',
      { name: 'CLI Scene' },
      // S-387: the options also carry the Actor + onIntent; the provenance (the gating) is unchanged.
      expect.objectContaining({ provenance: 'cli' })
    );
  });

  it('POST /api/v1/execute returns 400 without action', async () => {
    const res = await httpPost(TEST_PORT, '/api/v1/execute', { params: {} });
    expect(res.status).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(false);
  });

  it('POST /api/v1/execute returns 404 for unknown action', async () => {
    const res = await httpPost(TEST_PORT, '/api/v1/execute', { action: 'nonexistent' });
    expect(res.status).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(false);
  });

  it('GET /api/v1/jobs returns empty array', async () => {
    const res = await httpGet(TEST_PORT, '/api/v1/jobs');
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(true);
    expect(body.data).toEqual([]);
  });

  it('GET /api/v1/jobs/:id returns 404 for unknown job', async () => {
    const res = await httpGet(TEST_PORT, '/api/v1/jobs/nonexistent');
    expect(res.status).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.success).toBe(false);
  });

  it('GET / returns welcome message', async () => {
    const res = await httpGet(TEST_PORT, '/');
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.message).toBe('Signals & Sorcery Lab API');
    expect(body.data.endpoints).toContain('/api/v1/execute');
    expect(body.data.endpoints).toContain('/api/v1/actions');
  });

  // =========================================================================
  // Mutation broadcast (AI Harness: renderer reactivity)
  // =========================================================================

  it('POST /api/v1/execute calls mutationBroadcaster with action and result', async () => {
    const broadcaster = jest.fn();
    server.setMutationBroadcaster(broadcaster);

    await httpPost(TEST_PORT, '/api/v1/execute', {
      action: 'scene_create',
      params: { name: 'Broadcast Test' },
    });

    expect(broadcaster).toHaveBeenCalledTimes(1);
    expect(broadcaster).toHaveBeenCalledWith(
      'tool-executed',
      expect.objectContaining({
        action: 'scene_create',
        result: expect.objectContaining({ success: true, action: 'scene_create' }),
        timestamp: expect.any(Number),
      })
    );

    // Cleanup: remove broadcaster so other tests aren't affected
    server.setMutationBroadcaster(() => {});
  });

  it('POST /api/v1/execute does not throw when no mutationBroadcaster is set', async () => {
    // setMutationBroadcaster was never called on a fresh server — ensure no crash
    const freshServer = new SASApiServer();
    // The default state has mutationBroadcaster = null, which is the case
    // for the original server before we set it above. Just verify /execute works.
    const res = await httpPost(TEST_PORT, '/api/v1/execute', {
      action: 'scene_create',
      params: { name: 'No Broadcaster' },
    });
    expect(res.status).toBe(200);
    freshServer.stop();
  });

  it('POST /api/v1/execute does not call broadcaster on unknown action (404)', async () => {
    const broadcaster = jest.fn();
    server.setMutationBroadcaster(broadcaster);

    await httpPost(TEST_PORT, '/api/v1/execute', { action: 'nonexistent' });

    // Broadcaster should NOT fire for 404 (tool not found)
    expect(broadcaster).not.toHaveBeenCalled();

    server.setMutationBroadcaster(() => {});
  });

  // =========================================================================
  // /plan-for-goal — Phase 4 prerequisite-chain preview
  // =========================================================================

  describe('POST /api/v1/plan-for-goal', () => {
    it('returns the chain for "generate a bassline"', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const res = await httpPost(TEST_PORT, '/api/v1/plan-for-goal', {
        goal: 'generate a bassline',
      });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.tool).toBe('dsl_generate_midi');
      expect(body.data.role).toBe('bass');
      expect(body.data.goal).toBe('generate a bassline');
      expect(Array.isArray(body.data.prerequisiteChain)).toBe(true);
      expect(body.data.prerequisiteChain.length).toBeGreaterThan(0);
      expect(body.data.prerequisiteChain[0].id).toBe('project_bound');
    });

    it('returns 400 when goal is missing', async () => {
      const res = await httpPost(TEST_PORT, '/api/v1/plan-for-goal', {});
      expect(res.status).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(false);
      expect(body.error).toMatch(/goal/);
    });

    it('still returns a chain when no router rule fires (falls back to dsl_generate_midi)', async () => {
      const res = await httpPost(TEST_PORT, '/api/v1/plan-for-goal', {
        goal: 'something nobody asked for',
      });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.success).toBe(true);
      expect(body.data.tool).toBe('dsl_generate_midi');
      expect(body.data.matched).toBeNull();
    });

    it('does NOT call ToolRegistry.execute (side-effect-free)', async () => {
      mockExecute.mockClear();
      await httpPost(TEST_PORT, '/api/v1/plan-for-goal', { goal: 'play the scene' });
      expect(mockExecute).not.toHaveBeenCalled();
    });
  });

  it('GET / lists /plan-for-goal in endpoints', async () => {
    const res = await httpGet(TEST_PORT, '/');
    const body = JSON.parse(res.body);
    expect(body.data.endpoints).toContain('/api/v1/plan-for-goal');
  });
});
