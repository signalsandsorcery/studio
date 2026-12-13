/**
 * S-472 (doc 12 §3.1 H5): the new engine core's typed refusals that already have an agent category map
 * by code in engineFailureRemediation. The legacy engine never sends them, so every legacy mapping
 * (S-468 H4) is unchanged; those cases are pinned here too.
 */
import { describe, it, expect } from '@jest/globals';
import { engineFailureRemediation } from '../next-steps-engine';

describe('engineFailureRemediation: core typed codes (S-472 H5)', () => {
  it('SEQ_CONFLICT → concurrent_mutation_rejected, retryable after a re-read', () => {
    const r = engineFailureRemediation({ ok: false, error: 'seq 41 is behind 42', errorCode: 'SEQ_CONFLICT' });
    expect(r.category).toBe('concurrent_mutation_rejected');
    expect(r.retryable).toBe(true);
    expect(r.reason).toContain('seq 41');
    expect(r.fix).toMatch(/re-read/i);
  });

  it('INVALID_PARAMS → validation_failed, never retryable (even if the engine flag says otherwise)', () => {
    const r = engineFailureRemediation({ ok: false, error: '/trackId: expected string', errorCode: 'INVALID_PARAMS', retryable: true });
    expect(r.category).toBe('validation_failed');
    expect(r.retryable).toBe(false);
    expect(r.reason).toContain('/trackId');
  });

  it('NO_PROJECT → no_project_bound', () => {
    const r = engineFailureRemediation({ ok: false, error: 'no project open', errorCode: 'NO_PROJECT' });
    expect(r.category).toBe('no_project_bound');
  });

  it('a caller reason still wins for the new codes', () => {
    const r = engineFailureRemediation({ ok: false, errorCode: 'SEQ_CONFLICT' }, { reason: 'The mix changed first.' });
    expect(r.reason).toBe('The mix changed first.');
  });

  it('legacy mappings are unchanged', () => {
    expect(engineFailureRemediation({ ok: false, errorCode: 'METHOD_NOT_FOUND' }).category).toBe('engine_feature_unavailable');
    expect(engineFailureRemediation({ ok: false, errorCode: 'RPC_TIMEOUT' }).retryable).toBe(false);
    expect(engineFailureRemediation({ ok: false, error: 'Not connected' })).toMatchObject({ category: 'engine_unreachable', retryable: true });
    expect(engineFailureRemediation({ ok: false, errorCode: 'ENGINE_BUSY_PLUGIN_LOADING' }).retryable).toBe(true);
  });
});
