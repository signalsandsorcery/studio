/**
 * HTTP client for the SAS API server
 */

import axios, { type AxiosInstance, type AxiosError, type InternalAxiosRequestConfig } from 'axios';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { getConfig } from './config';

/**
 * Module-level guard so we act on staleness at most once per CLI
 * invocation, even if a single command issues multiple HTTP calls.
 */
let manifestStalenessHandled = false;

/**
 * Compare an observed server manifest hash to the locally-cached one.
 *
 * Default behavior (no env vars set): auto-refresh on detected drift.
 * Prints a one-line notice to stderr explaining what happened so the
 * user understands why the next invocation might feel slightly slower.
 * Most CLIs (npm, brew, gh) refresh stale caches automatically;
 * requiring an opt-in env var for a 0.1s HTTP roundtrip was UX friction.
 *
 * Opt-outs:
 *   - `SAS_NO_AUTO_REFRESH=1` — warn only, don't refresh. The legacy
 *     "alert me but don't change anything" behavior.
 *   - `SAS_AUTO_REFRESH=1` — back-compat alias; same as the default
 *     auto-refresh. Kept so users who scripted the env var don't
 *     have to update.
 *
 * Best-effort: any error path is swallowed — a stale-cache check must
 * never interfere with the user's command. Refresh failures degrade
 * gracefully to a warning.
 *
 * Resolves C-3 + the §2.6 follow-up UX question in
 * `sas-app/docs/chat-cli-architecture.md`.
 */
function maybeWarnStaleManifest(serverHash: string): void {
  if (manifestStalenessHandled) return;
  try {
    const cacheFile = path.join(os.homedir(), '.sas', 'actions-manifest.json');
    if (!fs.existsSync(cacheFile)) return;
    const raw = fs.readFileSync(cacheFile, 'utf-8');
    const parsed = JSON.parse(raw) as { manifestHash?: unknown };
    const cachedHash =
      parsed && typeof parsed === 'object' && typeof parsed.manifestHash === 'string'
        ? parsed.manifestHash
        : null;
    if (cachedHash && cachedHash === serverHash) return;
    manifestStalenessHandled = true;
    const reason = cachedHash
      ? `manifest hash drift: cached=${cachedHash.slice(0, 8)} server=${serverHash.slice(0, 8)}`
      : 'manifest predates hash tracking';

    const optOut = process.env.SAS_NO_AUTO_REFRESH === '1';
    if (optOut) {
      process.stderr.write(
        `[sas] action cache may be stale (${reason}). Run \`sas refresh\` (auto-refresh suppressed by SAS_NO_AUTO_REFRESH).\n`,
      );
      return;
    }

    // Schedule the refresh inline. We can't await here (this hook fires
    // synchronously from rememberManifestHash, which runs inside an HTTP
    // response interceptor) — the refresh runs in the background and
    // populates the cache for the NEXT invocation. The current command
    // still uses whatever resolution it already made; that's correct
    // behavior, since changing CLI resolution mid-command would be
    // confusing.
    process.stderr.write(`[sas] refreshing action cache (${reason})...\n`);
    triggerBackgroundRefresh();
  } catch {
    /* best-effort */
  }
}

/**
 * Fire-and-forget refresh of `~/.sas/actions-manifest.json`. Lives in
 * this module so the staleness detector can call it without importing
 * the full `generated-commands` module (which transitively pulls in
 * Commander and other heavy deps). Uses the same `/actions?include_deferred=true`
 * endpoint `sas refresh` does.
 */
function triggerBackgroundRefresh(): void {
  // Lazy-construct a one-shot client so we don't recursively trigger
  // ourselves through the response interceptor.
  const oneShot = new SASClient();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  void (async (): Promise<void> => {
    try {
      const res = await oneShot.get<unknown>('/actions?include_deferred=true');
      if (!res.success) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const actions = Array.isArray(res.data)
        ? res.data
        : ((res.data as { actions?: unknown }) ?? {}).actions ?? [];
      const cacheDir = path.join(os.homedir(), '.sas');
      if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
      const payload = JSON.stringify(
        {
          actions,
          fetchedAt: new Date().toISOString(),
          ...(res.manifestHash ? { manifestHash: res.manifestHash } : {}),
        },
        null,
        2,
      );
      fs.writeFileSync(path.join(cacheDir, 'actions-manifest.json'), payload + '\n');
    } catch {
      /* best-effort */
    }
  })();
}

/** Test seam — reset the once-per-session handled latch. */
export function _resetManifestStaleWarningForTests(): void {
  manifestStalenessHandled = false;
}

export interface ApiEnvelope<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  /**
   * Tool-set hash from the server's X-Tool-Manifest-Hash response header.
   * The server stamps every reply with this; the CLI uses it to detect
   * a stale `~/.sas/actions-manifest.json` cache and prompt for
   * `sas refresh`. See C-3 in
   * `sas-app/docs/chat-cli-architecture.md`.
   */
  manifestHash?: string;
}

/**
 * Default request headers. `SAS_RUN_ID` binds every call of this invocation to an open run (the app records it
 * as `X-SAS-Run-Id`; an unknown run is answered with an `X-SAS-Run-Warning` header, never refused).
 */
export function requestHeaders(token: string | undefined, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const runId = env.SAS_RUN_ID?.trim();
  if (runId) headers['X-SAS-Run-Id'] = runId;
  return headers;
}

export class SASClient {
  private http: AxiosInstance;

  /**
   * Most-recently-observed `X-Tool-Manifest-Hash` header from the server.
   * Read by the cache-staleness check in `generated-commands.ts`.
   */
  lastManifestHash: string | undefined;

  constructor(opts?: { host?: string; port?: number; token?: string; verbose?: boolean }) {
    const config = getConfig();
    const host = opts?.host || config.host || 'localhost';
    const port = opts?.port || config.port || 7655;
    const token = opts?.token || config.token;

    // Default timeout is generous — composite actions like `make_beat` and
    // `revise_scene` involve LLM-driven generation per track, so they routinely
    // run 30–120s. Specific blocking endpoints (`sas job wait`) override per-call.
    // Override globally with SAS_TIMEOUT_MS if needed.
    const envTimeout = process.env.SAS_TIMEOUT_MS ? Number(process.env.SAS_TIMEOUT_MS) : NaN;
    const timeout = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 300000;
    this.http = axios.create({
      baseURL: `http://${host}:${port}/api/v1`,
      timeout,
      headers: requestHeaders(token),
    });
    if (opts?.verbose) this.sayRequests(`http://${host}:${port}`);
  }

  /** `--verbose`: each request and what came of it, on stderr, so the output stays as it is. */
  private sayRequests(server: string): void {
    const begun = new WeakMap<object, number>();
    const say = (config: InternalAxiosRequestConfig | undefined, outcome: string): void => {
      if (!config) return;
      const ms = Date.now() - (begun.get(config) ?? Date.now());
      console.error(`${(config.method ?? 'get').toUpperCase()} ${server}/api/v1${config.url ?? ''} -> ${outcome} in ${ms} ms`);
    };
    this.http.interceptors.request.use((config) => { begun.set(config, Date.now()); return config; });
    this.http.interceptors.response.use(
      (res) => { say(res.config, String(res.status)); return res; },
      (err: AxiosError) => { say(err.config, String(err.response?.status ?? err.code ?? err.message)); return Promise.reject(err); },
    );
  }

  /** Extract X-Tool-Manifest-Hash from response headers + stash on this client. */
  private rememberManifestHash(headers: unknown): string | undefined {
    if (!headers || typeof headers !== 'object') return undefined;
    const h = headers as Record<string, unknown>;
    const raw = h['x-tool-manifest-hash'] ?? h['X-Tool-Manifest-Hash'];
    const hash = typeof raw === 'string' ? raw : undefined;
    if (hash) {
      this.lastManifestHash = hash;
      maybeWarnStaleManifest(hash);
    }
    return hash;
  }

  async get<T = unknown>(path: string): Promise<ApiEnvelope<T>> {
    try {
      const res = await this.http.get<ApiEnvelope<T>>(path);
      const hash = this.rememberManifestHash(res.headers);
      return hash ? { ...res.data, manifestHash: hash } : res.data;
    } catch (err) {
      return this.handleError<T>(err);
    }
  }

  async post<T = unknown>(path: string, body?: unknown): Promise<ApiEnvelope<T>> {
    try {
      const res = await this.http.post<ApiEnvelope<T>>(path, body);
      const hash = this.rememberManifestHash(res.headers);
      return hash ? { ...res.data, manifestHash: hash } : res.data;
    } catch (err) {
      return this.handleError<T>(err);
    }
  }

  async put<T = unknown>(path: string, body?: unknown): Promise<ApiEnvelope<T>> {
    try {
      const res = await this.http.put<ApiEnvelope<T>>(path, body);
      const hash = this.rememberManifestHash(res.headers);
      return hash ? { ...res.data, manifestHash: hash } : res.data;
    } catch (err) {
      return this.handleError<T>(err);
    }
  }

  async delete<T = unknown>(path: string): Promise<ApiEnvelope<T>> {
    try {
      const res = await this.http.delete<ApiEnvelope<T>>(path);
      const hash = this.rememberManifestHash(res.headers);
      return hash ? { ...res.data, manifestHash: hash } : res.data;
    } catch (err) {
      return this.handleError<T>(err);
    }
  }

  /**
   * Dispatch an action via POST /api/v1/execute.
   *
   * This is the path the design doc (§23.2) recommends for programmatic
   * invocation of registered tools. Subcommands that wrap a specific
   * ToolRegistry action should prefer this over direct REST endpoints so
   * the CLI surface stays aligned with the tool surface.
   */
  async execute<T = unknown>(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<ApiEnvelope<T>> {
    return this.post<T>('/execute', { action, params });
  }

  /**
   * Long-poll: GET with extended timeout
   */
  async wait<T = unknown>(path: string, timeoutMs: number = 300000): Promise<ApiEnvelope<T>> {
    try {
      const res = await this.http.get<ApiEnvelope<T>>(path, { timeout: timeoutMs + 5000 });
      return res.data;
    } catch (err) {
      return this.handleError<T>(err);
    }
  }

  getBaseURL(): string {
    return this.http.defaults.baseURL || '';
  }

  private handleError<T>(err: unknown): ApiEnvelope<T> {
    const axErr = err as AxiosError<ApiEnvelope<T>>;
    if (axErr.response?.data) {
      return axErr.response.data;
    }
    if (axErr.code === 'ECONNREFUSED') {
      return { success: false, error: 'Connection refused — is the Signals & Sorcery Studio app running?' };
    }
    if (axErr.code === 'ETIMEDOUT' || axErr.code === 'ECONNABORTED') {
      return { success: false, error: 'Request timed out' };
    }
    return { success: false, error: axErr.message || String(err) };
  }
}
