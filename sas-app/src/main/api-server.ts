import { smokeRequested } from './packaged-smoke-guard';
import { isLocalOrigin, onlyFromHere } from './local-hosts';
import { smokeApiBoundary, type SmokeApiIntegration } from './packaged-smoke-api';
import { guardToolExecutionResult, type ToolExecutionPolicy } from './services/tool-execution-policy';
/**
 * SAS API Server - Simplified REST API for AI agents (CLI, MCP, HTTP-direct)
 *
 * Runs inside the Electron main process, sharing all services (engine, DB, etc.)
 * with the existing IPC handlers. Port 7655 by default (SAS_API_PORT env var).
 *
 * Endpoints:
 *   GET  /api/v1/health           - Is the app running?
 *   GET  /api/v1/actions          - List all actions + input schemas (from ToolRegistry)
 *   POST /api/v1/execute          - {action, params} → ToolRegistry.execute() → result
 *   POST /api/v1/plan-for-goal    - {goal} → prereq chain preview (side-effect-free)
 *   GET  /api/v1/events/stream    - SSE for real-time engine events
 *   GET  /api/v1/jobs             - List jobs (optional ?status= filter)
 *   GET  /api/v1/jobs/:id         - Job status
 *   GET  /api/v1/jobs/:id/wait    - Long-poll job completion
 *   POST /api/v1/jobs/:id/cancel  - Cancel a job
 *   GET  /api/v1/whoami           - S-387: the Actor this request resolves to + the auth mode
 *   GET  /api/v1/intents          - S-387: the intent log (?since=<seq>&project=current|all|<id>&limit=)
 *   POST /api/v1/runs             - S-392: open a run ({goalId?, label?}) — the run_start tool
 *   GET  /api/v1/runs             - S-392: list runs (?limit=)
 *   GET  /api/v1/runs/:id         - S-392: one run's metadata
 *   GET  /api/v1/runs/:id/events  - S-392: a page of the run's timeline (?since=<line>&limit=)
 *   POST /api/v1/runs/:id/end     - S-392: close a run ({status?, note?})
 *   GET  /api/v1/consent          - S-392: consent classes, the SAS_HEADLESS_CONSENT policy, grants (read-only)
 *
 * S-387 (chat-to-DAW M0, Surface v1): a bearer token from `~/.signals-and-sorcery/api.json` verifies the caller
 * (see services/api-door.ts); every `/execute` runs as a structured Actor whose legacy provenance is exactly the
 * pre-S-387 header mapping; SSE frames carry ids (`<streamId>:<seq>`) and replay on `Last-Event-ID` / `?since=`.
 */

import express, { type Request, type Response, type NextFunction } from 'express';
import type { Server } from 'http';
import * as crypto from 'crypto';
import { ToolRegistry } from './services/tool-registry';
import { JobManager, type JobState, type JobStatus } from './services/job-manager';
import { DomainEventBus } from './services/domain-event-bus';
import type { DomainEvent } from '../shared/types/domain-events';
import { type Actor, actorForHttpRequest, legacyProvenance } from '../shared/types/actor';
import { ApiDoor, apiAuthMode, defaultDiscoveryFilePath, isLoopbackHost, type BearerResolution } from './services/api-door';
import { EventStream } from './services/event-stream';
import { UiEventBus, type UiEvent } from './services/ui-event-bus';
import { IntentLog } from './services/intent-log';
// S-731: a leaf module (no imports of its own), for the open core song's ref.
import { getCurrentCoreProject as getCurrentCoreProjectState } from './services/core-project-state';
import { RunRecorder } from './services/run-recorder';
import { ConsentLedger } from './services/consent-ledger';
import { CONSENT_CLASSES } from '../shared/types/tool-registry.types';
import type { EngineEvent } from '../audio-engine/engine-client';
import {
  gatherCurrentState,
  getPrerequisiteChain,
} from './services/prerequisite-graph';
import { resolveGoalToTool } from './services/goal-router';
import { APP_DISPLAY_NAME } from '../shared/constants/app-display-name';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ApiEnvelope<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  requestId?: string;
  /** S-387: the intent an `/execute` opened (absent for read-only tools). Mirrors `X-SAS-Intent-Id`. */
  intentId?: string;
  /**
   * Stamp of the registered tool surface at the time of the response.
   * Set on `/api/v1/actions` responses; mirrors the `X-Tool-Manifest-Hash`
   * response header. The `sas` CLI uses this to detect drift against its
   * offline manifest cache and prompt the user to refresh.
   */
  manifestHash?: string;
}

/**
 * Stable hash of the registered tool surface. Sorted `name:description`
 * pairs, sha256, first 12 hex chars. Computed lazily; cheap enough to call
 * per request given typical tool counts (~180).
 *
 * The CLI compares this against its cached value and warns once per
 * process when they diverge. Used by the response middleware AND the
 * `/actions` envelope so direct HTTP consumers see it without parsing
 * headers.
 */
function getManifestHash(): string {
  const tools = ToolRegistry.getInstance().listTools({ includeDeferred: true });
  const sorted = tools
    .map((t) => `${t.name}:${t.description ?? ''}`)
    .sort();
  return crypto
    .createHash('sha256')
    .update(sorted.join('\n'))
    .digest('hex')
    .slice(0, 12);
}

interface SSEClient {
  id: string;
  res: Response;
}

/** S-387: what the auth middleware learned about the request, on `res.locals.door`. */
interface DoorLocals {
  bearer: BearerResolution;
}

interface ExecuteRequest {
  action: string;
  params?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const DEFAULT_PORT = 7655;
const MAX_PORT_RETRIES = 5;
/** This computer only, unless opened to the network on purpose. */
const bindHost = (): string => process.env.SAS_API_BIND_HOST || '127.0.0.1';

export class SASApiServer {
  private app = express();
  private server: Server | null = null;
  private jobCleanup: NodeJS.Timeout | undefined;
  private port: number;
  private sseClients: SSEClient[] = [];
  private engineUnsubscribe: (() => void) | null = null;
  private domainEventUnsubscribe: (() => void) | null = null;
  /** S-390: the visible command layer's uiEvents (presence) on the SSE channel `uiEvent`. */
  private uiEventUnsubscribe: (() => void) | null = null;
  private quit: ((discardUnsaved: boolean) => void) | null = null;
  private mutationBroadcaster: ((event: string, data: unknown) => void) | null = null;
  private domainEventBroadcaster: ((event: DomainEvent) => void) | null = null;
  /** S-387: write the door's `api.json` (shared/paths `getRuntimeDir`) once listening (the app enables it; tests never do). */
  private discoveryFileEnabled = false;
  private jobListener: ((job: JobState) => void) | null = null;

  constructor(private readonly smoke?: SmokeApiIntegration) {
    if (smokeRequested(process.env) !== Boolean(smoke)) {
      throw new Error('Smoke API requires validated bootstrap integration; ordinary mode accepts none');
    }
    if (smoke && (process.env.SAS_API_PORT !== '21843' || process.env.SAS_API_BIND_HOST !== undefined)) {
      throw new Error('Smoke API requires the exact loopback port');
    }
    this.port = parseInt(process.env.SAS_API_PORT || '', 10) || DEFAULT_PORT;
    this.setupMiddleware();
    this.setupRoutes();
    this.subscribeToDomainEvents();
    this.uiEventUnsubscribe = UiEventBus.getInstance().subscribe((event: UiEvent) => this.broadcastSSE('uiEvent', event));
  }

  /**
   * Subscribe once to the DomainEventBus. Every event fan-outs to:
   *   - SSE clients (external agents) via `domainEvent` channel
   *   - main-process IPC bridge (if wired via setDomainEventBroadcaster)
   *
   * Events originate from ToolRegistry.execute() — which emits whatever a
   * tool handler returned in OperationResult.events.
   */
  private subscribeToDomainEvents(): void {
    if (this.domainEventUnsubscribe) this.domainEventUnsubscribe();
    this.domainEventUnsubscribe = DomainEventBus.getInstance().subscribeAll(
      (event: DomainEvent) => {
        this.broadcastSSE('domainEvent', event);
        if (this.domainEventBroadcaster) {
          this.domainEventBroadcaster(event);
        }
      }
    );
  }

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------

  /**
   * Subscribe to engine events for SSE broadcast.
   * Call this after the EngineClient is initialized.
   */
  subscribeToEngineEvents(engine: { onEvent: (cb: (event: EngineEvent) => void) => () => void }): void {
    if (this.engineUnsubscribe) this.engineUnsubscribe();
    this.engineUnsubscribe = engine.onEvent((event: EngineEvent) => {
      this.broadcastSSE(event.eventName, event.params);
    });
  }

  /** What `POST /quit` does: the same quit as the menu's. `discardUnsaved`: go although the last changes could not be saved. */
  setQuit(quit: (discardUnsaved: boolean) => void): void {
    this.quit = quit;
  }

  /**
   * Set a callback to broadcast state mutations to the renderer (via IPC).
   * Called from index.ts after mainWindow is available.
   */
  setMutationBroadcaster(broadcaster: (event: string, data: unknown) => void): void {
    this.mutationBroadcaster = broadcaster;
  }

  /**
   * Set a callback to broadcast typed domain events to the renderer (via IPC).
   * Called from index.ts after mainWindow is available. Coexists with the
   * legacy `mutationBroadcaster` during the Phase 1a rollout — the UI can
   * patch from granular domain events where it has a handler, and fall back
   * to the debounced full-reload triggered by `mutations:tool-executed`
   * everywhere else.
   */
  setDomainEventBroadcaster(broadcaster: (event: DomainEvent) => void): void {
    this.domainEventBroadcaster = broadcaster;
  }

  /**
   * S-387: publish the door (port + a fresh CLI token) in the discovery file when the server is listening, and
   * remove it on stop. Called by the app at boot only, so tests never touch the real file.
   */
  enableDiscoveryFile(): void {
    if (this.smoke) return;
    this.discoveryFileEnabled = true;
  }

  start(retryCount: number = 0): void {
    if (this.server) return;

    // Localhost-only by default: this API executes tools with no auth layer,
    // so it must not be reachable from the LAN. Same-machine
    // clients (CLI, push-bridge, curl) use localhost and are unaffected.
    // Set SAS_API_BIND_HOST to expose deliberately (e.g. a hardware bridge on
    // another device).
    // Express calls this back for a failed listen too, with the error (the 'error' handler below tries the next port).
    this.server = this.app.listen(this.port, bindHost(), (failed?: Error) => {
      if (failed) return;
      console.log(`[SASApiServer] Listening on ${bindHost()}:${this.port} (auth ${apiAuthMode(process.env, bindHost())})`);
      if (this.discoveryFileEnabled) {
        try {
          const written = ApiDoor.getInstance().writeDiscoveryFile({ host: bindHost(), port: this.port });
          console.log(`[SASApiServer] Door published at ${written}`);
        } catch (err: unknown) {
          console.error('[SASApiServer] Could not write the discovery file:', this.errMsg(err));
        }
      }
    });

    this.server.on('error', (err: NodeJS.ErrnoException) => {
      if (this.smoke) {
        this.smoke.proof.revoke();
        this.stop();
        this.smoke.fatal(err);
        return;
      }
      if (err.code === 'EADDRINUSE' && retryCount < MAX_PORT_RETRIES) {
        console.warn(`[SASApiServer] Port ${this.port} in use, trying ${this.port + 1}`);
        this.server = null;
        this.port++;
        this.start(retryCount + 1);
      } else {
        console.error(`[SASApiServer] Failed to start:`, err);
      }
    });

    // Periodic job cleanup (every 30 min): one timer, also when the first ports were taken.
    clearInterval(this.jobCleanup);
    this.jobCleanup = setInterval(() => JobManager.getInstance().cleanup(), 1800000);
  }

  stop(): void {
    clearInterval(this.jobCleanup);
    this.smoke?.proof.revoke();
    if (this.engineUnsubscribe) {
      this.engineUnsubscribe();
      this.engineUnsubscribe = null;
    }
    if (this.domainEventUnsubscribe) {
      this.domainEventUnsubscribe();
      this.domainEventUnsubscribe = null;
    }
    this.uiEventUnsubscribe?.();
    this.uiEventUnsubscribe = null;
    if (this.server) {
      this.server.close();
      this.server = null;
    }
    this.dropJobRelay();
    if (this.discoveryFileEnabled) ApiDoor.getInstance().removeDiscoveryFile();
  }

  getPort(): number {
    return this.port;
  }

  // -----------------------------------------------------------------------
  // Middleware
  // -----------------------------------------------------------------------

  private setupMiddleware(): void {
    this.app.use(onlyFromHere(bindHost));
    if (this.smoke) {
      const boundary = smokeApiBoundary(this.smoke);
      this.app.use(express.json({ limit: '1mb', verify: boundary.verify }));
      this.app.use(boundary.parseError);
      this.app.use(boundary.handle);
    } else {
      this.app.use(express.json());
    }

    // CORS — this API executes tools, so arbitrary web origins must never get
    // cross-origin access (a wildcard `*` allowed drive-by POSTs
    // from any webpage). Non-browser clients (CLI, push-bridge, curl) send no
    // Origin header and don't need CORS; only explicit localhost origins (the
    // dev renderer, local web tooling) are echoed back.
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      const origin = req.headers.origin;
      if (origin && isLocalOrigin(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Last-Event-ID');
      res.setHeader('Access-Control-Expose-Headers', 'X-Tool-Manifest-Hash, X-SAS-Intent-Id, X-SAS-Auth-Warning, X-SAS-Run-Warning');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
      next();
    });

    // Tool-manifest hash header. The `sas` CLI's offline manifest cache
    // (`~/.sas/actions-manifest.json`) can drift after tools land or
    // descriptions change. We stamp every /api/v1/* response so the CLI
    // can detect staleness on its next HTTP call and prompt for refresh.
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api/v1')) {
        try {
          res.setHeader('X-Tool-Manifest-Hash', getManifestHash());
        } catch {
          // Hash failure must never break a request.
        }
      }
      next();
    });

    // S-387 door auth. compat (default): a known bearer verifies the caller; none / unknown are served unverified
    // (unknown → a warning header). strict: everything but /health needs a known bearer. SSE may pass the token as
    // `?access_token=` because EventSource cannot set headers.
    this.app.use('/api/v1', (req: Request, res: Response, next: NextFunction) => {
      const queryToken = req.path === '/events/stream' && typeof req.query.access_token === 'string'
        ? `Bearer ${req.query.access_token}`
        : undefined;
      const bearer = ApiDoor.getInstance().resolveBearer(req.header('Authorization') ?? queryToken);
      const locals: DoorLocals = { bearer };
      res.locals.door = locals;
      if (bearer.status === 'unknown') res.setHeader('X-SAS-Auth-Warning', 'unknown-token');
      const effectiveAuth = apiAuthMode(process.env, bindHost());
      if (!isLoopbackHost(bindHost()) && bearer.status !== 'valid' && req.path !== '/health') {
        res.status(401).json(this.fail(`unauthorized: a bearer token is required on non-loopback binds (see ${defaultDiscoveryFilePath()})`));
        return;
      }
      if (effectiveAuth === 'strict' && bearer.status !== 'valid' && req.path !== '/health') {
        res.status(401).json(this.fail(bearer.status === 'none' ? `unauthorized: a bearer token is required (see ${defaultDiscoveryFilePath()})` : 'unauthorized: unknown token'));
        return;
      }
      next();
    });
  }

  // -----------------------------------------------------------------------
  // Routes
  // -----------------------------------------------------------------------

  private setupRoutes(): void {
    const v1 = express.Router();

    // Health
    v1.get('/health', (_req: Request, res: Response) => {
      res.json(this.ok({ status: 'ok', timestamp: new Date().toISOString() }));
    });

    // S-135: `sas status` — one line per service (api, engine, database, auth, project). Was a 404.
    v1.get('/status', async (_req: Request, res: Response) => {
      const { collectSystemStatus, systemStatusDeps } = await import('./services/system-status');
      res.json(this.ok(collectSystemStatus(systemStatusDeps())));
    });

    // Quit, as from the menu: the open song is kept. Answered before it begins, because the answer can't come after it.
    v1.post('/quit', async (req: Request, res: Response) => {
      const { quit } = this;
      if (!quit) { res.status(503).json(this.fail('This app can not be quit from here.')); return; }
      const discard = (req.body as { discardUnsaved?: unknown } | undefined)?.discardUnsaved === true;
      const { unsavedInMemory, leavingRefusal } = await import('./services/core-project-session');
      const left = await unsavedInMemory();
      if (left && !discard) {
        const { errorCode, error } = leavingRefusal(left);
        res.status(409).json({ ...this.fail(`${error} To quit without: sas quit --discard-unsaved ({"discardUnsaved": true}).`), errorCode });
        return;
      }
      res.on('finish', () => quit(left !== null));
      res.status(202).json(this.ok({ quitting: true, pid: process.pid, ...(left ? { dropped: left } : {}) }));
    });

    // Actions — list registered tools with schemas.
    //
    // Progressive disclosure: by default, excludes tools flagged with
    // `deferLoading: true` so the agent's default surface stays small.
    // Pass ?all=true (or ?include_deferred=true) to list every tool
    // (admin / debug visibility). Pass ?scope=scene|project to filter to
    // a single scope — same shape as host.listAppTools, so the chat-plugin
    // (which uses the host) and external CLI agents (which use this
    // endpoint) see identical sets when given identical filters.
    v1.get('/actions', (req: Request, res: Response) => {
      const registry = ToolRegistry.getInstance();
      const includeDeferred = req.query.all === 'true' || req.query.include_deferred === 'true';
      const scopeRaw = typeof req.query.scope === 'string' ? req.query.scope : undefined;
      const scope = scopeRaw === 'scene' || scopeRaw === 'project' ? scopeRaw : undefined;
      const tools = registry.listTools({ includeDeferred, scope });
      // `data` stays a flat array for backward compat (the older `sas refresh`
      // accepted both array and `{ actions }` shapes). The manifest hash
      // rides the response header `X-Tool-Manifest-Hash`; it's also exposed
      // in the envelope under `manifestHash` for direct HTTP consumers that
      // can't (or don't want to) read response headers.
      const envelope = this.ok(tools);
      try {
        envelope.manifestHash = getManifestHash();
      } catch {
        // never block a successful tool list on hash computation
      }
      res.json(envelope);
    });

    // Plan for goal — preview the prereq chain for a natural-language goal
    // without executing anything. Side-effect-free.
    //
    // Used by `sas plan <goal>` and the MCP `plan_for_goal` plan. Returns:
    //   { tool, goal, prerequisiteChain: PrerequisiteStep[], matched? }
    v1.post('/plan-for-goal', async (req: Request, res: Response) => {
      try {
        const goal = (req.body?.goal ?? '') as string;
        if (!goal || typeof goal !== 'string' || goal.trim().length === 0) {
          res.status(400).json(this.fail('goal is required (string)'));
          return;
        }
        const route = resolveGoalToTool(goal);
        const tool = route?.tool ?? 'dsl_generate_midi';
        const state = await gatherCurrentState({ requiredRole: route?.role });
        const chain = getPrerequisiteChain(tool, state, goal);
        res.json(
          this.ok({
            goal,
            tool,
            matched: route?.matched ?? null,
            role: route?.role ?? null,
            prerequisiteChain: chain ?? [],
          })
        );
      } catch (err) {
        res.status(500).json(this.fail(this.errMsg(err)));
      }
    });

    // Execute — run a tool by name
    v1.post('/execute', async (req: Request, res: Response) => {
      try {
        const body = req.body as ExecuteRequest;
        if (!body.action) {
          res.status(400).json(this.fail('action is required'));
          return;
        }

        const registry = ToolRegistry.getInstance();
        if (!registry.has(body.action)) {
          res.status(404).json(this.fail(`Unknown action: ${body.action}`));
          return;
        }

        const actor = this.resolveActor(req, res);
        const provenance = legacyProvenance(actor);
        let intentId: string | undefined;
        let executionPolicy: ToolExecutionPolicy | undefined;
        let result = await registry.execute(body.action, body.params || {}, {
          actor,
          provenance,
          onPolicy: policy => { executionPolicy = policy; },
          onIntent: (id: string) => {
            intentId = id;
          },
        });
        this.smoke?.observeToolResult(body.action, result);
        result = guardToolExecutionResult(result, executionPolicy);
        if (intentId) res.setHeader('X-SAS-Intent-Id', intentId);

        // Broadcast state mutation to renderer (IPC) and external listeners
        // (SSE). Read-only tools skip BOTH channels — 'mutation' means
        // "state changed"; a status/list/inspect execute changed nothing,
        // and broadcasting it forces a pointless full renderer reload
        // (see ToolDefinition.readOnly).
        if (!(executionPolicy?.readOnly ?? registry.isReadOnly(body.action))) {
          executionPolicy?.assertCurrent();
          const mutationEvent = { action: body.action, result, timestamp: Date.now() };
          this.broadcastSSE('mutation', mutationEvent);
          console.log(
            `[SASApiServer] /execute ${body.action} → broadcaster=${this.mutationBroadcaster ? 'wired' : 'NULL'}`
          );
          // S-389 follow-up: tools that record only derived data (`uiReload: false`) skip the renderer reload.
          if (this.mutationBroadcaster && (executionPolicy?.reloadsUi ?? registry.reloadsUi(body.action))) {
            this.mutationBroadcaster('tool-executed', mutationEvent);
          }
        }

        const envelope = this.ok(result);
        if (intentId) envelope.intentId = intentId;
        res.json(envelope);
      } catch (err) {
        res.status(500).json(this.fail(this.errMsg(err)));
      }
    });

    // S-387: who am I to this door — the Actor an /execute with these headers would run as.
    v1.get('/whoami', (req: Request, res: Response) => {
      const actor = this.resolveActor(req, res);
      res.json(
        this.ok({
          actor,
          legacyProvenance: legacyProvenance(actor),
          auth: apiAuthMode(process.env, bindHost()),
          intentLogDurable: this.intentLogDurableNow(),
          streamId: EventStream.getInstance().streamId,
          ...(actor.runId ? { run: { id: actor.runId, open: RunRecorder.getInstance().isOpen(actor.runId) } } : {}),
        })
      );
    });

    // S-392: runs — every route runs a run tool through the registry, as the caller's Actor (one path for all doors).
    v1.post('/runs', async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      await this.executeAs(req, res, 'run_start', { goalId: body.goalId, label: body.label });
    });
    v1.get('/runs', async (req: Request, res: Response) => {
      const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      await this.executeAs(req, res, 'run_list', limit !== undefined && Number.isFinite(limit) ? { limit } : {});
    });
    v1.get('/runs/:id', async (req: Request, res: Response) => {
      await this.executeAs(req, res, 'run_get', { runId: req.params.id }, { notFoundError: 'run_not_found' });
    });
    v1.get('/runs/:id/events', async (req: Request, res: Response) => {
      const since = Number(req.query.since ?? 0);
      const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      await this.executeAs(
        req,
        res,
        'run_get',
        {
          runId: req.params.id,
          timeline: true,
          since: Number.isFinite(since) && since > 0 ? since : 0,
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        },
        { notFoundError: 'run_not_found' }
      );
    });
    v1.post('/runs/:id/end', async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      await this.executeAs(req, res, 'run_end', { runId: req.params.id, status: body.status, note: body.note });
    });

    // S-392: the consent ledger, read-only (grants are made by the owner, never over this door in M0).
    v1.get('/consent', (_req: Request, res: Response) => {
      const ledger = ConsentLedger.getInstance();
      const policy = ledger.policy();
      res.json(
        this.ok({
          classes: [...CONSENT_CLASSES],
          policy: { allow: [...policy.allow], deny: [...policy.deny], ignored: policy.ignored },
          grants: ledger.listGrants(),
          autoConsent: process.env.ERRANTRY_AUTO_CONSENT === '1',
        })
      );
    });

    // S-387: the intent log. `project`: current (default; the bound project, or intents with none) | all | <id>.
    v1.get('/intents', async (req: Request, res: Response) => {
      const since = Number(req.query.since ?? 0);
      const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
      const projectRaw = typeof req.query.project === 'string' ? req.query.project : 'current';
      let projectId: string | null | undefined;
      let coreProjectRef: string | undefined;
      if (projectRaw === 'all') projectId = undefined;
      else if (projectRaw === 'current') {
        // S-487 (red team S9): a core project's intents are logged under its `core:<path>` id.
        const { getCurrentCoreProject } = await import('./services/core-project-state');
        const core = getCurrentCoreProject();
        if (core) coreProjectRef = core.id;
        else {
          const { projectBindingService } = await import('../music-engine/services/project-binding-service');
          projectId = projectBindingService.getCurrentProject()?.id ?? null;
        }
      } else projectId = projectRaw;
      // S-731: a core song's records come from its own log (pending ones with no seq yet, ruling 3).
      const page = await IntentLog.getInstance().readPage({
        since: Number.isFinite(since) && since > 0 ? since : 0,
        projectId,
        ...(coreProjectRef !== undefined ? { coreProjectRef } : {}),
        limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
      });
      const intents = page.rows;
      // #74 NIT 3: a song log that could not be read is not durable for this reply, and says why.
      const durable = page.failure ? false : coreProjectRef !== undefined ? IntentLog.getInstance().isDurable(coreProjectRef) : IntentLog.getInstance().isDurable();
      // S-731 (#74): `project=all` is the music DB's rows only; an open core song's log has its own seqs.
      let separateSeqSpace: { coreProjectRef: string; note: string } | undefined;
      if (projectRaw === 'all') {
        const { getCurrentCoreProject } = await import('./services/core-project-state');
        const core = getCurrentCoreProject();
        if (core) separateSeqSpace = { coreProjectRef: core.id, note: "the open core song's action log is in the song, with its own seqs: ask project=current" };
      }
      res.json(this.ok({ intents, durable, ...(page.failure ? { readFailure: page.failure } : {}), ...(separateSeqSpace ? { separateSeqSpace } : {}) }));
    });

    // SSE — live engine events
    v1.get('/events/stream', (req: Request, res: Response) => {
      this.handleSSE(req, res);
    });

    // Jobs
    this.setupJobRoutes(v1);

    this.app.use('/api/v1', v1);

    // Root
    this.app.get('/', (_req: Request, res: Response) => {
      res.json(this.ok({
        message: `${APP_DISPLAY_NAME} API`,
        version: 'v1',
        endpoints: ['/api/v1/health', '/api/v1/status', '/api/v1/actions', '/api/v1/execute', '/api/v1/plan-for-goal', '/api/v1/events/stream', '/api/v1/jobs', '/api/v1/whoami', '/api/v1/intents', '/api/v1/runs', '/api/v1/consent'],
      }));
    });
  }

  private setupJobRoutes(router: express.Router): void {
    const jobMgr = JobManager.getInstance();

    router.get('/jobs', (req: Request, res: Response) => {
      const statusFilter = req.query.status as JobStatus | undefined;
      res.json(this.ok(jobMgr.listJobs(statusFilter)));
    });

    router.get('/jobs/:id', (req: Request, res: Response) => {
      const id = req.params.id as string;
      const job = jobMgr.getJob(id);
      if (!job) {
        res.status(404).json(this.fail(`Job ${id} not found`));
        return;
      }
      res.json(this.ok(job));
    });

    router.post('/jobs/:id/cancel', (req: Request, res: Response) => {
      const id = req.params.id as string;
      const cancelled = jobMgr.cancel(id);
      if (!cancelled) {
        res.status(404).json(this.fail(`Job ${id} not found or already terminal`));
        return;
      }
      res.json(this.ok({ cancelled: true }));
    });

    router.get('/jobs/:id/wait', async (req: Request, res: Response) => {
      const id = req.params.id as string;
      const timeoutMs = parseInt(req.query.timeout as string, 10) || 300000;
      try {
        const job = await jobMgr.waitForCompletion(id, timeoutMs);
        res.json(this.ok(job));
      } catch (err) {
        res.status(408).json(this.fail(this.errMsg(err)));
      }
    });
  }

  // -----------------------------------------------------------------------
  // SSE
  // -----------------------------------------------------------------------

  private handleSSE(_req: Request, res: Response): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(':\n\n'); // SSE comment to establish connection

    // S-387: hello frame (no id), then replay of what the client missed: `Last-Event-ID` (EventSource reconnect) or
    // `?since=<streamId:seq | seq>`. A gap (evicted / app restarted) is announced, never silent.
    const stream = EventStream.getInstance();
    this.writeFrame(res, 'stream', { streamId: stream.streamId, seq: stream.currentSeq() });
    const position = _req.header('Last-Event-ID') ?? (typeof _req.query.since === 'string' ? _req.query.since : undefined);
    if (position !== undefined && position !== '') {
      const replay = stream.since(position);
      if (replay.gap) this.writeFrame(res, 'replay-gap', replay.gap);
      for (const frame of replay.frames) this.writeFrame(res, frame.channel, frame.data, stream.frameId(frame.seq));
    }

    const clientId = Math.random().toString(36).slice(2);
    const client: SSEClient = { id: clientId, res };
    this.sseClients.push(client);
    this.ensureJobRelay();

    _req.on('close', () => {
      this.sseClients = this.sseClients.filter((c: SSEClient) => c.id !== clientId);
      if (this.sseClients.length === 0) this.dropJobRelay();
    });
  }

  /**
   * Job events stream to every SSE client through ONE JobManager listener (S-387: one recorded frame per job event,
   * not one per connection). Attached while any client is connected, as before.
   */
  private ensureJobRelay(): void {
    if (this.jobListener) return;
    this.jobListener = (job: JobState): void => {
      const eventType = job.status === 'completed' ? 'jobComplete'
        : job.status === 'failed' ? 'jobFailed'
        : 'jobProgress';
      this.broadcastSSE(eventType, job);
    };
    JobManager.getInstance().addListener(this.jobListener);
  }

  private dropJobRelay(): void {
    if (!this.jobListener) return;
    JobManager.getInstance().removeListener(this.jobListener);
    this.jobListener = null;
  }

  /**
   * S-387: every broadcast frame is recorded in the one event stream (domain events keep the seq the bus stamped)
   * and sent with its id; live-only presence frames (meters) carry no id and are not recorded.
   */
  private broadcastSSE(event: string, data: unknown): void {
    const stream = EventStream.getInstance();
    const ownSeq = event === 'domainEvent' || event === 'uiEvent' ? (data as { seq?: unknown } | null)?.seq : undefined;
    const frame = stream.record(event, data, typeof ownSeq === 'number' ? ownSeq : undefined);
    const id = frame ? stream.frameId(frame.seq) : undefined;
    for (const client of this.sseClients) {
      this.writeFrame(client.res, event, data, id);
    }
  }

  private writeFrame(res: Response, event: string, data: unknown, id?: string): void {
    try {
      res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Client disconnected
    }
  }

  // -----------------------------------------------------------------------
  // Helpers
  // -----------------------------------------------------------------------

  /**
   * S-387: the request's Actor. Its legacy provenance (the gating) is exactly the pre-S-387 mapping:
   *   1. Explicit `X-Provenance` header (`agent` | `cli` | `system`).
   *   2. `User-Agent` containing "sas-cli" → `'cli'`.
   *   3. Otherwise `'agent'` (MCP / direct API caller).
   * The HTTP path is never user-driven, so it never produces `'user'` (the orchestrator skips user events). A known
   * bearer token only adds the verified participant. S-392: `X-SAS-Run-Id` is checked against the open runs — an
   * unknown or closed run gets an `X-SAS-Run-Warning: unknown-run` header (never a 401; the hint stays on the Actor,
   * and the RunRecorder attributes only to open runs). On-behalf-of stays an unvalidated hint.
   */
  private resolveActor(req: Request, res: Response): Actor {
    const locals = res.locals.door as DoorLocals | undefined;
    const bearer = locals?.bearer ?? ApiDoor.getInstance().resolveBearer(req.header('Authorization'));
    const actor = actorForHttpRequest({
      provenanceHeader: bearer.status === 'valid' ? (req.header('X-Provenance') ?? undefined) : undefined,
      userAgent: req.header('User-Agent') ?? undefined,
      tokenParticipantId: bearer.status === 'valid' ? bearer.record.participantId : undefined,
      runId: req.header('X-SAS-Run-Id') ?? undefined,
      onBehalfOf: req.header('X-SAS-On-Behalf-Of') ?? undefined,
    });
    if (actor.runId && !RunRecorder.getInstance().isOpen(actor.runId)) res.setHeader('X-SAS-Run-Warning', 'unknown-run');
    return actor;
  }

  /**
   * S-392: run one registry tool as the request's Actor and answer like `/execute` (envelope + intent id). A failed
   * call whose error is `notFoundError` answers 404.
   */
  private async executeAs(
    req: Request,
    res: Response,
    action: string,
    params: Record<string, unknown>,
    opts: { notFoundError?: string } = {}
  ): Promise<void> {
    try {
      const actor = this.resolveActor(req, res);
      let intentId: string | undefined;
      const result = await ToolRegistry.getInstance().execute(action, params, {
        actor,
        provenance: legacyProvenance(actor),
        onIntent: (id: string) => {
          intentId = id;
        },
      });
      if (intentId) res.setHeader('X-SAS-Intent-Id', intentId);
      const envelope = this.ok(result);
      if (intentId) envelope.intentId = intentId;
      const notFound = opts.notFoundError !== undefined && !result.success && result.error === opts.notFoundError;
      res.status(notFound ? 404 : 200).json(envelope);
    } catch (err) {
      res.status(500).json(this.fail(this.errMsg(err)));
    }
  }

  /** S-731: the open project's log durability: a core song's own log, else the store (the music DB). */
  private intentLogDurableNow(): boolean {
    const core = getCurrentCoreProjectState();
    return core ? IntentLog.getInstance().isDurable(core.id) : IntentLog.getInstance().isDurable();
  }

  private ok<T>(data: T): ApiEnvelope<T> {
    return { success: true, data };
  }

  private fail(error: string): ApiEnvelope {
    return { success: false, error };
  }

  private errMsg(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
