/**
 * The user's feedback targets, in timeline order: SECTION, SEAM, SECTION, …
 *
 * A seam is "the transition from one section to the next" — the gateway's own
 * unit of feedback (`seam_01 … seam_{S-1}`, see routes/arranger.py
 * `_draft_seam_ids`). Seams exist between EVERY adjacent section pair whether
 * or not a blend block renders one, so the list is derived from the SECTION
 * order, never from the presence of blend audio.
 *
 * This is why the row is built here instead of straight from `computeBlockSpans`:
 * a blend block is an audio object, a seam is a feedback object, and the two
 * do not correspond 1:1. Selecting "A1→A2" must be possible on its own — the
 * old UI hid seams behind a popover hanging off the preceding section, so
 * rating a transition meant first landing on one of its neighbours.
 *
 * A desktop draft's pickup bars (S-385: a leading `pickup` block) are neither:
 * the brain never rerolls or duels them, they run straight on into the first
 * section, and counting them would renumber every seam when they're added or
 * removed. So they are no target, and seams are numbered over the sections
 * only (the gateway's `seam_ids_for` skips them too).
 */
import { isPickupBlock, type ArrangementContract, type BlockSpan } from '@signalsandsorcery/arranger-contract';

export type FeedbackTargetKind = 'section' | 'seam';

/**
 * A musical handoff lives in three places at once: the outgoing section's
 * edge bars (fades, fills), the blend block if one renders, and the incoming
 * section's first bar (arrival hits). A seam target therefore spans all
 * three, split into ZONES the user can aim at individually — "the end of A2
 * faded to silence" is feedback about the tail zone, not about A2 as a whole
 * and not about the (possibly zero-width) cut itself.
 */
export type SeamZoneKind = 'tail' | 'blend' | 'head';

export interface SeamZone {
  zone: SeamZoneKind;
  /**
   * What this zone posts as: `seam_NN:tail` / `seam_NN:head` for the edges,
   * the plain `seam_NN` for the blend — the blend IS the seam's original
   * meaning, so it keeps the original id.
   */
  id: string;
  /** "end of A2" | the seam label | "start of A3". */
  label: string;
  startSec: number;
  endSec: number;
}

export interface FeedbackTarget {
  /** `block_id` for sections; the synthetic `seam_NN` id for seams. */
  id: string;
  kind: FeedbackTargetKind;
  /** "A1 · DROP" for sections, "A1→A2" for seams. */
  label: string;
  /**
   * Where the target begins on the timeline. For seams this is the whole
   * handoff window (tail + blend + head), not just the blend.
   */
  startSec: number;
  endSec: number;
  /** Where clicking it should drop the playhead (seams lead in — see below). */
  seekSec: number;
  lengthBars: number | null;
  /** Seams only: the two scenes bridged, for the desktop compose handoff. */
  fromSceneId?: string;
  toSceneId?: string;
  /** Seams only: the neighbouring section labels, so the aim can name both. */
  fromLabel?: string;
  toLabel?: string;
  /** Seams only: true when a blend block actually renders audio here. */
  hasBlend: boolean;
  /**
   * Seams only: the blend span itself — the seam's pre-zones meaning. The
   * now-playing chip attributes by THIS window, not the widened one, so the
   * chip never claims "A2→A3" while the playhead is still two bars inside A2.
   */
  coreStartSec?: number;
  coreEndSec?: number;
  /** Seams only: tail / blend / head, in timeline order. */
  zones?: SeamZone[];
}

/**
 * Lead-in when seeking to a seam. A transition is judged by how it ARRIVES,
 * so the playhead lands a couple of seconds before the boundary rather than
 * on it — otherwise a 2-bar blend is over before the ear has oriented.
 */
export const SEAM_LEAD_IN_SEC = 2;

/**
 * How much of each neighbour a seam's handoff window claims. Tail bars cover
 * where outgoing fades and final-bar fills live; the head bar covers arrival
 * hits. Clamped to half the section so a tiny section is never swallowed
 * whole by its own boundary.
 */
export const SEAM_TAIL_BARS = 2;
export const SEAM_HEAD_BARS = 1;

/** LOCK is section-only — the gateway 422s a lock/unlock verdict on a seam. */
export function targetAcceptsLock(target: FeedbackTarget | null): boolean {
  return target?.kind === 'section';
}

export function seamIdForOrdinal(ordinal: number): string {
  return `seam_${String(ordinal).padStart(2, '0')}`;
}

/**
 * The id grammar shared with the gateway (`remix_service.seam_subtarget_ids_for`):
 * `seam_NN` plus the `:tail` / `:head` sub-targets. Anything else is a
 * section block id and parses as itself with no zone.
 */
const SEAM_ID_RE = /^(seam_\d{2})(?::(tail|head))?$/;

export function subTargetId(seamId: string, zone: 'tail' | 'head'): string {
  return `${seamId}:${zone}`;
}

export function parseTargetId(id: string): { baseId: string; zone: 'tail' | 'head' | null } {
  const match = SEAM_ID_RE.exec(id);
  if (!match) return { baseId: id, zone: null };
  return { baseId: match[1], zone: (match[2] as 'tail' | 'head' | undefined) ?? null };
}

/**
 * Seconds a zone of `bars` bars claims from a section span, clamped to half
 * the section (`floor(lengthBars / 2)`) so short sections keep a body. A
 * span without bar info contributes no zone at all.
 */
function zoneSeconds(span: BlockSpan, bars: number): number {
  const lengthBars = span.lengthBars ?? 0;
  if (lengthBars <= 0) return 0;
  const zoneBars = Math.min(bars, Math.floor(lengthBars / 2));
  return (zoneBars / lengthBars) * (span.endSec - span.startSec);
}

/**
 * Interleave the section spans with their seams. `spans` must come from
 * `computeBlockSpans(contract)` so the seconds agree with the audio exactly.
 */
export function buildFeedbackTargets(
  contract: ArrangementContract | undefined,
  spans: BlockSpan[]
): FeedbackTarget[] {
  if (!contract || spans.length === 0) return [];

  const blockById = new Map(contract.blocks.map((block) => [block.block_id, block]));
  const sections: Array<{ span: BlockSpan; handle: string | undefined; sceneId: string }> = [];
  for (const span of spans) {
    if (span.kind !== 'section') continue;
    const block = blockById.get(span.blockId);
    if (!block || block.kind !== 'section' || isPickupBlock(block)) continue;
    sections.push({ span, handle: block.section_handle, sceneId: block.scene_id });
  }
  if (sections.length === 0) return [];

  // Blend spans keyed by the section they follow, so a seam can adopt the
  // real audio window when one exists.
  const blendAfterSection = new Map<number, BlockSpan>();
  for (let i = 0; i < sections.length - 1; i++) {
    const gapStart = sections[i].span.endSec;
    const gapEnd = sections[i + 1].span.startSec;
    if (gapEnd <= gapStart) continue;
    const blend = spans.find(
      (span) => span.kind === 'blend' && span.startSec >= gapStart && span.endSec <= gapEnd + 1e-6
    );
    if (blend) blendAfterSection.set(i, blend);
  }

  const targets: FeedbackTarget[] = [];
  sections.forEach((section, index) => {
    targets.push({
      id: section.span.blockId,
      kind: 'section',
      label: section.span.label,
      startSec: section.span.startSec,
      endSec: section.span.endSec,
      seekSec: section.span.startSec,
      lengthBars: section.span.lengthBars,
      hasBlend: false,
    });

    if (index >= sections.length - 1) return;
    const next = sections[index + 1];
    const blend = blendAfterSection.get(index);
    const blendBlock = blend ? blockById.get(blend.blockId) : undefined;
    const seamId = seamIdForOrdinal(index + 1);
    const seamLabel =
      blendBlock && blendBlock.kind === 'blend' && blendBlock.seam_label
        ? blendBlock.seam_label
        : `${section.handle ?? section.span.label}→${next.handle ?? next.span.label}`;

    // The blend span is the seam's core — zero-width for a same-scene hard
    // cut, which is precisely the case where the edges carry ALL the audio
    // the user is reacting to (fade-outs live in the tail, arrival hits in
    // the head; the cut itself is silent).
    const coreStartSec = blend ? blend.startSec : section.span.endSec;
    const coreEndSec = blend ? blend.endSec : next.span.startSec;

    // Zone widths, proportional to each neighbour's own span so no tempo
    // math is needed: bars/lengthBars of a section's seconds IS that many
    // bars of it.
    const tailSec = zoneSeconds(section.span, SEAM_TAIL_BARS);
    const headSec = zoneSeconds(next.span, SEAM_HEAD_BARS);
    const startSec = section.span.endSec - tailSec;
    const endSec = next.span.startSec + headSec;

    const zones: SeamZone[] = [];
    if (tailSec > 0) {
      zones.push({
        zone: 'tail',
        id: subTargetId(seamId, 'tail'),
        label: `end of ${section.handle ?? section.span.label}`,
        startSec,
        endSec: section.span.endSec,
      });
    }
    zones.push({
      zone: 'blend',
      id: seamId,
      label: seamLabel,
      startSec: coreStartSec,
      endSec: coreEndSec,
    });
    if (headSec > 0) {
      zones.push({
        zone: 'head',
        id: subTargetId(seamId, 'head'),
        label: `start of ${next.handle ?? next.span.label}`,
        startSec: next.span.startSec,
        endSec,
      });
    }

    targets.push({
      id: seamId,
      kind: 'seam',
      label: seamLabel,
      startSec,
      endSec,
      seekSec: Math.max(0, startSec - SEAM_LEAD_IN_SEC),
      lengthBars: blend ? blend.lengthBars : null,
      fromSceneId: section.sceneId,
      toSceneId: next.sceneId,
      fromLabel: section.span.label,
      toLabel: next.span.label,
      hasBlend: blend !== undefined,
      coreStartSec,
      coreEndSec,
      zones,
    });
  });

  return targets;
}

/**
 * The target the playhead is inside — the "now playing" marker, which is
 * deliberately SEPARATE from what the user has selected for feedback.
 * Seams win over their neighbours inside their CORE (blend) window so a
 * playing blend reads as the transition, not as the section it bleeds into —
 * but only the core: the widened handoff window overlaps its neighbours'
 * bodies by design, and the chip must keep saying "A2" through A2's tail.
 */
export function targetAtTime(targets: FeedbackTarget[], sec: number): FeedbackTarget | null {
  const seam = targets.find(
    (target) =>
      target.kind === 'seam' &&
      sec >= (target.coreStartSec ?? target.startSec) &&
      sec < (target.coreEndSec ?? target.endSec)
  );
  if (seam) return seam;
  return (
    targets.find(
      (target) => target.kind === 'section' && sec >= target.startSec && sec < target.endSec
    ) ?? null
  );
}
