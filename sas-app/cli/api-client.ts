/**
 * Thin client for the S&S HTTP API used by the `sas` CLI.
 *
 * All methods return parsed JSON and throw on non-2xx with a useful message.
 * Native fetch (Node 20+) — no external HTTP dep.
 */

export interface ApiEnvelope<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

/**
 * Mirrors the canonical `ToolInfo` returned by `/api/v1/actions`
 * (see `src/shared/types/tool-registry.types.ts`). Kept in sync by hand
 * because the CLI's tsconfig rootDir is `./cli` and cannot import from `src/`.
 */
export interface ToolInfo {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, { type?: string | string[]; description?: string; items?: unknown }>;
    required?: string[];
  };
  prerequisites?: ReadonlyArray<string>;
  /** The words the tool goes by, for example `bus set-fx`, and how it is used. */
  cli?: { command?: string; examples?: string[] };
  outputs?: {
    type: 'object';
    properties?: Record<string, { type?: string; description?: string; source?: string }>;
    required?: string[];
  };
}

export interface GoalPlan {
  goal: string;
  tool: string;
  /** The words that led to the tool; null when none did, and the tool is only a guess. */
  matched: unknown;
  role: string | null;
  prerequisiteChain: { id: string; status: 'satisfied' | 'missing' | 'optional'; description: string; observed?: string; cli: string }[];
}

export interface JobState {
  id: string;
  operation: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  progress?: number;
  progressMessage?: string;
  result?: unknown;
  error?: string;
  startedAt: string;
  completedAt?: string;
}

// 127.0.0.1, not localhost: on Windows `localhost` resolves ::1 first while
// the api-server listens IPv4-only, so every CLI call died with ECONNREFUSED.
// (The main process sets dns.setDefaultResultOrder('ipv4first'); the CLI is a
// separate process and never runs that.)
const DEFAULT_BASE = process.env.SAS_API_URL || 'http://127.0.0.1:7655';

export class ApiClient {
  /**
   * @param token S-387: the door's bearer token (see `door.ts`); undefined sends no `Authorization` header, exactly as
   * before (compat mode).
   */
  constructor(
    private readonly baseUrl: string = DEFAULT_BASE,
    private readonly token?: string
  ) {}

  private withAuth(init?: HeadersInit): Headers {
    const headers = new Headers(init);
    if (this.token) headers.set('Authorization', `Bearer ${this.token}`);
    // S-392: SAS_RUN_ID binds this invocation's calls to an open run (the app warns, never refuses, on an unknown one).
    const runId = process.env.SAS_RUN_ID?.trim();
    if (runId) headers.set('X-SAS-Run-Id', runId);
    return headers;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response;
    try {
      const headers = this.withAuth(init?.headers);
      response = await fetch(`${this.baseUrl}${path}`, { ...(init ?? {}), headers });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot reach S&S API at ${this.baseUrl}: ${msg}\nIs the app running?`);
    }
    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      throw new Error(`Non-JSON response from ${path}: ${text.slice(0, 200)}`);
    }
    if (!response.ok) {
      const env = body as ApiEnvelope;
      throw new Error(env?.error ?? `HTTP ${response.status} from ${path}`);
    }
    return body as T;
  }

  async health(): Promise<{ status: string; timestamp: string }> {
    const env = await this.request<ApiEnvelope<{ status: string; timestamp: string }>>('/api/v1/health');
    if (!env.data) throw new Error('Health endpoint returned no data');
    return env.data;
  }

  /** One line for each part of the app: `{ api: { ok }, engine: { ok }, … }`. */
  async status(): Promise<Record<string, { ok: boolean }>> {
    return (await this.request<ApiEnvelope<Record<string, { ok: boolean }>>>('/api/v1/status')).data ?? {};
  }

  /** Asks Studio to quit; it answers before it does, and refuses while changes are not saved unless they may go. */
  async quit(discardUnsaved = false): Promise<{ pid: number; dropped?: unknown }> {
    const { data } = await this.request<ApiEnvelope<{ pid: number; dropped?: unknown }>>('/api/v1/quit', { method: 'POST', ...(discardUnsaved ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ discardUnsaved }) } : {}) });
    if (!data) throw new Error('Studio did not say that it quits.');
    return data;
  }

  async listActions(options: { includeDeferred?: boolean } = {}): Promise<ToolInfo[]> {
    const q = options.includeDeferred ? '?include_deferred=true' : '';
    const env = await this.request<ApiEnvelope<ToolInfo[]>>(`/api/v1/actions${q}`);
    return env.data ?? [];
  }

  async execute(action: string, params: Record<string, unknown>): Promise<unknown> {
    const env = await this.request<ApiEnvelope<unknown>>('/api/v1/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, params }),
    });
    return env.data;
  }

  /** Which tool the words lead to, and what it needs first. Nothing is run. */
  async planForGoal(goal: string): Promise<GoalPlan> {
    const { data } = await this.request<ApiEnvelope<GoalPlan>>('/api/v1/plan-for-goal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal }),
    });
    if (!data) throw new Error('Studio did not answer with a plan.');
    return data;
  }

  async listJobs(status?: string): Promise<JobState[]> {
    const q = status ? `?status=${encodeURIComponent(status)}` : '';
    const env = await this.request<ApiEnvelope<JobState[]>>(`/api/v1/jobs${q}`);
    return env.data ?? [];
  }

  async getJob(id: string): Promise<JobState> {
    const env = await this.request<ApiEnvelope<JobState>>(`/api/v1/jobs/${encodeURIComponent(id)}`);
    if (!env.data) throw new Error(`Job ${id} not found`);
    return env.data;
  }

  async waitJob(id: string, timeoutMs: number): Promise<JobState> {
    const env = await this.request<ApiEnvelope<JobState>>(
      `/api/v1/jobs/${encodeURIComponent(id)}/wait?timeout=${timeoutMs}`
    );
    if (!env.data) throw new Error(`Job ${id} not found`);
    return env.data;
  }

  async cancelJob(id: string): Promise<{ cancelled: boolean }> {
    const env = await this.request<ApiEnvelope<{ cancelled: boolean }>>(
      `/api/v1/jobs/${encodeURIComponent(id)}/cancel`,
      { method: 'POST' }
    );
    return env.data ?? { cancelled: false };
  }

  /**
   * Stream SSE events. Yields {event, data} for each line block.
   * Caller controls when to stop (break out of the loop).
   */
  async *streamEvents(): AsyncGenerator<{ event: string; data: unknown }, void, void> {
    const response = await fetch(`${this.baseUrl}/api/v1/events/stream`, {
      headers: this.withAuth({ Accept: 'text/event-stream' }),
    });
    if (!response.ok || !response.body) {
      throw new Error(`SSE stream failed: HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const lines = block.split('\n');
        let eventName = 'message';
        let dataRaw = '';
        for (const line of lines) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
        }
        if (!dataRaw) continue;
        let data: unknown;
        try {
          data = JSON.parse(dataRaw);
        } catch {
          data = dataRaw;
        }
        yield { event: eventName, data };
      }
    }
  }
}
