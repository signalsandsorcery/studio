/**
 * S-157 — the ❄ freeze toggle (scene tabs and the project "Freeze ALL"), one rule for both.
 *
 * Steve (D-067): "if the number of tracks is less then the total, clicking the freeze, freeze the
 * remaining tracks. If all tracks are frozen ex. 10/10 then clicking the freeze icon unfreezes all".
 *   - n < m: freeze the remaining tracks;
 *   - m / m: unfreeze all;
 *   - a batch that is running: the button says what it is doing ("Freezing 3/10…") and a click
 *     does nothing — never the reversed operation;
 *   - a track that cannot freeze must not trap the button at n < m: when a "freeze the rest" pass
 *     ended with refusals, the tracks still live are exactly the ones that refused, so the scope
 *     is STUCK and the next click unfreezes all instead (S-158: any refusal, not only a pass that
 *     froze nothing). The button SAYS so on its face — "Unfreeze all (1 track can't freeze)" —
 *     and the partial toast offers the same "Unfreeze all" (requestUnfreezeAll).
 *
 * The batch direction and the stuck flags live in this module (not in React state), so the scene
 * navigator and LoopWorkstation read the same truth without new hooks. Every batch ends with a
 * state update in its caller (the counts refresh), which re-renders the readers.
 */

export interface FreezeCounts {
  frozen: number;
  freezable: number;
}

export type FreezeDirection = 'freeze' | 'unfreeze';

/** The project-wide scope key ("Freeze ALL"); scenes use their DB id. */
export const ALL_SCENES = '*';

const running = new Map<string, FreezeDirection>();
/**
 * Stuck scopes → how many tracks the last freeze pass could not freeze, and the scope's freezable
 * count then: once tracks are added or removed the scope is a different set, so "stuck" no longer
 * applies and n<m means "freeze the rest" again.
 */
const stuck = new Map<string, { failed: number; freezable: number | null }>();

/** A batch for this scope starts (call before the busy state is set). */
export function beginFreezeBatch(scope: string, direction: FreezeDirection): void {
  running.set(scope, direction);
}

/**
 * The batch for this scope ended. `done` / `failed` = how many tracks it changed / that refused.
 * A "freeze the rest" pass with refusals marks the scope stuck (S-158); a clean freeze pass or any
 * unfreeze clears it.
 */
export function endFreezeBatch(
  scope: string,
  outcome: { direction: FreezeDirection; done: number; failed: number },
  freezable: number | null = null
): void {
  running.delete(scope);
  if (outcome.direction === 'freeze' && outcome.failed > 0) stuck.set(scope, { failed: outcome.failed, freezable });
  else stuck.delete(scope);
}

/** The direction of the batch running for this scope, or null. */
export function freezeBatchDirection(scope: string): FreezeDirection | null {
  return running.get(scope) ?? null;
}

/** Is the scope stuck — for these counts (a scope whose freezable count changed is not)? */
export function isFreezeStuck(scope: string, counts?: FreezeCounts): boolean {
  const entry = stuck.get(scope);
  if (!entry) return false;
  return !counts || entry.freezable === null || entry.freezable === counts.freezable;
}

/** How many tracks the scope's last freeze pass could not freeze (0 = not stuck). */
export function freezeStuckCount(scope: string): number {
  return stuck.get(scope)?.failed ?? 0;
}

/** "Unfreeze all (1 track can't freeze)" — the stuck button's face and the toast's offer. */
export function stuckUnfreezeLabel(count: number): string {
  return `Unfreeze all (${count} track${count === 1 ? '' : 's'} can't freeze)`;
}

/**
 * S-158: the partial toast's "Unfreeze all" action runs the LATEST handler (fresh state, the busy
 * guards included) — LoopWorkstation re-registers it every render. Scope = a scene id or ALL_SCENES.
 */
type ScopeUnfreezer = (scope: string) => void;
let unfreezer: ScopeUnfreezer | null = null;

export function setScopeUnfreezer(fn: ScopeUnfreezer | null): void {
  unfreezer = fn;
}

export function requestUnfreezeAll(scope: string): void {
  unfreezer?.(scope);
}

/** Tests: forget everything. */
export function resetFreezeToggleForTests(): void {
  running.clear();
  stuck.clear();
  unfreezer = null;
}

/** What a click does now: unfreeze all when everything is frozen (or a freeze pass is stuck); else freeze the rest. Null = no control. */
export function freezeToggleIntent(counts: FreezeCounts | undefined, scope: string): FreezeDirection | null {
  if (!counts || !Number.isFinite(counts.freezable) || counts.freezable <= 0) return null;
  const frozen = Number.isFinite(counts.frozen) ? counts.frozen : 0;
  if (frozen >= counts.freezable) return 'unfreeze';
  if (isFreezeStuck(scope, { frozen, freezable: counts.freezable }) && frozen > 0) return 'unfreeze';
  return 'freeze';
}

export interface FreezeToggleView {
  /** What a click does now; null while a batch runs (a click is a no-op). */
  intent: FreezeDirection | null;
  disabled: boolean;
  /** The busy label ("Freezing 3/10…"), or null when idle. */
  busyLabel: string | null;
  /** S-158: the VISIBLE text when stuck ("Unfreeze all (1 track can't freeze)"), else null. */
  stuckLabel: string | null;
  title: string;
}

/**
 * The button's view. `busyHere` = this scope's batch runs; `busyElsewhere` = another batch runs
 * (a click here would be ignored, so the button says so and is disabled).
 */
export function freezeToggleView(
  counts: FreezeCounts,
  scope: string,
  name: string,
  busy: { here: boolean; elsewhere: boolean }
): FreezeToggleView {
  const safeFrozen = Number.isFinite(counts?.frozen) ? counts.frozen : 0;
  const safeFreezable = Number.isFinite(counts?.freezable) ? counts.freezable : 0;
  const safeCounts: FreezeCounts = { frozen: safeFrozen, freezable: safeFreezable };
  const tally = `${safeFrozen}/${safeFreezable}`;
  if (busy.here) {
    const verb = freezeBatchDirection(scope) === 'unfreeze' ? 'Unfreezing' : 'Freezing';
    const label = `${verb} ${tally}…`;
    return { intent: null, disabled: true, busyLabel: label, stuckLabel: null, title: `${label} — wait for it to finish` };
  }
  if (busy.elsewhere) {
    return { intent: null, disabled: true, busyLabel: null, stuckLabel: null, title: `Another freeze is running — ${name}: ${tally} frozen` };
  }
  const intent = freezeToggleIntent(safeCounts, scope);
  const stuckLabel = intent === 'unfreeze' && safeFrozen < safeFreezable ? stuckUnfreezeLabel(freezeStuckCount(scope)) : null;
  const title =
    intent === 'unfreeze'
      ? stuckLabel
        ? `${stuckLabel} — ${name}: ${tally} frozen; the other tracks could not be frozen (see the last freeze message)`
        : `Unfreeze ${name} (${tally} frozen)`
      : `Freeze the remaining tracks in ${name} (${tally} frozen)`;
  return { intent, disabled: false, busyLabel: null, stuckLabel, title };
}

/**
 * S-158: offer "Unfreeze all" on a freeze pass's partial toast when the scope is now stuck and
 * something in it is frozen (otherwise there is nothing to unfreeze).
 */
export function offersUnfreezeAll(scope: string, frozenAfter: number): boolean {
  return isFreezeStuck(scope) && frozenAfter > 0;
}
