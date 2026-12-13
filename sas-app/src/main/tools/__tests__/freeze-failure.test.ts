/**
 * `freezeFailure`: the job outcome the freeze tools answer with when the track freeze service refuses. The core freeze
 * handlers share it (core-freeze-handlers.ts: track_freeze / track_unfreeze; core-export-handlers.ts: scene_freeze), so
 * these remediations are what an agent reads on a core project. The legacy tool bodies that used to drive them refuse
 * off a core project (the retired music DB, D-672); the service's own refusals are pinned in its suites
 * (freeze-duplicate-sampler-refusal, unfreeze-duplicate-sampler-refusal, unfreeze-live-doubled-sampler-refusal).
 */
import type { Remediation } from '../../../shared/types/tool-result';
import { TrackFreezeError } from '../../services/track-freeze-service';
import { freezeFailure } from '../track-freeze-tools';

/** S-039 (D-026): the doubled-Sampler repair is the user's alone: no tool, CLI or MCP call is offered. */
function expectUserOnlyRepair(remediation: Remediation | undefined): void {
  expect(remediation).toBeDefined();
  expect(remediation!.category).toBe('validation_failed');
  expect(remediation!.retryable).toBe(false);
  expect(remediation!.reason).toMatch(/doubled Sampler/);
  expect(remediation!.fix).toMatch(/click Fix on the duplicate-Sampler repair card/);
  expect(remediation!.fix).toMatch(/only they can run that repair/);
  expect(remediation!.cli).toBeUndefined();
  expect(remediation!.mcp).toBeUndefined();
  expect(JSON.stringify(remediation)).not.toMatch(/sampler-repair:|sampler_repair|applySamplerRepair/);
}

const doubled = (details?: Record<string, unknown>): TrackFreezeError =>
  new TrackFreezeError('duplicate_sampler', '"drum-1" has a doubled Sampler (2 Samplers: #3154, #2870); nothing was changed.', details);

describe('a doubled Sampler (S-039, S-040, S-042)', () => {
  it('a freeze: the stem would bake it in; the user-only repair; the error keeps the prefix', () => {
    const out = freezeFailure(doubled(), 'Failed to freeze "drum-1"');
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/^Failed to freeze "drum-1": .*has a doubled Sampler/);
    expectUserOnlyRepair(out.remediation);
    expect(out.remediation!.reason).toMatch(/Freezing would bake the doubled sound into the stem, so nothing was changed\./);
    expect(out.remediation!.fix).toMatch(/Freeze again after they have/);
  });

  it('a forced re-render of a frozen track: the re-render wording, and the track stays frozen', () => {
    const out = freezeFailure(doubled({ trigger: 're-render' }), 'Failed to freeze "drum-1"');
    expectUserOnlyRepair(out.remediation);
    expect(out.remediation!.reason).toMatch(/Re-rendering would bake the doubled sound into the stem/);
    expect(out.remediation!.reason).toMatch(/the track stays frozen/);
    expect(out.remediation!.fix).toMatch(/Re-render again after they have/);
  });

  it.each([
    ['snapshot', /the freeze snapshot holds more Samplers than the freeze recorded/],
    ['chain', /the track's live chain holds more Samplers than it should/],
  ])('an unfreeze whose %s doubles it names that cause; the track stays frozen', (basis, cause) => {
    const out = freezeFailure(doubled({ trigger: 'unfreeze', basis }), 'Failed to unfreeze "drum-1"');
    expectUserOnlyRepair(out.remediation);
    expect(out.remediation!.reason).toMatch(/Unfreezing would restore the doubled sound/);
    expect(out.remediation!.reason).toMatch(cause);
    expect(out.remediation!.reason).toMatch(/the track stays frozen/);
    expect(out.remediation!.fix).toMatch(/Unfreeze again after they have/);
  });

  it('a scene batch (unfreeze, no basis) and a sound edit name neither cause', () => {
    for (const details of [{ trigger: 'unfreeze' }, { trigger: 'sound-edit' }]) {
      const out = freezeFailure(doubled(details), 'Scene unfreeze failed');
      expectUserOnlyRepair(out.remediation);
      expect(out.remediation!.reason).toMatch(/Unfreezing would restore the doubled sound, so nothing was changed/);
      expect(out.remediation!.reason).not.toMatch(/freeze snapshot holds|live chain holds/);
    }
  });
});

describe('the other refusals', () => {
  it('an un-stoppable deck: a retryable stop-playback remediation', () => {
    const out = freezeFailure(new TrackFreezeError('playback_active', 'Playback could not be stopped.'), 'Failed to freeze "Bass"');
    expect(out.remediation?.reason).toMatch(/[Ss]top playback/);
    expect(out.remediation?.retryable).toBe(true);
  });

  it('missing dependencies on an unfreeze: the message names them; not retryable', () => {
    const out = freezeFailure(
      new TrackFreezeError('missing_deps', 'Cannot unfreeze "Bass": Diva is not installed. Install it or rescan plugins.'),
      'Failed to unfreeze "Bass"',
    );
    expect(out.error).toMatch(/Diva/);
    expect(out.error).toMatch(/rescan|Install/i);
    expect(out.remediation).toMatchObject({ category: 'validation_failed', retryable: false });
  });

  it('a declined version-change confirm: approval_denied, never retried', () => {
    const out = freezeFailure(new TrackFreezeError('unfreeze_declined', 'The user declined.'), 'Failed to unfreeze "Bass"');
    expect(out.remediation).toMatchObject({ category: 'approval_denied', retryable: false });
  });

  it('a failed rollback: the user checks the track; not retried', () => {
    const out = freezeFailure(new TrackFreezeError('rollback_failed', 'Both failed.'), 'Failed to unfreeze "Bass"');
    expect(out.remediation).toMatchObject({ category: 'unknown', retryable: false });
  });

  it('any other error: the prefixed message and no remediation', () => {
    const out = freezeFailure(new Error('disk full'), 'Failed to freeze "Bass"');
    expect(out).toEqual({ ok: false, error: 'Failed to freeze "Bass": disk full' });
  });
});
