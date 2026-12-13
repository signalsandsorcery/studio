/**
 * Copy for inherited feedback: what a child mix kept from its parent's
 * ratings and what it had to drop (gateway `GET /feedback` → `carry`).
 *
 * A child mix (remix, edit, or a refresh onto a re-pushed project) inherits
 * a verdict only when the section's layers are byte-identical to the ones
 * that were rated; a re-rendered layer, a vanished section, or a 👎 that was
 * already acted on drops it. The panel says so in one line, so "where did
 * my lock go?" has an answer — the same job the freshness banner does for
 * "which layers changed?".
 */

export type CarryDropReason = 'audio_changed' | 'block_gone' | 'consumed' | 'recipe_changed';

export interface CarryDrop {
  target: string;
  label: string;
  reason: CarryDropReason;
  changed_layers: string[];
}

export interface FeedbackCarry {
  parent_draft_id: string;
  /** Verdict targets that carried onto this mix. */
  carried: number;
  /** True while the child has not rendered yet — nothing carried so far. */
  pending: boolean;
  dropped: CarryDrop[];
}

const MAX_NAMED = 3;

function describeDrop(drop: CarryDrop): string {
  switch (drop.reason) {
    case 'audio_changed': {
      const layers = drop.changed_layers.slice(0, MAX_NAMED).join(', ');
      const more = drop.changed_layers.length > MAX_NAMED ? '…' : '';
      return layers.length > 0 ? `${drop.label}: ${layers}${more} changed` : `${drop.label}: layers changed`;
    }
    case 'block_gone':
      return `${drop.label}: no longer in the mix`;
    case 'consumed':
      return `${drop.label}: already acted on`;
    case 'recipe_changed':
      return `${drop.label}: the remix changed it, so the 👍 did not follow`;
    default:
      return drop.label;
  }
}

/**
 * One line, or null when there is nothing to say (root mix, still
 * rendering, or a parent that was never rated).
 */
export function carrySummary(carry: FeedbackCarry | null | undefined): string | null {
  if (!carry || carry.pending) return null;
  const dropped = carry.dropped.length;
  if (carry.carried === 0 && dropped === 0) return null;
  const parts: string[] = [];
  if (carry.carried > 0) {
    parts.push(
      `${carry.carried} rating${carry.carried === 1 ? '' : 's'} carried from the previous version`
    );
  }
  if (dropped > 0) {
    const named = carry.dropped.slice(0, MAX_NAMED).map(describeDrop).join(', ');
    const more = dropped > MAX_NAMED ? '…' : '';
    parts.push(`${dropped} dropped (${named}${more})`);
  }
  return parts.join(' · ');
}
