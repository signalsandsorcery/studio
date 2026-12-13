/**
 * S-393: the outside door as the goal runner sees it — S&S Agent Surface v1 on :7655 (S-387 door + S-392 runs).
 *
 * `Door` is the runner's whole view of the app: `/health`, `/whoami`, `/actions?all=true`, `/execute`, `/intents`
 * and `/events/stream` (with `?since=` replay). `HttpDoor` is the real one (fetch, injectable); the fake door
 * (`fake-door.ts`) implements the same interface in memory for LLM-less, app-less tests.
 *
 * Every request carries the door token when one is known (`SAS_API_TOKEN`, else `~/.signals-and-sorcery/api.json`,
 * the same precedence as the `sas` CLIs) and `X-SAS-Run-Id` when the call belongs to a run. The runner never sends
 * `X-Provenance`: its calls get exactly the gating any CLI agent gets.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** The OperationResult a tool answers (the part the runner reads). */
export interface ToolResult {
  success: boolean;
  action?: string;
  message?: string;
  error?: string;
  changes?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ExecuteResult {
  httpStatus: number;
  /** The door envelope's `success` (false = the door refused, e.g. an unknown action). */
  envelopeOk: boolean;
  /** The tool's result (`envelope.data`), or null when the door answered none. */
  result: ToolResult | null;
  /** The door envelope's error (unknown action, 500…), or the transport error. */
  error: string | null;
  intentId: string | null;
  /** `X-SAS-Auth-Warning` / `X-SAS-Run-Warning` values. */
  warnings: string[];
  /**
   * The async job this call started (`changes.jobId`, the startAsyncJob contract), when the door waited for it; `result`
   * is then the job's final result (its data as `changes`), the way an agent's `wait_for_job` would see it.
   */
  job?: { jobId: string; status: string };
}

export interface Actor {
  participantId: string;
  kind: string;
  surface: string;
  runId?: string;
  onBehalfOf?: string;
  verified: boolean;
}

export interface WhoAmI {
  actor: Actor;
  legacyProvenance: string;
  auth: string;
  intentLogDurable: boolean;
  streamId: string;
}

export interface ManifestTool {
  name: string;
  readOnly?: boolean;
  consentClass?: string;
  asyncJob?: boolean;
  category?: string;
}

/** A row of the intent log (`/api/v1/intents`; IntentRecord in src/main/services/intent-log.ts). */
export interface IntentRow {
  seq: number;
  intentId: string;
  projectId: string | null;
  actor: Actor;
  tool: string;
  params: unknown;
  status: string;
  error: string | null;
  eventTypes: string[];
  startedAt: string;
  endedAt: string | null;
  /** S-391: the intent's declared field concepts (tools, and user IPC channels that declare them). */
  fieldKeys?: { fields?: string[] } | null;
}

export interface CapturedFrame {
  /** The SSE `id:` (`<streamId>:<seq>`), or null for frames without one (hello, gaps, live-only presence). */
  id: string | null;
  event: string;
  data: unknown;
}

export interface EventCapture {
  /** Frames received so far. */
  frames(): CapturedFrame[];
  /** Stop listening (after a settle window for frames still in flight) and return every frame. */
  stop(): Promise<CapturedFrame[]>;
}

export interface CallOptions {
  /** Bind the call to an open run (`X-SAS-Run-Id`). */
  runId?: string;
  /** Wait for an async job the call starts (default true): the result is the job's final result. */
  awaitJob?: boolean;
  /** The User-Agent the call presents (drivers name themselves). */
  userAgent?: string;
}

export interface Door {
  readonly url: string;
  health(): Promise<{ ok: boolean; status: number; error?: string }>;
  whoami(opts?: CallOptions): Promise<WhoAmI>;
  /** Every tool, deferred ones included (`/actions?all=true`). */
  actions(): Promise<ManifestTool[]>;
  execute(action: string, params: Record<string, unknown>, opts?: CallOptions): Promise<ExecuteResult>;
  /** Intents with seq > since, oldest first (`project=all` unless given). */
  intents(q: { since: number; limit?: number; project?: string }): Promise<IntentRow[]>;
  /** Open the event stream, replaying from `since` (`<streamId>:<seq>`) when given. */
  openEvents(opts: { since?: string; settleMs?: number }): Promise<EventCapture>;
}

export const RUNNER_USER_AGENT = 'sas-goal-runner/1';

// ---------------------------------------------------------------------------
// Token discovery (same precedence as sas-app/cli/door.ts and sas-cli/src/config.ts)
// ---------------------------------------------------------------------------

type DiscoveryEnv = Readonly<Record<string, string | undefined>>;

/**
 * Where the app writes its discovery files, readers first (the same rule as sas-app shared/paths
 * `runtimeDirsUnder`; `runtime-paths.json` holds the cases): `~/.signals-and-sorcery` on macOS and Windows; on Linux
 * `$XDG_RUNTIME_DIR/signals-and-sorcery` (an absolute value only), then the fallback
 * `$XDG_STATE_HOME/signals-and-sorcery/run` (default `~/.local/state/...`), for a reader whose runtime folder differs
 * from the app's (a container, cron, `su`, a service).
 */
export function runtimeDirsUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: DiscoveryEnv = process.env): string[] {
  if (platform !== 'linux') return [(platform === 'win32' ? path.win32 : path.posix).join(homeDir, '.signals-and-sorcery')];
  const state = env.XDG_STATE_HOME && path.posix.isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME
    : path.posix.join(homeDir, '.local', 'state');
  const fallback = path.posix.join(state, 'signals-and-sorcery', 'run');
  const run = env.XDG_RUNTIME_DIR;
  return run && path.posix.isAbsolute(run) ? [path.posix.join(run, 'signals-and-sorcery'), fallback] : [fallback];
}

/** The folder the app writes to: the first of [runtimeDirsUnder]. */
export function runtimeDirUnder(homeDir: string, platform: NodeJS.Platform = process.platform, env: DiscoveryEnv = process.env): string {
  return runtimeDirsUnder(homeDir, platform, env)[0];
}

/** The discovery files to try, in order: `SAS_API_DISCOVERY_FILE` alone when set, else `api.json` in each folder. */
export function discoveryFileCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env.SAS_API_DISCOVERY_FILE;
  if (override && override.trim() !== '') return [override];
  return runtimeDirsUnder(os.homedir(), process.platform, env).map(d => path.join(d, 'api.json'));
}

/** Is `pid` a live process? (signal 0: EPERM means alive, owned by another user). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The first discovery file that parses and whose writer still runs, or undefined (no app running, an older app). A
 * file naming a dead `pid` (an app that crashed before removing it) is skipped; one without a `pid` is taken.
 */
export function readDiscoveryFile(env: NodeJS.ProcessEnv = process.env): unknown {
  for (const file of discoveryFileCandidates(env)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    } catch {
      continue;
    }
    const pid = typeof parsed === 'object' && parsed !== null ? (parsed as { pid?: unknown }).pid : undefined;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) continue;
    return parsed;
  }
  return undefined;
}

/** The discovery file the app writes (the first candidate). */
export function discoveryFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return discoveryFileCandidates(env)[0];
}

/** The door's URL and token: `SAS_API_URL` / `SAS_API_TOKEN` env, else the app's discovery file, else defaults. */
export function discoverDoor(env: NodeJS.ProcessEnv = process.env): { url: string; token: string | undefined } {
  let fileUrl: string | undefined;
  let fileToken: string | undefined;
  const parsed = readDiscoveryFile(env); // undefined: no app running, or an older app (compat mode)
  if (typeof parsed === 'object' && parsed !== null) {
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.url === 'string' && rec.url !== '') fileUrl = rec.url;
    if (typeof rec.token === 'string' && rec.token !== '') fileToken = rec.token;
  }
  const envUrl = env.SAS_API_URL?.trim();
  const envToken = env.SAS_API_TOKEN?.trim();
  return {
    url: envUrl && envUrl !== '' ? envUrl : fileUrl ?? 'http://127.0.0.1:7655',
    token: envToken && envToken !== '' ? envToken : fileToken,
  };
}

// ---------------------------------------------------------------------------
// SSE parsing
// ---------------------------------------------------------------------------

/** Incremental `text/event-stream` parser (id / event / data fields; comments ignored; data JSON-decoded). */
export class SseParser {
  private buffer = '';
  private id: string | null = null;
  private event = 'message';
  private data: string[] = [];

  /** Feed a chunk; returns the frames it completed. */
  push(chunk: string): CapturedFrame[] {
    this.buffer += chunk;
    const out: CapturedFrame[] = [];
    let nl = this.buffer.search(/\r?\n/u);
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(this.buffer[nl] === '\r' ? nl + 2 : nl + 1);
      this.line(line, out);
      nl = this.buffer.search(/\r?\n/u);
    }
    return out;
  }

  private line(line: string, out: CapturedFrame[]): void {
    if (line === '') {
      if (this.data.length > 0) {
        const text = this.data.join('\n');
        let data: unknown = text;
        try {
          data = JSON.parse(text);
        } catch {
          /* non-JSON data stays text */
        }
        out.push({ id: this.id, event: this.event, data });
      }
      this.id = null;
      this.event = 'message';
      this.data = [];
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'id') this.id = value;
    else if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
  }
}

// ---------------------------------------------------------------------------
// HttpDoor
// ---------------------------------------------------------------------------

export type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
  body?: unknown;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A job wait is long-polled in slices (the door's /jobs/:id/wait timeout) up to a structural bound: 20 × 30 s. */
const JOB_WAIT_SLICE_MS = 30_000;
const JOB_WAIT_ATTEMPTS = 20;

function asToolResult(value: unknown): ToolResult | null {
  return isRecord(value) && typeof value.success === 'boolean' ? (value as ToolResult) : null;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface Envelope {
  success: boolean;
  data?: unknown;
  error?: string;
  intentId?: string;
}

function asEnvelope(value: unknown): Envelope | null {
  return isRecord(value) && typeof value.success === 'boolean' ? (value as unknown as Envelope) : null;
}

/** A body that can be read chunk by chunk (WHATWG ReadableStream as Node's fetch returns it). */
interface ChunkReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
}

function readerOf(body: unknown): ChunkReader | null {
  if (isRecord(body) && typeof (body as { getReader?: unknown }).getReader === 'function') {
    const reader: unknown = (body as { getReader: () => unknown }).getReader();
    if (isRecord(reader) && typeof reader.read === 'function' && typeof reader.cancel === 'function') return reader as unknown as ChunkReader;
  }
  return null;
}

export class HttpDoor implements Door {
  readonly url: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(opts: { url: string; token?: string; fetchImpl?: FetchLike }) {
    this.url = opts.url.replace(/\/+$/u, '');
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  headers(opts: CallOptions = {}, json = false): Record<string, string> {
    const h: Record<string, string> = { 'User-Agent': opts.userAgent ?? RUNNER_USER_AGENT };
    if (json) h['Content-Type'] = 'application/json';
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    if (opts.runId) h['X-SAS-Run-Id'] = opts.runId;
    return h;
  }

  private async getEnvelope(p: string, opts?: CallOptions): Promise<Envelope> {
    const res = await this.fetchImpl(`${this.url}${p}`, { method: 'GET', headers: this.headers(opts) });
    const body = asEnvelope(await res.json());
    if (!body) throw new Error(`GET ${p}: HTTP ${res.status}, not a door envelope`);
    if (!body.success) throw new Error(`GET ${p}: ${body.error ?? `HTTP ${res.status}`}`);
    return body;
  }

  async health(): Promise<{ ok: boolean; status: number; error?: string }> {
    try {
      const res = await this.fetchImpl(`${this.url}/api/v1/health`, { method: 'GET', headers: this.headers() });
      const body = asEnvelope(await res.json());
      return body?.success === true ? { ok: true, status: res.status } : { ok: false, status: res.status, error: body?.error ?? 'not a door envelope' };
    } catch (err: unknown) {
      return { ok: false, status: 0, error: errMsg(err) };
    }
  }

  async whoami(opts?: CallOptions): Promise<WhoAmI> {
    const env = await this.getEnvelope('/api/v1/whoami', opts);
    const d = env.data;
    if (!isRecord(d) || !isRecord(d.actor)) throw new Error('GET /api/v1/whoami: no actor in the answer (an app older than S-387?)');
    return {
      actor: d.actor as unknown as Actor,
      legacyProvenance: String(d.legacyProvenance ?? ''),
      auth: String(d.auth ?? ''),
      intentLogDurable: d.intentLogDurable === true,
      streamId: String(d.streamId ?? ''),
    };
  }

  async actions(): Promise<ManifestTool[]> {
    const env = await this.getEnvelope('/api/v1/actions?all=true');
    if (!Array.isArray(env.data)) throw new Error('GET /api/v1/actions: data is not a list');
    return env.data.filter((t: unknown): t is ManifestTool => isRecord(t) && typeof t.name === 'string');
  }

  async execute(action: string, params: Record<string, unknown>, opts?: CallOptions): Promise<ExecuteResult> {
    try {
      const res = await this.fetchImpl(`${this.url}/api/v1/execute`, {
        method: 'POST',
        headers: this.headers(opts, true),
        body: JSON.stringify({ action, params }),
      });
      const warnings = ['X-SAS-Auth-Warning', 'X-SAS-Run-Warning']
        .map((h: string) => res.headers.get(h))
        .filter((v: string | null): v is string => typeof v === 'string' && v !== '');
      const env = asEnvelope(await res.json());
      if (!env) return { httpStatus: res.status, envelopeOk: false, result: null, error: 'not a door envelope', intentId: null, warnings };
      const intentId = typeof env.intentId === 'string' ? env.intentId : res.headers.get('X-SAS-Intent-Id');
      const result = asToolResult(env.data);
      const jobIdRaw: unknown = result && isRecord(result.changes) ? result.changes.jobId : undefined;
      if (env.success && result?.success === true && typeof jobIdRaw === 'string' && opts?.awaitJob !== false) {
        const waited = await this.waitJob(jobIdRaw, action, opts);
        return { httpStatus: res.status, envelopeOk: true, result: waited.result, error: waited.error, intentId, warnings, job: waited.job };
      }
      return {
        httpStatus: res.status,
        envelopeOk: env.success,
        result,
        error: env.success ? null : env.error ?? `HTTP ${res.status}`,
        intentId,
        warnings,
      };
    } catch (err: unknown) {
      return { httpStatus: 0, envelopeOk: false, result: null, error: errMsg(err), intentId: null, warnings: [] };
    }
  }

  /** Long-poll `/api/v1/jobs/:id/wait` until the job is terminal (bounded), and lift its result into a tool result. */
  private async waitJob(
    jobId: string,
    action: string,
    opts?: CallOptions
  ): Promise<{ result: ToolResult | null; error: string | null; job: { jobId: string; status: string } }> {
    for (let attempt = 0; attempt < JOB_WAIT_ATTEMPTS; attempt++) {
      const env = await this.getEnvelope(`/api/v1/jobs/${encodeURIComponent(jobId)}/wait?timeout=${JOB_WAIT_SLICE_MS}`, opts).catch(
        (): null => null
      );
      const job = env && isRecord(env.data) ? env.data : null;
      const status = typeof job?.status === 'string' ? job.status : 'unknown';
      if (status === 'completed') {
        const raw = job?.result;
        const lifted: ToolResult = asToolResult(raw) ?? {
          success: true,
          action,
          message: `${action}: job ${jobId} completed`,
          changes: isRecord(raw) ? raw : { value: raw },
        };
        return { result: lifted, error: null, job: { jobId, status } };
      }
      if (status === 'failed' || status === 'cancelled') {
        const error = typeof job?.error === 'string' ? job.error : `job ${status}`;
        return { result: { success: false, action, message: `${action}: job ${jobId} ${status}`, error }, error: null, job: { jobId, status } };
      }
    }
    return { result: { success: false, action, message: `${action}: job ${jobId} did not finish`, error: 'job_timeout' }, error: null, job: { jobId, status: 'timeout' } };
  }

  async intents(q: { since: number; limit?: number; project?: string }): Promise<IntentRow[]> {
    const params = new URLSearchParams({ since: String(q.since), project: q.project ?? 'all' });
    if (q.limit !== undefined) params.set('limit', String(q.limit));
    const env = await this.getEnvelope(`/api/v1/intents?${params.toString()}`);
    const d = env.data;
    if (!isRecord(d) || !Array.isArray(d.intents)) throw new Error('GET /api/v1/intents: no intents list (an app older than S-387?)');
    return d.intents.filter((r: unknown): r is IntentRow => isRecord(r) && typeof r.seq === 'number' && typeof r.tool === 'string');
  }

  async openEvents(opts: { since?: string; settleMs?: number }): Promise<EventCapture> {
    const controller = new AbortController();
    const query = opts.since ? `?since=${encodeURIComponent(opts.since)}` : '';
    const res = await this.fetchImpl(`${this.url}/api/v1/events/stream${query}`, {
      method: 'GET',
      headers: { ...this.headers(), Accept: 'text/event-stream' },
      signal: controller.signal,
    });
    const reader = readerOf(res.body);
    if (!reader) throw new Error('GET /api/v1/events/stream: the response body cannot be streamed');
    const frames: CapturedFrame[] = [];
    const parser = new SseParser();
    const decoder = new TextDecoder();
    const pump = (async (): Promise<void> => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) frames.push(...parser.push(decoder.decode(value, { stream: true })));
        }
      } catch {
        /* aborted */
      }
    })();
    const settleMs = opts.settleMs ?? 0;
    return {
      frames: (): CapturedFrame[] => [...frames],
      stop: async (): Promise<CapturedFrame[]> => {
        if (settleMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, settleMs));
        controller.abort();
        await reader.cancel().catch(() => undefined);
        await pump;
        return [...frames];
      },
    };
  }
}
