/**
 * S-135 — `sas status` (GET /api/v1/status) used to 404. The status is one
 * `{ ok, …details }` per service, each read cheaply and on its own: a failing
 * check marks only its own line, and signed out is a normal state.
 */
import { describe, it, expect } from '@jest/globals';

import { collectSystemStatus, type SystemStatusDeps } from '../system-status';

const up: SystemStatusDeps = {
  engineConnected: () => true,
  dbPing: () => true,
  signedIn: () => true,
  project: () => ({ id: 'p1', name: 'boomfap' }),
};

describe('collectSystemStatus (S-135)', () => {
  it('everything up: every service ok, with its details', () => {
    expect(collectSystemStatus(up)).toEqual({
      api: { ok: true },
      engine: { ok: true, connected: true },
      database: { ok: true },
      auth: { ok: true, signedIn: true },
      project: { ok: true, name: 'boomfap', id: 'p1' },
    });
  });

  it('the engine down: only its line fails', () => {
    const s = collectSystemStatus({ ...up, engineConnected: () => false });
    expect(s.engine).toEqual({ ok: false, connected: false });
    expect(s.database.ok).toBe(true);
  });

  it('a check that throws is a failed line, never a failed status', () => {
    const s = collectSystemStatus({
      ...up,
      dbPing: () => {
        throw new Error('getDatabase() called but db is null!');
      },
      project: () => {
        throw new Error('binding not ready');
      },
    });
    expect(s.database.ok).toBe(false);
    expect(s.project).toEqual({ ok: false, bound: 'none' });
    expect(s.engine.ok).toBe(true);
  });

  it('signed out is a normal state (local only): auth ok, signedIn false', () => {
    expect(collectSystemStatus({ ...up, signedIn: () => false }).auth).toEqual({ ok: true, signedIn: false });
  });
});
