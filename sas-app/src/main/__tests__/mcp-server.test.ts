/**
 * Native MCP server contract tests — Phase 5B.
 *
 * Round-trip every primitive over `InMemoryTransport` (the SDK's in-process
 * transport pair) so we assert tool registration, dispatch routing, and
 * error semantics without spinning up Express. Production transports (SSE,
 * stdio) are exercised by the lifecycle test at the bottom.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { allowedHostNames } from '../local-hosts';
import { FOREIGN_PAGES, FROM_HERE } from './local-pages.fixture';
import { SasMcpServer } from '../mcp-server';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { OperationResult } from '../../shared/types/tool-registry.types';

// The discovery file goes to a folder of this test: the real one belongs to the app that may be running here.
let mockRuntimeDir = '';
jest.mock('../../shared/paths', () => ({
  ...(jest.requireActual('../../shared/paths') as Record<string, unknown>),
  getRuntimeDir: () => mockRuntimeDir,
}));

// ---- ToolRegistry mock ------------------------------------------------------
// The MCP server is a thin protocol adapter — every dispatch funnels through
// ToolRegistry.execute(). Mocking it lets us assert the exact action+params
// each MCP tool produces.
const mockExecute = jest.fn<Promise<OperationResult>, [string, Record<string, unknown>, unknown?]>();
const mockHas = jest.fn<boolean, [string]>();

jest.mock('../services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      execute: mockExecute,
      has: mockHas,
    }),
  },
}));

const KNOWN_ACTIONS = new Set([
  'sas_inspect_project',
  'sas_inspect_scene',
  'sas_inspect_track',
  'sas_inspect_history',
  'sas_create_plan',
  'sas_validate_plan',
  'sas_apply_plan',
  'sas_render_preview',
  'user_undo',
  'tool_search',
  'wait_for_job',
  // Granular pass-through example
  'scene_create',
]);

function ok(action: string, changes: Record<string, unknown> = {}): OperationResult {
  return { success: true, action, message: `${action} OK`, changes };
}

async function withConnectedClient<T>(
  fn: (client: Client, server: SasMcpServer) => Promise<T>,
): Promise<T> {
  const server = new SasMcpServer({ port: 0 });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connectTransport(serverTransport),
    client.connect(clientTransport),
  ]);
  try {
    return await fn(client, server);
  } finally {
    await client.close();
    await server.stop();
  }
}

beforeEach(() => {
  mockExecute.mockReset();
  mockHas.mockReset();
  mockHas.mockImplementation((name: string) => KNOWN_ACTIONS.has(name));
});

// ----------------------------------------------------------------------------
// tools/list contract
// ----------------------------------------------------------------------------

describe('SasMcpServer — tools/list', () => {
  it('exposes exactly the 6 primitives + 2 meta-tools (Anthropic ceiling)', async () => {
    await withConnectedClient(async (client) => {
      const result = await client.listTools();
      const names = result.tools.map((t) => t.name).sort();
      expect(names).toEqual([...SasMcpServer.DEFAULT_TOOL_NAMES].sort());
    });
  });

  it('every primitive ships a non-empty description', async () => {
    await withConnectedClient(async (client) => {
      const result = await client.listTools();
      for (const tool of result.tools) {
        expect(typeof tool.description).toBe('string');
        expect(tool.description!.length).toBeGreaterThan(20);
      }
    });
  });
});

// ----------------------------------------------------------------------------
// sas_inspect routing
// ----------------------------------------------------------------------------

describe('sas_inspect — resource routing', () => {
  it('routes resource=project to sas_inspect_project', async () => {
    mockExecute.mockResolvedValue(ok('sas_inspect_project', { project: { id: 'p1' } }));
    await withConnectedClient(async (client) => {
      const result = await client.callTool({
        name: 'sas_inspect',
        arguments: { resource: 'project', include: ['scenes', 'tracks'] },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        'sas_inspect_project',
        { include: ['scenes', 'tracks'] },
        expect.any(Object),
      );
      expect(result.isError).toBeFalsy();
    });
  });

  it.each([
    ['scene', 'sas_inspect_scene', { sceneId: 's1' }],
    ['track', 'sas_inspect_track', { trackId: 't1' }],
  ])('routes resource=%s with id=%s.id', async (resource, action, expectedParams) => {
    mockExecute.mockResolvedValue(ok(action));
    await withConnectedClient(async (client) => {
      await client.callTool({
        name: 'sas_inspect',
        arguments: { resource, id: Object.values(expectedParams)[0] },
      });
      expect(mockExecute).toHaveBeenCalledWith(action, expectedParams, expect.any(Object));
    });
  });

  it('routes resource=history with limit', async () => {
    mockExecute.mockResolvedValue(ok('sas_inspect_history', { history: [] }));
    await withConnectedClient(async (client) => {
      await client.callTool({
        name: 'sas_inspect',
        arguments: { resource: 'history', limit: 5 },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        'sas_inspect_history',
        { limit: 5 },
        expect.any(Object),
      );
    });
  });

  it('returns isError when resource is unknown', async () => {
    await withConnectedClient(async (client) => {
      const result = await client.callTool({
        name: 'sas_inspect',
        arguments: { resource: 'bogus' as unknown as 'project' },
      });
      // SDK validates inputSchema before reaching our handler — invalid enum
      // values surface as an error result rather than a thrown exception.
      expect(result.isError).toBe(true);
      expect(mockExecute).not.toHaveBeenCalled();
    });
  });
});

// ----------------------------------------------------------------------------
// 1-to-1 primitive dispatch
// ----------------------------------------------------------------------------

describe('Plan-loop primitives — 1-to-1 dispatch', () => {
  it('sas_create_plan forwards intent + type', async () => {
    mockExecute.mockResolvedValue(ok('sas_create_plan', { plan: { id: 'p-1' } }));
    await withConnectedClient(async (client) => {
      await client.callTool({
        name: 'sas_create_plan',
        arguments: { intent: 'make a beat', type: 'scene_create' },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        'sas_create_plan',
        { intent: 'make a beat', type: 'scene_create' },
        expect.any(Object),
      );
    });
  });

  it('sas_validate_plan forwards the plan object verbatim', async () => {
    mockExecute.mockResolvedValue(
      ok('sas_validate_plan', { validation: { valid: true, errors: [], warnings: [] } }),
    );
    const plan = { id: 'p-1', steps: [{ id: 's1', type: 'scene_create', inputs: {} }] };
    await withConnectedClient(async (client) => {
      await client.callTool({ name: 'sas_validate_plan', arguments: { plan } });
      expect(mockExecute).toHaveBeenCalledWith(
        'sas_validate_plan',
        { plan },
        expect.any(Object),
      );
    });
  });

  it('sas_apply_plan forwards every flag', async () => {
    mockExecute.mockResolvedValue(
      ok('sas_apply_plan', { apply: { plan_id: 'p-1', applied_steps: 2, total_steps: 2 } }),
    );
    const plan = { id: 'p-1', steps: [] };
    await withConnectedClient(async (client) => {
      await client.callTool({
        name: 'sas_apply_plan',
        arguments: {
          plan,
          checkpointName: 'pre-test',
          skipCheckpoint: false,
          dryRun: true,
        },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        'sas_apply_plan',
        { plan, checkpointName: 'pre-test', skipCheckpoint: false, dryRun: true },
        expect.any(Object),
      );
    });
  });

  it('sas_render_preview forwards scene + track + render-time overrides', async () => {
    mockExecute.mockResolvedValue(
      ok('sas_render_preview', {
        audio: { url: 'file:///x.wav', durationSeconds: 4, cacheHit: true },
      }),
    );
    await withConnectedClient(async (client) => {
      await client.callTool({
        name: 'sas_render_preview',
        arguments: { sceneId: 's1', refresh: true, bpm: 120, bars: 4 },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        'sas_render_preview',
        { sceneId: 's1', refresh: true, bpm: 120, bars: 4 },
        expect.any(Object),
      );
    });
  });

  it('sas_undo undoes the newest step of the one history', async () => {
    mockExecute.mockResolvedValue(ok('user_undo', { label: 'Delete track' }));
    await withConnectedClient(async (client) => {
      await client.callTool({ name: 'sas_undo', arguments: {} });
      expect(mockExecute).toHaveBeenCalledWith('user_undo', {}, expect.any(Object));
    });
  });

  // -----------------------------------------------------------------------
  // C-2 — sas_wait_for_job. The MCP-side async-blocking primitive that
  // mirrors the CLI / HTTP wait_for_job route. Dispatches to the same
  // wait_for_job ToolRegistry tool used by the other surfaces.
  // -----------------------------------------------------------------------

  it('sas_wait_for_job dispatches the wait_for_job registry tool with the jobId', async () => {
    mockExecute.mockResolvedValue(
      ok('wait_for_job', {
        id: 'job-1',
        status: 'completed',
        operation: 'compose_scene',
      }),
    );
    await withConnectedClient(async (client) => {
      const result = await client.callTool({
        name: 'sas_wait_for_job',
        arguments: { jobId: 'job-1' },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        'wait_for_job',
        { jobId: 'job-1' },
        expect.any(Object),
      );
      expect(result.isError).toBeFalsy();
    });
  });

  it('sas_wait_for_job forwards timeoutMs when provided', async () => {
    mockExecute.mockResolvedValue(
      ok('wait_for_job', { id: 'job-1', status: 'running' }),
    );
    await withConnectedClient(async (client) => {
      await client.callTool({
        name: 'sas_wait_for_job',
        arguments: { jobId: 'job-1', timeoutMs: 30000 },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        'wait_for_job',
        { jobId: 'job-1', timeoutMs: 30000 },
        expect.any(Object),
      );
    });
  });
});

// ----------------------------------------------------------------------------
// Meta-tools: tool_search + sas_run
// ----------------------------------------------------------------------------

describe('Meta-tools — progressive disclosure', () => {
  it('tool_search forwards query + limit to the registry tool_search', async () => {
    mockExecute.mockResolvedValue(ok('tool_search', { matches: [], query: 'export' }));
    await withConnectedClient(async (client) => {
      await client.callTool({
        name: 'tool_search',
        arguments: { query: 'export wav', limit: 3 },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        'tool_search',
        { query: 'export wav', limit: 3 },
        expect.any(Object),
      );
    });
  });

  it('sas_run dispatches an arbitrary registered action with its params', async () => {
    mockExecute.mockResolvedValue(ok('scene_create', { sceneId: 'new' }));
    await withConnectedClient(async (client) => {
      await client.callTool({
        name: 'sas_run',
        arguments: { action: 'scene_create', params: { name: 'Verse' } },
      });
      expect(mockExecute).toHaveBeenCalledWith(
        'scene_create',
        { name: 'Verse' },
        expect.any(Object),
      );
    });
  });

  it('sas_run returns isError when the action is unknown', async () => {
    await withConnectedClient(async (client) => {
      const result = await client.callTool({
        name: 'sas_run',
        arguments: { action: 'this_does_not_exist', params: {} },
      });
      expect(result.isError).toBe(true);
      expect(mockExecute).not.toHaveBeenCalled();
    });
  });

  it('sas_run handles missing params by passing an empty object', async () => {
    mockExecute.mockResolvedValue(ok('scene_create'));
    await withConnectedClient(async (client) => {
      await client.callTool({
        name: 'sas_run',
        arguments: { action: 'scene_create' },
      });
      expect(mockExecute).toHaveBeenCalledWith('scene_create', {}, expect.any(Object));
    });
  });
});

// ----------------------------------------------------------------------------
// Error semantics
// ----------------------------------------------------------------------------

describe('Error propagation', () => {
  it('OperationResult.success === false surfaces as isError on the client', async () => {
    mockExecute.mockResolvedValue({
      success: false,
      action: 'sas_apply_plan',
      message: 'Validation failed',
      error: 'invalid_plan',
    });
    await withConnectedClient(async (client) => {
      const result = await client.callTool({
        name: 'sas_apply_plan',
        arguments: { plan: { id: 'p1', steps: [] } },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      expect(text).toContain('"success": false');
      expect(text).toContain('"error": "invalid_plan"');
    });
  });

  it('thrown handler errors surface as isError without crashing the connection', async () => {
    mockExecute.mockRejectedValue(new Error('engine offline'));
    await withConnectedClient(async (client) => {
      const result = await client.callTool({
        name: 'sas_render_preview',
        arguments: {},
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ type: string; text: string }>)[0].text;
      expect(text).toContain('engine offline');
      // The connection survives — listTools still works.
      const after = await client.listTools();
      expect(after.tools.length).toBe(SasMcpServer.DEFAULT_TOOL_NAMES.length);
    });
  });
});

// ----------------------------------------------------------------------------
// Static contract — guards the "≤6 primitives" Anthropic ceiling
// ----------------------------------------------------------------------------

describe('Static contract', () => {
  it('exposes 6 primitives in PRIMITIVE_TOOL_NAMES (Anthropic default-discovery ceiling)', () => {
    expect(SasMcpServer.PRIMITIVE_TOOL_NAMES.length).toBe(6);
  });

  it('DEFAULT_TOOL_NAMES is primitives + meta-tools + sas_wait_for_job (9 total)', () => {
    // 6 primitives + tool_search + sas_run + sas_wait_for_job.
    // sas_wait_for_job is the async-blocking parity primitive — see C-2 in
    // docs/chat-cli-architecture.md.
    expect(SasMcpServer.DEFAULT_TOOL_NAMES.length).toBe(9);
    for (const primitive of SasMcpServer.PRIMITIVE_TOOL_NAMES) {
      expect(SasMcpServer.DEFAULT_TOOL_NAMES).toContain(primitive);
    }
    expect(SasMcpServer.DEFAULT_TOOL_NAMES).toContain('tool_search');
    expect(SasMcpServer.DEFAULT_TOOL_NAMES).toContain('sas_run');
    expect(SasMcpServer.DEFAULT_TOOL_NAMES).toContain('sas_wait_for_job');
  });
});

// ----------------------------------------------------------------------------
// Lifecycle — Express SSE server start/stop + discovery file
// ----------------------------------------------------------------------------

describe('Lifecycle — SSE + discovery file', () => {
  let port = 0;
  let server: SasMcpServer;
  const begin = async (): Promise<void> => {
    port = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address() as net.AddressInfo; probe.close(() => resolve(free)); });
    });
    server = new SasMcpServer({ port });
    await server.start();
  };
  beforeEach(() => { mockRuntimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-runtime-')); });
  afterEach(async () => {
    await server.stop();
    fs.rmSync(mockRuntimeDir, { recursive: true, force: true });
  });
  /** The status of a request that names this host. */
  const asked = (host: string, method: string, route: string, more: Record<string, string> = {}): Promise<number> => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: route, method, headers: { host, 'content-type': 'application/json', ...more }, agent: false }, (res) => { resolve(res.statusCode ?? 0); res.destroy(); });
    request.on('error', reject);
    request.end(method === 'POST' ? '{}' : undefined);
  });

  it('start() writes the discovery file, in this test\'s own folder; stop() removes it', async () => {
    await begin();
    const file = SasMcpServer.getDiscoveryFilePath();
    expect(file).toBe(path.join(mockRuntimeDir, 'mcp.json'));
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toMatchObject({ server: 'native-mcp', transport: 'sse', port });
    await server.stop();
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a page that points its own name at this computer is refused on every route; the names of this computer are served with a valid token (SAS-011)', async () => {
    await begin();
    const { token } = JSON.parse(fs.readFileSync(SasMcpServer.getDiscoveryFilePath(), 'utf-8')) as { token: string };
    const auth = { authorization: `Bearer ${token}` };
    for (const host of [`evil.example:${port}`, 'localhost.evil.example', '192.168.1.7']) {
      expect([host, await asked(host, 'GET', '/sse', auth), await asked(host, 'POST', '/message?sessionId=x', auth), await asked(host, 'GET', '/health')]).toEqual([host, 403, 403, 403]);
    }
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, `host.docker.internal:${port}`]) {
      expect([host, await asked(host, 'GET', '/sse'), await asked(host, 'GET', '/sse', auth), await asked(host, 'GET', '/health')]).toEqual([host, 401, 200, 200]);
    }
  });

  it('a page from elsewhere that asks 127.0.0.1 itself is refused on every route; a page of this computer and a program are served with a valid token', async () => {
    await begin();
    const { token } = JSON.parse(fs.readFileSync(SasMcpServer.getDiscoveryFilePath(), 'utf-8')) as { token: string };
    const host = `127.0.0.1:${port}`;
    for (const page of FOREIGN_PAGES) {
      expect([page, await asked(host, 'GET', '/sse', { ...page, authorization: `Bearer ${token}` }), await asked(host, 'POST', '/message?sessionId=x', { ...page, authorization: `Bearer ${token}` }), await asked(host, 'GET', '/health', page)]).toEqual([page, 403, 403, 403]);
    }
    for (const page of FROM_HERE) expect([page, await asked(host, 'GET', '/sse', { ...page, authorization: `Bearer ${token}` }), await asked(host, 'GET', '/health', page)]).toEqual([page, 200, 200]);
  });

  it('a client connects by the address and bearer token in the discovery file, and its messages are taken', async () => {
    await begin();
    const { mcpEndpoint, token } = JSON.parse(fs.readFileSync(SasMcpServer.getDiscoveryFilePath(), 'utf-8')) as { mcpEndpoint: string; token: string };
    const { host, pathname } = new URL(mcpEndpoint);
    const stream = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: pathname, headers: { host, authorization: `Bearer ${token}` }, agent: false }, resolve).on('error', reject);
    });
    const next = (): Promise<string> => new Promise((resolve) => stream.once('data', (data: Buffer) => resolve(String(data))));
    const route = /data: (\S+)/.exec(await next())![1]!;
    const answer = next();
    const status = await new Promise<number>((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port, path: route, method: 'POST', headers: { host, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, agent: false }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      request.on('error', reject);
      request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }));
    });
    expect(status).toBe(202);
    expect(await answer).toContain('signals-and-sorcery');
    stream.destroy();
  });

  it('opened to the network on purpose, it is also asked by this computer\'s own addresses and name, and by no other', () => {
    const names = allowedHostNames('0.0.0.0');
    for (const one of Object.values(os.networkInterfaces()).flatMap((all) => all ?? [])) expect(names).toContain(one.family === 'IPv6' ? `[${one.address}]` : one.address);
    expect(names).toEqual(expect.arrayContaining(['localhost', os.hostname().toLowerCase()]));
    expect(allowedHostNames('127.0.0.1')).toEqual(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal', '127.0.0.1']);
  });
});
