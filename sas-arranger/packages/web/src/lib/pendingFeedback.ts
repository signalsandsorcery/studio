/**
 * Staged feedback: what the user has said about this mix but not yet sent.
 *
 * The old bar fired every tap straight at the gateway, so there was no answer
 * to "what have I told it so far?" — the only trace was a 1.8s flash. Feedback
 * now accumulates here, the panel renders the list, and ONE submit ships it.
 *
 * Storage-backed (localStorage in the app, any Storage-shaped stub in tests)
 * and keyed per draft, so switching mixes never mixes up what was said about
 * which. Mirrors `outbox.ts`: the outbox is the offline transport for verdicts
 * already committed; this is the editable staging area in front of it.
 */

export type PendingVerdict = 'good' | 'bad' | 'lock' | 'unlock';

export interface PendingItem {
  targetId: string;
  /** Snapshot of the target's label so the list reads right without the contract. */
  label: string;
  kind: 'section' | 'seam';
  /**
   * Seam zone this item narrows to ('seam_02:tail' → 'tail'), display only —
   * the targetId already carries it on the wire. Absent for sections and
   * whole-handoff seam items.
   */
  zone?: 'tail' | 'head';
  verdict?: PendingVerdict;
  note?: string;
  /** Playhead-independent: where the target starts, for tap_time_seconds. */
  atSec?: number;
}

const KEY = 'arranger-pending-feedback-v1';

/** Gateway limit: `FeedbackRequest.events` is max 64 per POST. */
export const MAX_EVENTS_PER_SUBMIT = 64;
/**
 * Gateway limit: `EditDraftRequest.instruction` is 3..2000 chars. Raising
 * this alone does nothing — `app/routes/arranger.py` is the authority and
 * 422s anything longer. The two ship together (the SPA is bundled into the
 * gateway by `npm run bundle:gateway`), so they cannot drift in production.
 */
export const INSTRUCTION_MAX_CHARS = 2000;

type Bag = Record<string, PendingItem[]>;

function read(storage: Storage): Bag {
  try {
    const raw = storage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Bag) : {};
  } catch {
    return {};
  }
}

function write(storage: Storage, bag: Bag): void {
  storage.setItem(KEY, JSON.stringify(bag));
}

/** An item with neither a verdict nor a note is not feedback — drop it. */
function isEmpty(item: PendingItem): boolean {
  return item.verdict === undefined && (item.note ?? '').trim().length === 0;
}

/** The identity half of a PendingItem — what setVerdict/setNote snapshot. */
export interface PendingTargetRef {
  targetId: string;
  label: string;
  kind: 'section' | 'seam';
  zone?: 'tail' | 'head';
  atSec?: number;
}

export interface PendingFeedbackStore {
  list(draftId: string): PendingItem[];
  get(draftId: string, targetId: string): PendingItem | undefined;
  /** Toggle semantics: setting the verdict already staged clears it. */
  setVerdict(draftId: string, target: PendingTargetRef, verdict: PendingVerdict): void;
  setNote(draftId: string, target: PendingTargetRef, note: string): void;
  remove(draftId: string, targetId: string): void;
  clear(draftId: string): void;
}

export function createPendingFeedback(storage: Storage): PendingFeedbackStore {
  const mutate = (
    draftId: string,
    targetId: string,
    apply: (item: PendingItem) => PendingItem
  ): void => {
    const bag = read(storage);
    const items = bag[draftId] ?? [];
    const index = items.findIndex((item) => item.targetId === targetId);
    const base: PendingItem =
      index >= 0 ? items[index] : { targetId, label: targetId, kind: 'section' };
    const next = apply(base);
    if (isEmpty(next)) {
      if (index >= 0) items.splice(index, 1);
    } else if (index >= 0) {
      items[index] = next;
    } else {
      items.push(next);
    }
    if (items.length > 0) bag[draftId] = items;
    else delete bag[draftId];
    write(storage, bag);
  };

  return {
    list(draftId) {
      return read(storage)[draftId] ?? [];
    },
    get(draftId, targetId) {
      return (read(storage)[draftId] ?? []).find((item) => item.targetId === targetId);
    },
    setVerdict(draftId, target, verdict) {
      mutate(draftId, target.targetId, (item) => ({
        ...item,
        label: target.label,
        kind: target.kind,
        zone: target.zone,
        atSec: target.atSec,
        verdict: item.verdict === verdict ? undefined : verdict,
      }));
    },
    setNote(draftId, target, note) {
      mutate(draftId, target.targetId, (item) => ({
        ...item,
        label: target.label,
        kind: target.kind,
        zone: target.zone,
        atSec: target.atSec,
        note: note.trim().length > 0 ? note : undefined,
      }));
    },
    remove(draftId, targetId) {
      const bag = read(storage);
      const items = (bag[draftId] ?? []).filter((item) => item.targetId !== targetId);
      if (items.length > 0) bag[draftId] = items;
      else delete bag[draftId];
      write(storage, bag);
    },
    clear(draftId) {
      const bag = read(storage);
      delete bag[draftId];
      write(storage, bag);
    },
  };
}

/**
 * The note already typed about `targetId`, or '' — what the note box shows
 * when a target takes focus.
 *
 * Notes are CACHED PER TARGET, not per session: writing about A1, wandering
 * off to audition the A1→A2 transition, and coming back must find the A1
 * note exactly as typed. The staging store is what makes that true (it
 * outlives selection, and localStorage outlives the page); this is the read
 * side of it, kept here so the rule is testable without a DOM.
 */
export function cachedNote(items: PendingItem[], targetId: string | null): string {
  if (!targetId) return '';
  return items.find((item) => item.targetId === targetId)?.note ?? '';
}

/** How a verdict reads inside the composed instruction: glyph + plain word. */
export const VERDICT_PHRASE: Record<PendingVerdict, string> = {
  good: '👍 good',
  bad: '👎 bad',
  lock: '🔒 keep as-is',
  unlock: '🔓 no longer kept',
};

const ITEM_SEPARATOR = ' · ';

/** One item as LABEL [THUMBS]: TEXT — either half may be absent. */
function describeItem(item: PendingItem): string {
  const note = (item.note ?? '').trim();
  const verdict = item.verdict ? ` [${VERDICT_PHRASE[item.verdict]}]` : '';
  return note.length > 0 ? `${item.label}${verdict}: ${note}` : `${item.label}${verdict}`;
}

/**
 * Feedback becomes ONE verbal edit instruction, addressed by section handle
 * and carrying the rating that goes with it —
 * "A1→A2 [👎 bad]: too abrupt · B1 [👍 good]: bring the pads in later".
 * Handles are the arranger's addressing scheme everywhere else (grid headers,
 * seam labels, the worker's matrix LLM), so the composed sentence is already
 * in the vocabulary the worker understands, and the thumbs tell it whether a
 * note is a complaint or an endorsement — "more of this" and "fix this" are
 * opposite edits that the same sentence could otherwise describe.
 *
 * Rated-but-unwritten targets ride along as bare `LABEL [THUMBS]` context, so
 * the LLM sees the whole verdict picture rather than only the parts that got
 * typed on. They are appended LAST and dropped wholesale if they would push
 * the instruction past the gateway's cap — a note the user actually wrote
 * always outranks context we inferred. They never create an instruction on
 * their own: with nothing typed this returns '', which is what keeps a lone
 * 👍 from spawning a child render (see PlayerPage.submitFeedback).
 */
export function composeInstruction(items: PendingItem[]): string {
  const written = items.filter((item) => (item.note ?? '').trim().length > 0);
  if (written.length === 0) return '';
  const notes = written.map(describeItem).join(ITEM_SEPARATOR);
  const ratedOnly = items.filter(
    (item) => item.verdict !== undefined && (item.note ?? '').trim().length === 0
  );
  if (ratedOnly.length === 0) return notes;
  const withContext = [notes, ratedOnly.map(describeItem).join(ITEM_SEPARATOR)].join(ITEM_SEPARATOR);
  return withContext.length <= INSTRUCTION_MAX_CHARS ? withContext : notes;
}

export interface PendingSummary {
  total: number;
  verdicts: number;
  notes: number;
  instruction: string;
  /** True when the composed instruction would exceed the gateway's 500 chars. */
  instructionTooLong: boolean;
  /** True when there are more verdicts than one POST accepts. */
  tooManyEvents: boolean;
}

export function summarize(items: PendingItem[]): PendingSummary {
  const verdicts = items.filter((item) => item.verdict !== undefined).length;
  const notes = items.filter((item) => (item.note ?? '').trim().length > 0).length;
  const instruction = composeInstruction(items);
  return {
    total: items.length,
    verdicts,
    notes,
    instruction,
    instructionTooLong: instruction.length > INSTRUCTION_MAX_CHARS,
    tooManyEvents: verdicts > MAX_EVENTS_PER_SUBMIT,
  };
}
