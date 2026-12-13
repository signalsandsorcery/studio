import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
/**
 * S-135 — `sas status` (GET /api/v1/status): one line per service, each
 * `{ ok, …details }`, the shape the CLI prints (✓ / ✗ per service). It used to
 * 404 (no route). Every check is a cheap, non-blocking look — the engine is
 * PEEKED (never connected or spawned), the DB answers `SELECT 1` — and one
 * failing check never hides the others. Signed out is a normal state
 * (local only), not a failure.
 */

export interface ServiceStatus {
  ok: boolean;
  [detail: string]: unknown;
}
export type SystemStatus = Record<'api' | 'engine' | 'database' | 'auth' | 'project', ServiceStatus>;

export interface SystemStatusDeps {
  engineConnected: () => boolean;
  dbPing: () => boolean;
  signedIn: () => boolean;
  project: () => { id: string; name: string } | null;
  /**
   * S-487 (doc 12 §4): the open core project, or null. Optional so a legacy-only caller needs no change; with no core
   * project open the status is exactly the legacy one.
   */
  coreProject?: () => { id: string; name: string; mode: string; readOnly: boolean; seq: number | null } | null;
  /** S-487 (red team N3, doc 12 §4): the running engine's profile kind and, for the core, its `system.version`. */
  engineInfo?: () => { kind: string; version: string | null } | null;
}

const safely = <T>(read: () => T, fallback: T): T => {
  try {
    return read();
  } catch {
    return fallback;
  }
};

export function collectSystemStatus(deps: SystemStatusDeps): SystemStatus {
  const engine = safely(deps.engineConnected, false);
  const db = safely(deps.dbPing, false);
  const signedIn = safely(deps.signedIn, false);
  const project = safely(deps.project, null);
  const core = deps.coreProject ? safely(deps.coreProject, null) : null;
  if (core) {
    // Re-read N6: read only on a core project (legacy pays nothing).
    const info = deps.engineInfo ? safely(deps.engineInfo, null) : null;
    return {
      api: { ok: true },
      engine: { ok: engine, connected: engine, kind: 'core', ...(info?.version ? { coreVersion: info.version } : {}) },
      database: { ok: db },
      auth: { ok: true, signedIn },
      project: { ok: true, name: core.name, id: core.id, projectKind: 'core', mode: core.mode, readOnly: core.readOnly, seq: core.seq },
    };
  }
  return {
    api: { ok: true },
    // N3, partly: legacy stays byte for byte (api-server-status.test.ts pins it); the kind is named on core only.
    engine: { ok: engine, connected: engine },
    database: { ok: db },
    auth: { ok: true, signedIn },
    project: project ? { ok: true, name: project.name, id: project.id } : { ok: false, bound: 'none' },
  };
}

/** The production readings (lazy requires: main-process only). */
export function systemStatusDeps(): SystemStatusDeps {
  return {
    engineConnected: (): boolean => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { isSharedEngineConnected } = require('../../audio-engine/engine-client') as typeof import('../../audio-engine/engine-client');
      return isSharedEngineConnected();
    },
    dbPing: (): boolean => {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('system-status: the music DB rows');
    },
    signedIn: (): boolean => {
      if (process.env.CLERK_AUTH_TOKEN) return true;
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { hasToken } = require('../auth/token-storage') as typeof import('../auth/token-storage');
      return hasToken();
    },
    project: (): { id: string; name: string } | null => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { projectBindingService } = require('../../music-engine/services/project-binding-service') as typeof import('../../music-engine/services/project-binding-service');
      const p = projectBindingService.getCurrentProject();
      return p ? { id: p.id, name: p.name } : null;
    },
    engineInfo: (): { kind: string; version: string | null } | null => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { getAudioEngineManager } = require('./audio-engine-manager') as typeof import('./audio-engine-manager');
      const m = getAudioEngineManager();
      return { kind: m.getProfile().kind, version: m.getIdentity()?.version ?? null };
    },
    coreProject: (): { id: string; name: string; mode: string; readOnly: boolean; seq: number | null } | null => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { getCurrentCoreProject } = require('./core-project-state') as typeof import('./core-project-state');
      const c = getCurrentCoreProject();
      if (!c) return null;
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { activeCoreDocument } = require('./core-document-runtime') as typeof import('./core-document-runtime');
      return { id: c.id, name: c.name, mode: c.mode, readOnly: c.readOnly, seq: activeCoreDocument()?.doc.seq ?? null };
    },
  };
}
