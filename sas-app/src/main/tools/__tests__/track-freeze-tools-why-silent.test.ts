/**
 * S-262b — the agent learns WHY a freeze came out silent: an instrument that made no sound for its
 * notes → "check the patch", NOT retryable; a plugin that dropped out → retry once more.
 *
 * This pins `freezeFailure`, the job outcome the freeze tools' jobs answer with. The core freeze handlers
 * (core-freeze-handlers.ts, core-export-handlers.ts scene_freeze) share it; the legacy tool bodies that also drove it
 * refuse off a core project (the retired music DB, D-672).
 */
import { TrackFreezeError } from '../../services/track-freeze-service';
import { freezeFailure } from '../track-freeze-tools';

const PREFIX = 'Failed to freeze "ensemble-v3"';

it('the instrument made no sound → "check the patch", not retryable', () => {
  const out = freezeFailure(
    new TrackFreezeError('render_failed', 'Kontakt 8 on "ensemble-v3" made no sound for its notes. Is an instrument or patch loaded? Nothing was frozen.', {
      retryable: false,
      cause: 'no-sound',
    }),
    PREFIX,
  );
  expect(out.ok).toBe(false);
  expect(out.error).toContain('made no sound for its notes');
  expect(out.remediation).toMatchObject({ retryable: false, fix: expect.stringContaining('Do not retry') });
});

it('S-299: a plugin not ready (twice) → retryable, the same shape as a drop-out', () => {
  const out = freezeFailure(
    new TrackFreezeError('plugin_not_ready', "Replika didn't get ready in time for the freeze; try again.", { retryable: true, prepareUnconfirmed: ['Replika'] }),
    PREFIX,
  );
  expect(out.remediation).toMatchObject({ retryable: true });
  expect(out.remediation?.reason).toContain("didn't confirm it was ready");
  expect(String(out.error)).toContain("Replika didn't get ready in time for the freeze; try again.");
});

it('a plugin dropped out → retryable', () => {
  const out = freezeFailure(new TrackFreezeError('plugin_dropped_out', 'Kontakt 8 dropped out during the freeze; try again.', { retryable: true }), PREFIX);
  expect(out.remediation).toMatchObject({ retryable: true });
});
