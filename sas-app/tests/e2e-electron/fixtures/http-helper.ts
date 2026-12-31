/**
 * HTTP Helper for E2E Tests — CLI / agent channel.
 *
 * Wraps POST /api/v1/execute so tests can drive the app through the
 * same surface agents use. The SAS API server starts automatically
 * with the Electron main process on port 7655 (see main/index.ts:540).
 *
 * IPC simulates the human UI
 * path, HTTP simulates the agent/CLI path. Both converge at
 * ToolRegistry, and this helper lets us verify the HTTP path triggers
 * the same UI reactivity the IPC path does.
 */

import { readDoorToken } from '../../../cli/door';

/** The app answers only who holds the token of this start, which it leaves in the run's own home. */
const known = (): Record<string, string> => {
  const token = readDoorToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
};

const DEFAULT_BASE_URL = `http://localhost:${process.env.SAS_API_PORT ?? '7655'}`;

export interface ApiEnvelope<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  requestId?: string;
}

export interface ToolResult {
  success: boolean;
  action?: string;
  changes?: Record<string, unknown>;
  message?: string;
  error?: string;
  suggestion?: string;
  [key: string]: unknown;
}

export interface ActionDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  deferLoading?: boolean;
  /** The app says this tool changes nothing. */
  readOnly?: boolean;
}

/** What GET /api/v1/jobs/:id/wait answers. */
export interface FinishedJob {
  id: string;
  status: string;
  result?: ToolResult;
  error?: string;
}

/** The answer of every AI tool in an app with no account signed in. */
export const SIGNED_OUT = /Please log in to use AI features/;

export class CliHttpHelper {
  constructor(private baseUrl: string = DEFAULT_BASE_URL) {}

  /**
   * Wait for the API server to accept connections. Called once per
   * test run — Electron starts the server asynchronously on boot.
   */
  async waitForReady(timeoutMs = 30000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastErr: unknown = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${this.baseUrl}/api/v1/health`);
        if (res.ok) return;
      } catch (err) {
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(
      `SAS API server at ${this.baseUrl} not ready within ${timeoutMs}ms. Last error: ${String(lastErr)}`
    );
  }

  /**
   * Execute a tool by name. Returns the unwrapped ToolResult (the
   * `data` field of the API envelope) so callers can assert on
   * `result.success` directly without nested access.
   *
   * Throws if the HTTP request itself fails or the envelope reports
   * a transport-level error (e.g. 404 unknown action). Does NOT throw
   * when the tool returns `{success: false}` — that's a tool-level
   * failure the test may want to assert on.
   */
  async execute(action: string, params: Record<string, unknown> = {}): Promise<ToolResult> {
    const res = await fetch(`${this.baseUrl}/api/v1/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...known() },
      body: JSON.stringify({ action, params }),
    });
    const envelope = (await res.json()) as ApiEnvelope<ToolResult>;
    if (!res.ok || !envelope.success) {
      throw new Error(
        `HTTP ${res.status} for action "${action}": ${envelope.error ?? 'unknown error'}`
      );
    }
    if (!envelope.data) {
      throw new Error(`Empty envelope.data for action "${action}"`);
    }
    return envelope.data;
  }

  /** Wait for the job a tool started. Throws when the tool did not start one. */
  async finish(started: ToolResult, timeoutMs = 60000): Promise<FinishedJob> {
    const jobId = started.changes?.jobId;
    if (!started.success || typeof jobId !== 'string') {
      throw new Error(`No job was started: ${JSON.stringify(started).slice(0, 400)}`);
    }
    const res = await fetch(`${this.baseUrl}/api/v1/jobs/${jobId}/wait?timeout=${timeoutMs}`, { headers: known() });
    const envelope = (await res.json()) as ApiEnvelope<FinishedJob>;
    if (!res.ok || !envelope.data) throw new Error(`Job ${jobId}: ${envelope.error ?? res.status}`);
    return envelope.data;
  }

  /**
   * List every registered tool (optionally including deferred ones).
   * Used by the coverage gate to ensure every mutating tool has a
   * parity test.
   */
  async listActions(includeDeferred = true): Promise<ActionDescriptor[]> {
    const url = `${this.baseUrl}/api/v1/actions${includeDeferred ? '?all=true' : ''}`;
    const res = await fetch(url, { headers: known() });
    const envelope = (await res.json()) as ApiEnvelope<ActionDescriptor[]>;
    if (!res.ok || !envelope.success || !envelope.data) {
      throw new Error(`Failed to list actions: ${envelope.error ?? res.status}`);
    }
    return envelope.data;
  }
}

export default CliHttpHelper;
