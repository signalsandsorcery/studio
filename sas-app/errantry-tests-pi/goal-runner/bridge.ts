/**
 * S-393: the Errantry bridge as the goal runner uses it — mount a throwaway project before a goal, restore the
 * user's project after the session. The bridge (`@errantry/electron-bridge`, :7656) exists only when the app booted
 * with `ERRANTRY_TEST=1`; `fixture: blank` synthesises an empty project (src/main/index.ts `onFixtureMount`).
 * Everything else the runner does goes through the door.
 */
import type { FetchLike } from './door';

export interface FixtureBridge {
  mount(name: string): Promise<{ projectId: string; projectPath: string }>;
  restore(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class HttpFixtureBridge implements FixtureBridge {
  private readonly url: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: { url: string; fetchImpl?: FetchLike }) {
    this.url = opts.url.replace(/\/+$/u, '');
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  private async post(p: string, body: Record<string, unknown>): Promise<unknown> {
    const res = await this.fetchImpl(`${this.url}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`POST ${p}: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)} (boot the app with ERRANTRY_TEST=1)`);
    }
    return res.json().catch(() => ({}));
  }

  async mount(name: string): Promise<{ projectId: string; projectPath: string }> {
    const out = await this.post('/errantry/fixture', { name });
    if (!isRecord(out) || typeof out.projectId !== 'string') throw new Error('POST /errantry/fixture: no projectId in the answer');
    return { projectId: out.projectId, projectPath: typeof out.projectPath === 'string' ? out.projectPath : '' };
  }

  async restore(): Promise<void> {
    await this.post('/errantry/restore', {});
  }
}
