import { smokeRequested } from './packaged-smoke-guard';
/**
 * Native MCP server for Signals & Sorcery — Phase 5B.
 *
 * Replaces DeclarAgent's role as the MCP transport for non-shell-capable
 * agents (Cursor, Claude Desktop, custom MCP clients). Implementation
 * detail per `docs-ai-planning/ai-orchestration-design.md` §23.12 v2:
 * a thin protocol adapter over `ToolRegistry` — every MCP tool dispatches
 * straight to the same chokepoint that the HTTP API and CLI both use.
 *
 * Surface:
 *   - 6 primitives (Anthropic ceiling for default discovery):
 *       sas_inspect           — routes to sas_inspect_{project,scene,track,history}
 *       sas_create_plan       — calls sas_create_plan
 *       sas_validate_plan     — calls sas_validate_plan
 *       sas_apply_plan        — calls sas_apply_plan
 *       sas_render_preview    — calls sas_render_preview
 *       sas_undo              — calls user_undo
 *   - 2 meta-tools (progressive disclosure for the granular surface):
 *       tool_search           — finds Phase 3+4 actions by keyword
 *       sas_run               — invokes any registered ToolRegistry action by name
 *
 * Transports:
 *   - SSE on a separate Express server (default port 19100 — the same
 *     port DeclarAgent used, so existing client configs keep working
 *     after the Commit D retirement). URL shape is /sse + /message.
 *   - stdio for clients that spawn a subprocess.
 *
 * Discovery:
 *   - Writes mcp.json in the runtime folder (shared/paths getRuntimeDir) on start, removes on stop.
 *     Promoted to canonical owner of that file in Commit D — DeclarAgent
 *     was retired and the native server became the sole MCP transport.
 *
 * No new business logic lives here; all mutation paths go through
 * `ToolRegistry.execute()` which is the single chokepoint shared with
 * HTTP + CLI.
 */

import express, { type Request, type Response } from 'express';
import type { Server as HttpServer } from 'http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
// The SDK's `zod-compat` types reference `zod/v3`. zod 3.25+ ships both v3
// and v4 namespaces, with the top-level `'zod'` import resolving to v4 —
// importing from `'zod/v3'` keeps Zod schema types compatible with
// `McpServer.registerTool` without bumping the project off v3.
import { z } from 'zod/v3';
import crypto from 'crypto';
import { isLoopbackHost } from './services/api-door';
import { onlyFromHere } from './local-hosts';
import { getRuntimeDir } from '../shared/paths';
import path from 'path';
import fs from 'fs';
import { ToolRegistry } from './services/tool-registry';
import { guardToolExecutionResult, type ToolExecutionPolicy } from './services/tool-execution-policy';
import type { OperationResult } from '../shared/types/tool-registry.types';
import { DEFAULT_TOOL_PORT } from '../shared/types/tool-port';

// Port 19100 is the long-standing MCP endpoint that Cursor / Claude
// Desktop / custom MCP clients have been configured against (originally
// served by DeclarAgent). Commit D retires DeclarAgent and the native
// server takes over the same port so existing client configs keep
// working without reconfiguration.
const DEFAULT_PORT = DEFAULT_TOOL_PORT;

interface DiscoveryFile {
  mcpEndpoint: string;
  messageEndpoint: string;
  transport: 'sse';
  port: number;
  pid: number;
  server: 'native-mcp';
  serverVersion: string;
  token: string;
}

/**
 * Maps the four resource flavors of `sas_inspect` onto their underlying
 * ToolRegistry actions. The MCP surface keeps this as one umbrella tool
 * (so `tools/list` stays at 6 primitives) while the CLI splits it into
 * four ergonomic subcommands (`sas inspect project|scene|track|history`).
 */
const INSPECT_RESOURCE_MAP: Record<string, string> = {
  project: 'sas_inspect_project',
  scene: 'sas_inspect_scene',
  track: 'sas_inspect_track',
  history: 'sas_inspect_history',
};

/** Localhost only by default: tools run here without a sign-in. SAS_MCP_BIND_HOST opens the port wider on purpose. */
const bindHost = (): string => process.env.SAS_MCP_BIND_HOST || '127.0.0.1';

export class SasMcpServer {
  private mcp: McpServer;
  private app: express.Express;
  private httpServer: HttpServer | null = null;
  private port: number;
  /** Whether the discovery file was written by this server (another copy's is left alone). */
  private published = false;
  /** Active SSE sessions, keyed by session id. */
  private transports: Map<string, SSEServerTransport> = new Map();
  private readonly serverVersion: string;
  private readonly authToken: string;

  private readonly smokeFatal?: (error: unknown) => void;
  constructor(options: { port?: number; serverVersion?: string; smokeFatal?: (error: unknown) => void } = {}) {
    if (smokeRequested(process.env) !== Boolean(options.smokeFatal)) throw new Error('Smoke MCP requires validated bootstrap ownership');
    this.smokeFatal = options.smokeFatal;
    if (this.smokeFatal && (options.port !== 21870 || process.env.SAS_MCP_BIND_HOST !== undefined)) throw new Error('Smoke MCP requires exact loopback port');
    this.port = options.port ?? DEFAULT_PORT;
    this.serverVersion = options.serverVersion ?? '1.0.0';
    this.authToken = crypto.randomBytes(32).toString('hex');
    this.mcp = new McpServer({
      name: 'signals-and-sorcery',
      version: this.serverVersion,
    });
    this.registerTools();
    this.app = this.buildExpressApp();
  }

  // -------------------------------------------------------------------------
  // Tool registration — six primitives + two meta-tools.
  // -------------------------------------------------------------------------

  private registerTools(): void {
    this.mcp.registerTool(
      'sas_inspect',
      {
        description:
          'Read-only inspection of project / scene / track / history state. ' +
          'Routes to the matching sas_inspect_* ToolRegistry action.',
        inputSchema: {
          resource: z
            .enum(['project', 'scene', 'track', 'history'])
            .describe('Which resource to inspect.'),
          id: z
            .string()
            .optional()
            .describe('Resource id (sceneId / trackId). Omit to use the active resource.'),
          include: z
            .array(z.string())
            .optional()
            .describe('Subsections to include (project only): scenes,tracks,musical_context,renders,history.'),
          limit: z
            .number()
            .int()
            .optional()
            .describe('Max entries (history only).'),
        },
      },
      async (args) => this.handleInspect(args),
    );

    this.mcp.registerTool(
      'sas_create_plan',
      {
        description:
          'Build a typed JSON Plan from a free-text intent. Does NOT mutate; ' +
          'the returned plan is the contract handed to sas_validate_plan + sas_apply_plan.',
        inputSchema: {
          intent: z
            .string()
            .describe('Free-text user-facing goal, e.g. "make a chill lo-fi beat".'),
          type: z
            .string()
            .optional()
            .describe('Force a specific PlanType (scene_create, track_revise, ...).'),
        },
      },
      async (args) => this.dispatch('sas_create_plan', args),
    );

    this.mcp.registerTool(
      'sas_validate_plan',
      {
        description:
          'Validate a Plan against current project state. Returns PlanValidationResult ' +
          'with errors[].suggestedFix so the agent can self-correct before applying.',
        inputSchema: {
          plan: z
            .record(z.string(), z.unknown())
            .describe('The Plan object produced by sas_create_plan.'),
        },
      },
      async (args) => this.dispatch('sas_validate_plan', args),
    );

    this.mcp.registerTool(
      'sas_apply_plan',
      {
        description:
          'Execute a Plan as one undo step. If a step fails, the steps before it are taken back. ' +
          'sas_undo takes back the whole applied plan.',
        inputSchema: {
          plan: z
            .record(z.string(), z.unknown())
            .describe('The Plan object to execute.'),
          checkpointName: z
            .string()
            .optional()
            .describe('Override the auto-generated checkpoint name.'),
          skipCheckpoint: z
            .boolean()
            .optional()
            .describe('Skip auto-checkpoint when the caller is itself a reversible flow.'),
          dryRun: z
            .boolean()
            .optional()
            .describe('Validate only; report what would change without mutating.'),
        },
      },
      async (args) => this.dispatch('sas_apply_plan', args),
    );

    this.mcp.registerTool(
      'sas_render_preview',
      {
        description:
          'Render a content-addressed audio preview of a scene or single track. ' +
          'Cache-friendly: returns a file:// URL plus cacheHit + staleness fields.',
        inputSchema: {
          sceneId: z.string().optional().describe('Scene to render. Defaults to active scene.'),
          trackId: z.string().optional().describe('Bounce just this track in isolation.'),
          refresh: z.boolean().optional().describe('Force a re-render even on cache hit.'),
          bpm: z.number().optional().describe('Override scene BPM at render time.'),
          bars: z.number().int().optional().describe('Override scene bar length at render time.'),
        },
      },
      async (args) => this.dispatch('sas_render_preview', args),
    );

    this.mcp.registerTool(
      'sas_undo',
      {
        description:
          "Undo the newest step of the project's one undo history, whoever made it. An applied plan is one step. " +
          'sas_inspect shows the history; user_redo (through sas_run) puts the step back.',
        inputSchema: {},
      },
      async () => this.dispatch('user_undo', {}),
    );

    // --- Async-job blocking primitive --------------------------------------
    //
    // Surfaces parity with CLI + HTTP — async tools (compose_scene,
    // make_beat, create_transition, …) return a `jobId` immediately; the
    // agent calls this to block until the job terminates and then reads
    // the final OperationResult. Resolves C-2 from
    // docs/chat-cli-architecture.md.
    this.mcp.registerTool(
      'sas_wait_for_job',
      {
        description:
          'Block until an in-flight async job terminates and return its terminal envelope ' +
          '(including remediation on failure, terminalNextSteps on success). Use after any tool ' +
          'that returned a jobId; without this, MCP agents have no way to know when an async ' +
          'operation has actually finished.',
        inputSchema: {
          jobId: z.string().describe('Job ID returned by an async tool.'),
          timeoutMs: z
            .number()
            .int()
            .optional()
            .describe('Optional max wait (ms). Default 5 minutes; returns the job snapshot unchanged if not yet terminal.'),
        },
      },
      async (args) =>
        this.dispatch('wait_for_job', {
          jobId: args.jobId,
          ...(typeof args.timeoutMs === 'number' && { timeoutMs: args.timeoutMs }),
        }),
    );

    // --- Progressive-disclosure meta-tools ---------------------------------

    this.mcp.registerTool(
      'tool_search',
      {
        description:
          'Search the full ToolRegistry for capabilities not in the default 6-primitive ' +
          'surface (sample import, audio export, transition, project CRUD, …). Returns ' +
          'name + description + inputSchema for invocation via sas_run.',
        inputSchema: {
          query: z.string().describe('Keywords describing the capability you need.'),
          limit: z.number().int().optional().describe('Max matches (default 8, max 25).'),
        },
      },
      async (args) => this.dispatch('tool_search', args),
    );

    this.mcp.registerTool(
      'sas_run',
      {
        description:
          'Invoke any registered ToolRegistry action by name. Use after tool_search ' +
          'to call a capability not in the default surface. Equivalent to ' +
          'POST /api/v1/execute on the local HTTP API.',
        inputSchema: {
          action: z.string().describe('Tool name from tool_search or the actions catalog.'),
          params: z
            .record(z.string(), z.unknown())
            .optional()
            .describe('Tool inputs as a JSON object.'),
        },
      },
      async (args) => {
        const action = String(args.action);
        const params =
          args.params && typeof args.params === 'object'
            ? (args.params as Record<string, unknown>)
            : {};
        return this.dispatch(action, params);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Handler shims — every primitive funnels through `dispatch()`, which is
  // the only place the registry is touched. Keeps protocol-vs-business
  // separation crisp.
  // -------------------------------------------------------------------------

  private async handleInspect(args: Record<string, unknown>): Promise<CallToolResult> {
    const resource = String(args.resource ?? '');
    const action = INSPECT_RESOURCE_MAP[resource];
    if (!action) {
      return this.errorResult(
        `Unknown inspect resource '${resource}'. Expected one of: ${Object.keys(INSPECT_RESOURCE_MAP).join(', ')}.`,
      );
    }
    const params: Record<string, unknown> = {};
    if (resource === 'scene' && args.id !== undefined) params.sceneId = args.id;
    if (resource === 'track' && args.id !== undefined) params.trackId = args.id;
    if (resource === 'project' && Array.isArray(args.include)) params.include = args.include;
    if (resource === 'history' && typeof args.limit === 'number') params.limit = args.limit;
    return this.dispatch(action, params);
  }

  private async dispatch(
    action: string,
    params: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const registry = ToolRegistry.getInstance();
    if (!registry.has(action)) {
      return this.errorResult(`Unknown action: ${action}`);
    }
    let result: OperationResult;
    let executionPolicy: ToolExecutionPolicy | undefined;
    try {
      // S-387: an unverified MCP agent (the MCP door has no token); legacy provenance stays 'agent'.
      result = await registry.execute(action, params, {
        onPolicy: policy => { executionPolicy = policy; },
        provenance: 'agent',
        actor: { participantId: 'anonymous:mcp', kind: 'agent', surface: 'mcp', verified: false },
      });
    } catch (err) {
      return this.errorResult(err instanceof Error ? err.message : String(err));
    }
    return this.toCallToolResult(guardToolExecutionResult(result, executionPolicy));
  }

  /**
   * Convert an OperationResult to MCP's CallToolResult. We serialize the
   * full envelope as text content so agents see the rich nextSteps /
   * remediation blocks. `isError` mirrors `success === false` so MCP
   * clients can branch on it.
   */
  private toCallToolResult(op: OperationResult): CallToolResult {
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(op, null, 2),
        },
      ],
      isError: op.success === false,
    };
  }

  private errorResult(message: string): CallToolResult {
    return {
      content: [{ type: 'text' as const, text: message }],
      isError: true,
    };
  }

  // -------------------------------------------------------------------------
  // Express HTTP plumbing — SSE handshake at GET /sse, message POST at
  // /message?sessionId=…. Mirrors DeclarAgent's URL shape so clients only
  // need to swap port to migrate.
  // -------------------------------------------------------------------------

  private buildExpressApp(): express.Express {
    const app = express();
    if (this.smokeFatal) {
      app.use((_req: Request, res: Response) => {
        try { res.status(403).json({ error: 'Smoke uses the authenticated API only' }); }
        finally { this.smokeFatal?.(new Error('Unauthenticated smoke MCP request')); }
      });
    }
    // Tools run here without a sign-in, so a web page must not reach them under a name of its own. The names are read
    // anew for each request: a computer changes its network while the app runs.
    app.use(onlyFromHere(bindHost));
    app.use(express.json({ limit: '5mb' }));

    app.get('/health', (_req: Request, res: Response) => {
      res.json({ status: 'ok', sessions: this.transports.size, server: 'native-mcp' });
    });

    app.use((req: Request, res: Response, next) => {
      const host = bindHost();
      const compatAllowed = isLoopbackHost(host) && String(process.env.SAS_MCP_AUTH ?? '').toLowerCase() === 'compat';
      if (compatAllowed) {
        next();
        return;
      }
      const header = req.header('Authorization') ?? '';
      const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(header);
      const presented = match?.[1] ?? '';
      const expectedBuf = Buffer.from(this.authToken, 'utf8');
      const presentedBuf = Buffer.from(presented, 'utf8');
      const ok = presentedBuf.length === expectedBuf.length && crypto.timingSafeEqual(presentedBuf, expectedBuf);
      if (!ok) {
        res.status(401).json({ error: `unauthorized: bearer token required (see ${SasMcpServer.getDiscoveryFilePath()})` });
        return;
      }
      next();
    });

    app.get('/sse', async (_req: Request, res: Response) => {
      const transport = new SSEServerTransport('/message', res);
      this.transports.set(transport.sessionId, transport);
      transport.onclose = () => {
        this.transports.delete(transport.sessionId);
      };
      try {
        await this.mcp.connect(transport);
      } catch (err) {
        this.transports.delete(transport.sessionId);
        if (!res.headersSent) {
          res.status(500).end(err instanceof Error ? err.message : String(err));
        }
      }
    });

    app.post('/message', async (req: Request, res: Response) => {
      const sessionId = (req.query.sessionId as string) ?? '';
      const transport = this.transports.get(sessionId);
      if (!transport) {
        res.status(400).json({ error: `Unknown sessionId: ${sessionId}` });
        return;
      }
      try {
        await transport.handlePostMessage(req, res, req.body);
      } catch (err) {
        if (!res.headersSent) {
          res.status(500).json({
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    });

    return app;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Start the SSE Express server. Resolves once listening; rejects on
   * EADDRINUSE without retry — caller decides whether to retry on a
   * different port. (Default 19100 — the historical MCP port previously
   * owned by DeclarAgent.)
   */
  async start(): Promise<void> {
    if (this.httpServer) return;
    return new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        this.httpServer = null;
        reject(err);
      };
      // Express calls this back for a failed listen too, with the error (`onError` then rejects).
      this.httpServer = this.app.listen(this.port, bindHost(), (failed?: Error) => {
        if (failed) return;
        this.httpServer?.removeListener('error', onError);
        if (!this.smokeFatal) this.writeDiscoveryFile();
        console.log(`[SasMcpServer] Native MCP listening on ${bindHost()}:${this.port}`);
        resolve();
      });
      this.httpServer.once('error', onError);
    });
  }

  async stop(): Promise<void> {
    if (!this.smokeFatal && this.published) this.removeDiscoveryFile();
    this.published = false;
    for (const transport of this.transports.values()) {
      try {
        await transport.close();
      } catch {
        /* best effort */
      }
    }
    this.transports.clear();
    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer?.close(() => resolve()));
      this.httpServer = null;
    }
    try {
      await this.mcp.close();
    } catch {
      /* best effort */
    }
  }

  /**
   * Connect a Transport directly — used for stdio mode and for in-process
   * tests with InMemoryTransport.
   */
  async connectTransport(transport: Transport): Promise<void> {
    if (this.smokeFatal) throw new Error('Smoke MCP transport refused');
    await this.mcp.connect(transport);
  }

  /**
   * Convenience: start the stdio transport so this process becomes an
   * MCP server over stdin/stdout. Used by `sas mcp serve` style entry
   * points and by Claude Desktop's `command + args` config.
   */
  async startStdio(): Promise<void> {
    if (this.smokeFatal) throw new Error('Smoke MCP stdio refused');
    const transport = new StdioServerTransport();
    await this.mcp.connect(transport);
  }

  getPort(): number {
    return this.port;
  }

  /**
   * The set of MCP tool names this server exposes. Test-visible so the
   * "≤6 primitives + 2 meta" contract can be asserted as a regression
   * dam.
   */
  static readonly DEFAULT_TOOL_NAMES: readonly string[] = [
    'sas_inspect',
    'sas_create_plan',
    'sas_validate_plan',
    'sas_apply_plan',
    'sas_render_preview',
    'sas_undo',
    'sas_wait_for_job',
    'tool_search',
    'sas_run',
  ];

  static readonly PRIMITIVE_TOOL_NAMES: readonly string[] = [
    'sas_inspect',
    'sas_create_plan',
    'sas_validate_plan',
    'sas_apply_plan',
    'sas_render_preview',
    'sas_undo',
  ];

  // -------------------------------------------------------------------------
  // Discovery file
  // -------------------------------------------------------------------------

  /**
   * Path to the canonical MCP discovery file. Cursor / Claude Desktop /
   * any MCP client looks here for the SSE endpoint. The native server
   * owns this exclusively as of Commit D — previously shared with
   * DeclarAgent during the parallel-deployment window.
   */
  static getDiscoveryFilePath(): string {
    return path.join(getRuntimeDir(), 'mcp.json');
  }

  private writeDiscoveryFile(): void {
    this.published = true;
    const dir = path.dirname(SasMcpServer.getDiscoveryFilePath());
    // Restrict discovery dir/file permissions on all POSIX platforms (macOS + Linux).
    const posix = process.platform !== 'win32';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, ...(posix ? { mode: 0o700 } : {}) });
    if (posix) fs.chmodSync(dir, 0o700);
    const data: DiscoveryFile = {
      mcpEndpoint: `http://localhost:${this.port}/sse`,
      messageEndpoint: `http://localhost:${this.port}/message`,
      transport: 'sse',
      port: this.port,
      pid: process.pid,
      server: 'native-mcp',
      serverVersion: this.serverVersion,
      token: this.authToken,
    };
    fs.writeFileSync(SasMcpServer.getDiscoveryFilePath(), JSON.stringify(data, null, 2), posix ? { mode: 0o600 } : undefined);
    if (posix) fs.chmodSync(SasMcpServer.getDiscoveryFilePath(), 0o600);
  }

  private removeDiscoveryFile(): void {
    try {
      const p = SasMcpServer.getDiscoveryFilePath();
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      /* best effort */
    }
  }
}
