/**
 * S-222 (D-094): Surge XT's install state moves only on an install / uninstall — the in-app ones
 * report themselves; a manual one happens outside the app. So the renderer asks again when the
 * window comes back into focus (at most every 2 minutes), not on a 30 s timer.
 */
import { SURGE_FOCUS_RECHECK_MS, surgeFocusRecheck } from '../ConnectionContext';

it('asks on a focus at most every 2 minutes (the mount already asked)', () => {
  let clock = 1_000;
  const ask = jest.fn();
  const onFocus = surgeFocusRecheck(ask, SURGE_FOCUS_RECHECK_MS, () => clock);
  onFocus(); // right after mount: the mount's own ask is fresh
  expect(ask).not.toHaveBeenCalled();
  clock += SURGE_FOCUS_RECHECK_MS;
  onFocus();
  expect(ask).toHaveBeenCalledTimes(1);
  clock += 30_000;
  onFocus(); // focus flapping between windows: no repeat
  expect(ask).toHaveBeenCalledTimes(1);
  clock += SURGE_FOCUS_RECHECK_MS;
  onFocus();
  expect(ask).toHaveBeenCalledTimes(2);
});
