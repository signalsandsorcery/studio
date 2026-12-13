/**
 * LLM-less seed helper: drive ToolRegistry directly through the S&S HTTP API.
 *
 * The chat-plugin's surface IS the agent under test. Using PI to set up the
 * pre-conditions would conflate measurement ("is PI legible?") with setup
 * ("can PI do this?"), make seeds non-deterministic, and double the token
 * spend per spec. Instead, seeds POST `{action, params}` to /api/v1/execute,
 * which exercises the exact same `ToolRegistry.execute()` path the agent
 * itself uses — just without an LLM in the loop.
 *
 * The API server is only exposed when ENABLE_TEST_SERVER=true; the same env
 * var that gates the bridge gates the seed surface, so a misconfigured boot
 * fails fast in either fixture.
 */

interface ExecuteEnvelope<T> {
  success: boolean;
  data?: T;
  error?: string;
}

export class SeedHelper {
  constructor(private readonly apiUrl: string) {}

  /**
   * Invoke a tool by name via ToolRegistry. Throws on transport failure or
   * on a `success: false` envelope. Returns the unwrapped `data` payload.
   *
   * @param action  Tool name as registered in ToolRegistry (e.g.
   *                'scene_create', 'track_create', 'track_set_mute').
   *                Use the *registered* name, not the CLI surface name.
   * @param params  Tool parameters.
   */
  async executeTool<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const url = `${this.apiUrl.replace(/\/+$/, '')}/api/v1/execute`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, params }),
    });
    if (!res.ok) {
      const body = await safeText(res);
      throw new Error(`[seed] /api/v1/execute ${action} → HTTP ${res.status}: ${body}`);
    }
    const envelope = (await res.json()) as ExecuteEnvelope<T>;
    if (!envelope.success) {
      throw new Error(`[seed] ${action} failed: ${envelope.error ?? 'unknown error'}`);
    }
    return envelope.data as T;
  }

  /**
   * Probe the action registry. Useful in 00-wiring-smoke for the parity
   * check that confirms PI sees the same tool set the CLI sees.
   */
  async listActions(scope?: string): Promise<{ name: string }[]> {
    const url = new URL(`${this.apiUrl.replace(/\/+$/, '')}/api/v1/actions`);
    if (scope) url.searchParams.set('scope', scope);
    const res = await fetch(url);
    if (!res.ok) {
      const body = await safeText(res);
      throw new Error(`[seed] /api/v1/actions → HTTP ${res.status}: ${body}`);
    }
    const envelope = (await res.json()) as ExecuteEnvelope<{ name: string }[]>;
    if (!envelope.success || !envelope.data) {
      throw new Error(`[seed] listActions failed: ${envelope.error ?? 'unknown error'}`);
    }
    return envelope.data;
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500);
  } catch {
    return '<no body>';
  }
}
