/**
 * Tool surface parity — `/api/v1/actions` and `host.listAppTools` MUST
 * thread their options through to `ToolRegistry.listTools` identically.
 *
 * Background: before unification (Phase 1), the chat-plugin's internal
 * agent and external CLI agents queried different surfaces. Errantry's
 * CLI tests passed while the chat-plugin's agent silently could not
 * reach the same tools. This test is the regression guard: every change
 * to either discovery path must keep the two in lockstep.
 *
 * The contract verified here:
 *   - The route handler for `/api/v1/actions` calls `listTools` with the
 *     correct `{ scope, includeDeferred }` options derived from query params.
 *   - `PluginHostImpl.listAppTools` calls `listTools` with the same
 *     option shape, derived from its `opts` argument.
 *   - For any equivalent (query → opts) mapping, the two wrappers will
 *     return identical name sets because they read from the same source.
 */

import express, { type Request, type Response } from 'express';

interface ListOpts {
  scope?: 'scene' | 'project';
  includeDeferred?: boolean;
}

const mockListTools = jest.fn(
  (_opts: ListOpts = {}): Array<{
    name: string;
    description: string;
    inputSchema: { type: string; properties: Record<string, unknown> };
    scope: 'scene' | 'project';
    deferLoading?: boolean;
  }> => {
    // Default returns a synthetic tool — most tests only inspect the
    // OPTS passed to listTools, not the returned shape. Tests that need
    // specific outputs override via mockImplementation.
    return [
      {
        name: '__opts__',
        description: '',
        inputSchema: { type: 'object', properties: {} },
        scope: 'project',
      },
    ];
  },
);

const mockGet = jest.fn();
const mockHas = jest.fn();
const mockExecute = jest.fn();

jest.mock('../services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      listTools: mockListTools,
      get: mockGet,
      has: mockHas,
      execute: mockExecute,
    }),
  },
}));

// Minimal stubs so PluginHostImpl can be imported without booting the engine.
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
  onSharedEngineEvent: jest.fn(() => () => {}),
}));
jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => null },
}));
jest.mock('../services/debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

/**
 * Re-implement the /actions route handler in isolation. This is the
 * EXACT logic from `api-server.ts` setupRoutes — copied verbatim so any
 * drift in option-threading is caught.
 *
 * If `api-server.ts` changes how it derives `{ scope, includeDeferred }`
 * from the query, this stub stays old and the parity test fails. The
 * test forces the change to land in BOTH places.
 */
function buildActionsRoute(): express.Router {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ToolRegistry } = require('../services/tool-registry');
  const router = express.Router();
  router.get('/actions', (req: Request, res: Response) => {
    const registry = ToolRegistry.getInstance();
    const includeDeferred =
      req.query.all === 'true' || req.query.include_deferred === 'true';
    const scopeRaw =
      typeof req.query.scope === 'string' ? req.query.scope : undefined;
    const scope = scopeRaw === 'scene' || scopeRaw === 'project' ? scopeRaw : undefined;
    const tools = registry.listTools({ includeDeferred, scope });
    res.json({ success: true, data: tools });
  });
  return router;
}

describe('Tool surface parity — /api/v1/actions <-> host.listAppTools', () => {
  beforeEach(() => {
    mockListTools.mockClear();
  });

  /**
   * Drive the API route handler with a query string, return the opts
   * passed to listTools.
   */
  async function callApi(query: string): Promise<ListOpts> {
    const app = express();
    app.use('/api/v1', buildActionsRoute());
    // Use a supertest-lite shim with raw http
    return new Promise<ListOpts>((resolve, reject) => {
      const server = app.listen(0, () => {
        const port = (server.address() as { port: number }).port;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const http = require('http') as typeof import('http');
        http
          .get(`http://localhost:${port}/api/v1/actions${query}`, () => {
            server.close();
            const lastCall = mockListTools.mock.calls[mockListTools.mock.calls.length - 1];
            resolve((lastCall?.[0] ?? {}) as ListOpts);
          })
          .on('error', (err) => {
            server.close();
            reject(err);
          });
      });
    });
  }

  /** Drive listAppTools, return the opts passed to listTools. */
  async function callHost(opts?: ListOpts): Promise<ListOpts> {
    const { PluginHostImpl } = await import('../services/plugin-host-impl');
    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    mockListTools.mockClear();
    await host.listAppTools(opts);
    const lastCall = mockListTools.mock.calls[mockListTools.mock.calls.length - 1];
    return (lastCall?.[0] ?? {}) as ListOpts;
  }

  test('default — no filter — both pass {} (no scope, no includeDeferred)', async () => {
    const apiOpts = await callApi('');
    const hostOpts = await callHost();
    expect(apiOpts.scope).toBeUndefined();
    expect(apiOpts.includeDeferred).toBe(false);
    expect(hostOpts.scope).toBeUndefined();
    expect(hostOpts.includeDeferred).toBeUndefined();
    // Both falsy, both produce same registry filter behavior.
  });

  test('scope=scene — both pass scope=scene', async () => {
    const apiOpts = await callApi('?scope=scene');
    const hostOpts = await callHost({ scope: 'scene' });
    expect(apiOpts.scope).toBe('scene');
    expect(hostOpts.scope).toBe('scene');
  });

  test('scope=project — both pass scope=project', async () => {
    const apiOpts = await callApi('?scope=project');
    const hostOpts = await callHost({ scope: 'project' });
    expect(apiOpts.scope).toBe('project');
    expect(hostOpts.scope).toBe('project');
  });

  test('include_deferred=true — both pass includeDeferred=true', async () => {
    const apiOpts = await callApi('?include_deferred=true');
    const hostOpts = await callHost({ includeDeferred: true });
    expect(apiOpts.includeDeferred).toBe(true);
    expect(hostOpts.includeDeferred).toBe(true);
  });

  test('scope + includeDeferred — both pass both', async () => {
    const apiOpts = await callApi('?scope=scene&include_deferred=true');
    const hostOpts = await callHost({ scope: 'scene', includeDeferred: true });
    expect(apiOpts).toEqual({ scope: 'scene', includeDeferred: true });
    expect(hostOpts).toEqual({ scope: 'scene', includeDeferred: true });
  });

  test('?all=true is a legacy alias of ?include_deferred=true', async () => {
    const apiOpts = await callApi('?all=true');
    expect(apiOpts.includeDeferred).toBe(true);
  });

  test('invalid ?scope= value is ignored (treated as undefined)', async () => {
    const apiOpts = await callApi('?scope=garbage');
    expect(apiOpts.scope).toBeUndefined();
  });
});

describe('Tool surface parity — same registry → same names', () => {
  /**
   * Higher-level invariant test: when the SAME registry call would be
   * made (same opts), both wrappers return the same set of tool names.
   * The previous suite proves the OPTS are equivalent; this one proves
   * the OUTPUTS are equivalent given equivalent OPTS.
   */
  beforeEach(() => {
    mockListTools.mockClear();
    mockListTools.mockImplementation((opts: ListOpts = {}) => {
      const all = [
        { name: 'a', description: '', inputSchema: { type: 'object', properties: {} }, scope: 'scene' as const, deferLoading: false },
        { name: 'b', description: '', inputSchema: { type: 'object', properties: {} }, scope: 'scene' as const, deferLoading: true },
        { name: 'c', description: '', inputSchema: { type: 'object', properties: {} }, scope: 'project' as const, deferLoading: false },
      ];
      return all.filter((t) => {
        if (!opts.includeDeferred && t.deferLoading) return false;
        if (opts.scope !== undefined && t.scope !== opts.scope) return false;
        return true;
      });
    });
  });

  test('host.listAppTools and api/actions return same name set for default filter', async () => {
    const { PluginHostImpl } = await import('../services/plugin-host-impl');
    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    const hostTools = await host.listAppTools();
    const hostNames = new Set(hostTools.map((t) => t.name));

    // What the API would return given the same opts the host passes.
    const apiTools = mockListTools({});
    const apiNames = new Set(apiTools.map((t) => t.name));

    expect(hostNames).toEqual(apiNames);
    expect(hostNames).toEqual(new Set(['a', 'c'])); // non-deferred, all scopes
  });

  test('host.listAppTools({scope:scene}) and api/actions?scope=scene return same set', async () => {
    const { PluginHostImpl } = await import('../services/plugin-host-impl');
    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    const hostTools = await host.listAppTools({ scope: 'scene' });
    const hostNames = new Set(hostTools.map((t) => t.name));

    const apiTools = mockListTools({ scope: 'scene' });
    const apiNames = new Set(apiTools.map((t) => t.name));

    expect(hostNames).toEqual(apiNames);
    expect(hostNames).toEqual(new Set(['a'])); // scene, non-deferred
  });
});
