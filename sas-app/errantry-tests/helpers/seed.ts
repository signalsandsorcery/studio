/**
 * LLM-less seed helper for the CLI suite, mirroring errantry-tests-pi/helpers/seed.ts.
 *
 * Posts `{action, params}` to the S&S `/api/v1/execute` endpoint so specs
 * can establish state deterministically (and cheaply — no probe-agent tokens)
 * before the spec's assertion phase invokes the `sas` CLI. Same code path
 * the agent itself uses, just without an LLM in the loop.
 *
 * The API server is only exposed when ENABLE_TEST_SERVER=true; the same env
 * var that gates the bridge gates this surface, so a misconfigured boot
 * fails fast.
 */

interface ExecuteEnvelope<T> {
  success: boolean;
  data?: T;
  error?: string;
}

export class CliSeedHelper {
  constructor(private readonly apiUrl: string) {}

  /**
   * Invoke a tool by name via ToolRegistry. Throws on transport failure or
   * on a `success: false` envelope. Returns the unwrapped `data` payload.
   */
  async executeTool<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const url = `${this.apiUrl.replace(/\/+$/, '')}/api/v1/execute`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, params }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '<no body>');
      throw new Error(`[seed] /api/v1/execute ${action} → HTTP ${res.status}: ${body.slice(0, 500)}`);
    }
    const envelope = (await res.json()) as ExecuteEnvelope<T>;
    if (!envelope.success) {
      throw new Error(`[seed] ${action} failed: ${envelope.error ?? 'unknown error'}`);
    }
    return envelope.data as T;
  }
}
