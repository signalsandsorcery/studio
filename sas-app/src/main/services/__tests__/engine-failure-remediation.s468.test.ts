/**
 * S-468 H4: one mapping from a failed engine call to the agent's remediation.
 * A permanent METHOD_NOT_FOUND / NOT_AVAILABLE ("this engine build does not serve
 * the method") must never be advertised as retryable; an RPC_TIMEOUT may have
 * applied (verify, don't blindly re-issue); a transport fault is retryable.
 */
import { describe, it, expect } from '@jest/globals';
import { engineFailureRemediation, mkRemediation } from '../next-steps-engine';
import { REMEDIATION_STRINGS } from '../remediation-strings';

describe('engineFailureRemediation (S-468 H4)', () => {
  it('METHOD_NOT_FOUND → engine_feature_unavailable, not retryable', () => {
    const r = engineFailureRemediation({ ok: false, error: 'Method not found: audio.setInputGain', errorCode: 'METHOD_NOT_FOUND' });
    expect(r.category).toBe('engine_feature_unavailable');
    expect(r.retryable).toBe(false);
    expect(r.reason).toContain('audio.setInputGain');
  });

  it('NOT_AVAILABLE (an early answer) → engine_feature_unavailable, not retryable', () => {
    const r = engineFailureRemediation({ ok: false, error: 'not available yet', errorCode: 'NOT_AVAILABLE' });
    expect(r.category).toBe('engine_feature_unavailable');
    expect(r.retryable).toBe(false);
  });

  it('RPC_TIMEOUT → engine_unreachable, not blindly retryable, says verify first', () => {
    const r = engineFailureRemediation({ ok: false, error: 'timed out', errorCode: 'RPC_TIMEOUT' });
    expect(r.category).toBe('engine_unreachable');
    expect(r.retryable).toBe(false);
    expect(r.fix).toMatch(/may (already )?have (been )?applied/i);
    expect(r.fix).toMatch(/verify|check/i);
  });

  it('a transport fault (no errorCode) → engine_unreachable, retryable', () => {
    const r = engineFailureRemediation({ ok: false, error: 'Not connected' });
    expect(r.category).toBe('engine_unreachable');
    expect(r.retryable).toBe(true);
  });

  it('a thrown Error with no code is a transport fault; one carrying errorCode is classified by it', () => {
    expect(engineFailureRemediation(new Error('socket hang up')).retryable).toBe(true);
    const timeout = Object.assign(new Error('RPC timeout'), { errorCode: 'RPC_TIMEOUT' });
    expect(engineFailureRemediation(timeout).retryable).toBe(false);
    const mnf = Object.assign(new Error('nope'), { errorCode: 'METHOD_NOT_FOUND' });
    expect(engineFailureRemediation(mnf).category).toBe('engine_feature_unavailable');
  });

  it('the engine’s own retryable:false wins for another typed code', () => {
    const r = engineFailureRemediation({ ok: false, error: 'bad', errorCode: 'INTERNAL_ERROR', retryable: false });
    expect(r.category).toBe('engine_unreachable');
    expect(r.retryable).toBe(false);
  });

  it('a busy refusal stays retryable', () => {
    const r = engineFailureRemediation({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY_PLUGIN_LOADING' });
    expect(r.retryable).toBe(true);
  });

  it('a caller reason is kept; a caller fix applies only to the retryable transport case', () => {
    const t = engineFailureRemediation({ ok: false, error: 'x' }, { reason: 'Could not read the rack.', fix: 'Start the engine.' });
    expect(t.reason).toBe('Could not read the rack.');
    expect(t.fix).toBe('Start the engine.');
    const m = engineFailureRemediation({ ok: false, error: 'x', errorCode: 'METHOD_NOT_FOUND' }, { reason: 'R', fix: 'Start the engine.' });
    expect(m.reason).toBe('R');
    expect(m.fix).not.toBe('Start the engine.');
  });

  it('the new category has canonical strings', () => {
    expect(REMEDIATION_STRINGS.engine_feature_unavailable.reason).toBeTruthy();
    expect(mkRemediation('engine_feature_unavailable').fix).toBeTruthy();
  });
});
