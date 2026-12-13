/**
 * An in-memory stand-in for PluginDataService, whose rows were the retired music DB's (D-672): every method of the
 * real service refuses. Suites that test plugin-host logic (ownership, scenes, buses, capabilities) bind a project,
 * which binds a data service; they mock the module with this so the host logic stays under test.
 *
 *   jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));
 *
 * One store for the whole test file; `resetInMemoryPluginData()` clears it.
 */
type Scope = 'global' | 'project' | 'scene' | 'track' | string;

const store = new Map<string, string>();
const k = (pluginId: string, projectId: string, scope: Scope, scopeId: string | null, key: string): string =>
  JSON.stringify([pluginId, projectId, scope, scopeId ?? '', key]);

export function resetInMemoryPluginData(): void {
  store.clear();
}

export class PluginDataService {
  constructor(private readonly pluginId: string, private readonly projectId: string) {}

  get<T = unknown>(scope: Scope, scopeId: string | null, key: string): T | null {
    const v = store.get(k(this.pluginId, this.projectId, scope, scopeId, key));
    return v === undefined ? null : (JSON.parse(v) as T);
  }

  set(scope: Scope, scopeId: string | null, key: string, value: unknown): void {
    store.set(k(this.pluginId, this.projectId, scope, scopeId, key), JSON.stringify(value));
  }

  delete(scope: Scope, scopeId: string | null, key: string): void {
    store.delete(k(this.pluginId, this.projectId, scope, scopeId, key));
  }

  getAll(scope: Scope, scopeId: string | null): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [sk, v] of store) {
      const [p, pr, s, si, key] = JSON.parse(sk) as string[];
      if (p === this.pluginId && pr === this.projectId && s === scope && si === (scopeId ?? '')) out[key] = JSON.parse(v);
    }
    return out;
  }

  rekeyTrackData(scope: Scope, scopeId: string | null, oldEngineId: string, newEngineId: string): number {
    if (oldEngineId === newEngineId) return 0;
    let n = 0;
    for (const [key, value] of Object.entries(this.getAll(scope, scopeId))) {
      if (key.startsWith(`track:${oldEngineId}:`)) {
        this.delete(scope, scopeId, key);
        this.set(scope, scopeId, `track:${newEngineId}:${key.slice(`track:${oldEngineId}:`.length)}`, value);
        n++;
      }
    }
    return n;
  }

  getAllRows(): never[] {
    return [];
  }

  static getAllForProject(_projectId: string): never[] {
    return [];
  }

  static importRows(): void {}
}
