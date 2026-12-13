/**
 * The feedback panel: WHERE you are pointing, WHAT you have said, and one
 * SUBMIT that ships it.
 *
 * Replaces the old GOOD/BAD/LOCK bar, which acted on whatever block the
 * playhead happened to be inside and fired each tap straight at the gateway.
 * That made two things impossible: aiming at a transition (the playhead is
 * only inside one for a couple of bars) and knowing what you had already
 * said (the only trace was a flash that faded in 1.8s).
 *
 * The model now:
 *   - Feedback targets a SELECTION the user made, never the playhead.
 *   - Nothing is enabled until something is selected.
 *   - Verdicts and notes stage into a visible list with a running count.
 *   - One Submit sends the batch; the list is the receipt until then.
 *
 * ONE toolbar, always the same shape. Sections and transitions used to get
 * different controls (a hovering ⇄ popover with 👍/👎/✎ versus an inline
 * 👍/👎/🔒 bar), which read as two feedback systems and left you guessing
 * which one you were in. LOCK is genuinely section-only — the gateway 422s a
 * lock verdict on a seam — so the button keeps its slot and explains itself
 * rather than vanishing and re-flowing the row under your thumb.
 */
import type { ReactNode } from 'react';

import type { FeedbackTarget, SeamZone, SeamZoneKind } from '../lib/feedbackTargets';
import { targetAcceptsLock } from '../lib/feedbackTargets';
import { carrySummary, type FeedbackCarry } from '../lib/feedbackCarryCopy';
import type { PendingItem, PendingVerdict } from '../lib/pendingFeedback';
import { INSTRUCTION_MAX_CHARS, summarize } from '../lib/pendingFeedback';

export interface FeedbackPanelProps {
  /** The EFFECTIVE aim: the selected target, already narrowed to a zone. */
  selected: FeedbackTarget | null;
  /** Seam selections only: the handoff's zones, for the aim switcher. */
  zones?: SeamZone[];
  selectedZone: SeamZoneKind | null;
  onZoneChange: (zone: SeamZoneKind | null) => void;
  pending: PendingItem[];
  /** Server-side dispositions, so LOCK reads as the toggle it is. */
  dispositions: Record<string, string>;
  /** What this mix inherited from its parent's ratings (child mixes only). */
  carry?: FeedbackCarry | null;
  noteDraft: string;
  onNoteDraftChange: (text: string) => void;
  onVerdict: (verdict: PendingVerdict) => void;
  onSelectTarget: (targetId: string) => void;
  onRemovePending: (targetId: string) => void;
  onSubmit: () => void;
  submitting: boolean;
  submitError: string | null;
  onRemix: () => void;
  remixPending: boolean;
  /** Desktop embed only, and only with a seam selected. */
  onComposeTransition?: () => void;
  /** Sections only: start a king-of-the-hill duel on the selected section. */
  onDuel?: () => void;
  /** The live duel panel, rendered under the verdict row while a session runs. */
  duelSlot?: ReactNode;
}

const VERDICT_GLYPH: Record<PendingVerdict, string> = {
  good: '👍',
  bad: '👎',
  lock: '🔒',
  unlock: '🔓',
};

/**
 * What the aim means in words, per zone. A handoff is judged in three
 * places — how the outgoing section leaves, what bridges the gap, how the
 * incoming section arrives — and the hint says WHICH of those the thumbs
 * are about to describe.
 */
function seamAimHint(selected: FeedbackTarget, zone: SeamZoneKind | null): string {
  const from = selected.fromLabel ?? 'the previous section';
  const to = selected.toLabel ?? 'the next section';
  const bridge = selected.hasBlend ? 'transition' : 'cut';
  switch (zone) {
    case 'tail':
      return `the last bars of ${from} — its outgoing edge, before the ${bridge}`;
    case 'head':
      return `the first bar of ${to} — its entrance, right after the ${bridge}`;
    case 'blend':
      return selected.hasBlend
        ? `the blend itself, between ${from} and ${to}`
        : `the hard cut itself, between ${from} and ${to}`;
    default:
      return `${selected.hasBlend ? 'the transition' : 'the hard cut'} out of ${from} into ${to}, edges included`;
  }
}

export function FeedbackPanel({
  selected,
  zones,
  selectedZone,
  onZoneChange,
  pending,
  dispositions,
  carry,
  noteDraft,
  onNoteDraftChange,
  onVerdict,
  onSelectTarget,
  onRemovePending,
  onSubmit,
  submitting,
  submitError,
  onRemix,
  remixPending,
  onComposeTransition,
  onDuel,
  duelSlot,
}: FeedbackPanelProps): JSX.Element {
  const summary = summarize(pending);
  const staged = selected ? pending.find((item) => item.targetId === selected.id) : undefined;
  const lockable = targetAcceptsLock(selected);
  const serverLocked = selected ? dispositions[selected.id] === 'lock' : false;
  // With a lock already recorded server-side, the button stages the undo.
  const lockVerdict: PendingVerdict = serverLocked ? 'unlock' : 'lock';
  const lockStaged = staged?.verdict === 'lock' || staged?.verdict === 'unlock';
  const blocked = summary.instructionTooLong || summary.tooManyEvents;
  const canSubmit = summary.total > 0 && !submitting && !blocked;
  const savedNote = (staged?.note ?? '').trim();
  const carryText = carrySummary(carry);

  return (
    <div className={`feedback-panel ${selected ? `aimed ${selected.kind}` : 'unaimed'}`}>
      <div className="feedback-aim">
        {selected ? (
          <>
            <span className="feedback-aim-label">You are rating</span>
            <span className={`target-chip large ${selected.kind}`}>
              {selected.kind === 'seam' ? '⇄ ' : ''}
              {selected.label}
            </span>
            <span className="feedback-aim-hint">
              {selected.kind === 'seam'
                ? seamAimHint(selected, selectedZone)
                : `this section${selected.lengthBars ? ` · ${selected.lengthBars} bars` : ''}`}
            </span>
            {/* The aim switcher: a handoff can be rated whole, or narrowed
                to the piece that's actually wrong — "the end of A2 fading
                to silence" is tail feedback, not a complaint about the cut. */}
            {zones && zones.length > 1 && (
              <div
                className="zone-segments"
                role="radiogroup"
                aria-label="Narrow the aim within this transition"
              >
                <button
                  className={`zone-segment ${selectedZone === null ? 'active' : ''}`}
                  role="radio"
                  aria-checked={selectedZone === null}
                  title="Rate the whole handoff — both edges and the middle"
                  onClick={() => onZoneChange(null)}
                >
                  whole handoff
                </button>
                {zones.map((zone) => (
                  <button
                    key={`${zone.id}:${zone.zone}`}
                    className={`zone-segment ${selectedZone === zone.zone ? 'active' : ''}`}
                    role="radio"
                    aria-checked={selectedZone === zone.zone}
                    title={
                      zone.zone === 'tail'
                        ? `Rate only how the previous section ends — e.g. its fade-out`
                        : zone.zone === 'head'
                          ? `Rate only how the next section arrives — e.g. its entrance hit`
                          : selected.hasBlend
                            ? 'Rate only the blend between them'
                            : 'Rate only the cut between them'
                    }
                    onClick={() => onZoneChange(zone.zone)}
                  >
                    {zone.zone === 'blend' ? (selected.hasBlend ? 'the blend' : 'the cut') : zone.label}
                  </button>
                ))}
              </div>
            )}
          </>
        ) : (
          <span className="feedback-aim-empty">
            ↑ Pick a section or transition above — feedback stays switched off until you do
          </span>
        )}
      </div>

      <div className="feedback-buttons">
        <button
          className={`verdict good ${staged?.verdict === 'good' ? 'staged' : ''}`}
          disabled={!selected}
          aria-pressed={staged?.verdict === 'good'}
          aria-label={selected ? `Good — ${selected.label}` : 'Good'}
          title={selected ? `Good — ${selected.label}` : 'Select a section or transition first'}
          onClick={() => onVerdict('good')}
        >
          <span className="verdict-glyph">👍</span>
          <span className="verdict-word">good</span>
        </button>
        <button
          className={`verdict bad ${staged?.verdict === 'bad' ? 'staged' : ''}`}
          disabled={!selected}
          aria-pressed={staged?.verdict === 'bad'}
          aria-label={selected ? `Bad — ${selected.label}` : 'Bad'}
          title={selected ? `Bad — ${selected.label}` : 'Select a section or transition first'}
          onClick={() => onVerdict('bad')}
        >
          <span className="verdict-glyph">👎</span>
          <span className="verdict-word">bad</span>
        </button>
        <button
          className={`verdict lock ${lockStaged ? 'staged' : ''}`}
          disabled={!selected || !lockable}
          aria-pressed={lockStaged}
          aria-label={selected ? `${serverLocked ? 'Unlock' : 'Lock'} — ${selected.label}` : 'Lock'}
          title={
            !selected
              ? 'Select a section first'
              : !lockable
                ? 'Lock applies to sections — a transition is rerolled with the sections it joins'
                : serverLocked
                  ? `Unlock — ${selected.label}`
                  : `Lock — ${selected.label} stays locked through every remix until you unlock it`
          }
          onClick={() => onVerdict(lockVerdict)}
        >
          <span className="verdict-glyph">{serverLocked ? '🔓' : '🔒'}</span>
          <span className="verdict-word">
            {selected && !lockable ? 'sections only' : serverLocked ? 'unlock' : 'lock'}
          </span>
        </button>
      </div>

      {/* A running duel sits right under the verdicts: same aim, same glow,
          a sharper question — "this one or that one?" instead of "good?". */}
      {duelSlot}

      <div className="feedback-note">
        <textarea
          rows={2}
          value={noteDraft}
          maxLength={300}
          disabled={!selected}
          aria-label={selected ? `Note for ${selected.label}` : 'Note'}
          placeholder={
            selected
              ? `Say it in words — what should change about ${selected.label}? e.g. "${
                  selected.kind === 'seam' ? 'too abrupt, ride it in' : 'bring the pads in later'
                }"`
              : 'Select a section or transition to add a note'
          }
          onChange={(event) => onNoteDraftChange(event.target.value)}
        />
        <div className="feedback-note-side">
          {/* The note is kept per target, so wandering off to audition
              something else and coming back finds it exactly as typed. */}
          <span className="note-kept">
            {selected && savedNote.length > 0
              ? `kept for ${selected.label} · ${savedNote.length}/300`
              : ''}
          </span>
          {onComposeTransition && selected?.kind === 'seam' && (
            <button
              className="compose-transition"
              title="Compose a transition scene bridging these two sections in the app (LOOP-A)"
              onClick={onComposeTransition}
            >
              ✎ Compose in app
            </button>
          )}
          {onDuel && selected?.kind === 'section' && (
            <button
              className="compose-transition duel-start"
              title="Hold this section still and compare two versions of it — pick, next pair, repeat"
              onClick={onDuel}
            >
              ⚔ Duel this section
            </button>
          )}
        </div>
      </div>

      <div className="pending-block">
        <div className="pending-head">
          <span className="pending-count">
            {summary.total === 0
              ? 'Nothing staged yet'
              : `${summary.total} feedback item${summary.total === 1 ? '' : 's'} ready to submit`}
          </span>
          {summary.total > 0 && (
            <span className="pending-breakdown">
              {summary.verdicts > 0 ? `${summary.verdicts} rating${summary.verdicts === 1 ? '' : 's'}` : ''}
              {summary.verdicts > 0 && summary.notes > 0 ? ' · ' : ''}
              {summary.notes > 0 ? `${summary.notes} note${summary.notes === 1 ? '' : 's'}` : ''}
            </span>
          )}
        </div>

        {/* Inherited ratings: a child mix keeps a verdict only while the
            rated section's layers are byte-identical — say what carried and
            what was dropped, so a vanished lock is explained, not mysterious. */}
        {carryText && (
          <p className="pending-carry" title="Ratings inherited from the mix this one was made from">
            {carryText}
          </p>
        )}

        {pending.length > 0 && (
          <ul className="pending-list">
            {pending.map((item) => (
              <li
                key={item.targetId}
                className={`pending-item ${selected?.id === item.targetId ? 'selected' : ''}`}
              >
                <button
                  className="pending-target"
                  title="Jump back to this target"
                  onClick={() => onSelectTarget(item.targetId)}
                >
                  <span className={`target-chip small ${item.kind}`}>
                    {item.kind === 'seam' ? '⇄ ' : ''}
                    {item.label}
                  </span>
                  {item.verdict && (
                    <span className="pending-verdict">{VERDICT_GLYPH[item.verdict]}</span>
                  )}
                  {item.note && <span className="pending-note">“{item.note}”</span>}
                </button>
                <button
                  className="pending-remove"
                  title={`Remove feedback on ${item.label}`}
                  aria-label={`Remove feedback on ${item.label}`}
                  onClick={() => onRemovePending(item.targetId)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}

        {summary.instructionTooLong && (
          <p className="status error">
            Your notes total {summary.instruction.length} characters — the arranger accepts{' '}
            {INSTRUCTION_MAX_CHARS} per submission. Shorten or remove a note.
          </p>
        )}
        {summary.tooManyEvents && (
          <p className="status error">
            {summary.verdicts} ratings staged — submit in batches of 64 or fewer.
          </p>
        )}
        {submitError && <p className="status error">{submitError}</p>}

        {/* The exact sentence the arranger will read, verbatim. Feedback is
            addressed LABEL [THUMBS]: TEXT, so "more of this" and "fix this"
            can never be confused for one another at the far end. */}
        {summary.notes > 0 && !blocked && (
          <p className="pending-instruction" title="Sent to the arranger exactly as written">
            <span className="pending-instruction-label">Sends as</span>
            {summary.instruction}
          </p>
        )}

        {summary.total > 0 && (
          <p className="pending-effect">
            {summary.notes > 0
              ? 'Submitting sends your ratings and asks the arranger for a new mix with your notes applied.'
              : 'Submitting records your ratings — 👎 sections get rerolled and 🔒 sections are kept when you Remix.'}
          </p>
        )}
      </div>

      <div className="feedback-actions">
        <button className="primary submit-feedback" disabled={!canSubmit} onClick={onSubmit}>
          {submitting
            ? 'Submitting…'
            : summary.total === 0
              ? 'Submit feedback'
              : `Submit ${summary.total} feedback item${summary.total === 1 ? '' : 's'}`}
        </button>
        <button className="remix" disabled={remixPending} onClick={onRemix}>
          {remixPending ? '…' : '↻ Remix'}
        </button>
      </div>
    </div>
  );
}
