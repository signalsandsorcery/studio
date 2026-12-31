/**
 * S-406 — the arrangement row's Lyrics tab (design §3.2): the song's words in song order, one card per section.
 * Thin over `lyrics-tab-model.ts`: it reads `lyrics_get`, re-reads on `lyrics:changed` and on every arrangement
 * change, and every edit is a `tools:execute` call (`lyrics_set_section`, `lyrics_set_description`, the registered
 * song writer) — the same tools the agent and the plugins use, so the tab is one writer among them.
 */
import React, { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { isBrowserShimActive } from '../../../services/browserModeAuth';
import { runTool } from '../../../utils/run-tool';
import { locksFollowing, recorded, stepBetween, stillHolds, wordsOf, writesBetween, type LyricsHistory } from './lyrics-history';
import {
  hintAppended,
  INITIAL_LYRICS_TAB_STATE,
  isSongLyricsView,
  linesOfText,
  lockToggled,
  lyricsCards,
  lyricsTabReducer,
  readToolReply,
  scenesNeedingRender,
  songWriterButton,
  type LyricsCard,
  type ToolReply,
} from './lyrics-tab-model';
import { isComposingKey } from '../../../services/edit-command-router';
import type { SongLyricsView } from '../../../../shared/types/song-lyrics.types';
import { plainError } from '../../../../shared/plain-error';

export interface LyricsTabProps {
  boundProjectId: string;
  /** The arrangement document as the editor holds it: a new value = re-read (sections added, moved, removed). */
  arrangementDoc: unknown;
  /** Select the section on the timeline (the pane's shared selection). */
  onSelectSection(instanceId: string): void;
  /** "+ add vocals": open the section's scene in Compose (its vocal panel adds the reading). */
  onOpenSection(instanceId: string): void;
  selection: readonly string[];
  /** Set while the tab is open: takes the last edit of the words back, or makes it again (⌘Z / ⇧⌘Z). */
  undoRef?: React.MutableRefObject<((redo: boolean) => void) | null>;
}

/** Words typed are written after this pause, as well as on leaving the field. */
export const TYPING_PAUSE_MS = 700;
/** The edits of each arrangement's words, kept while the app runs (the tab closes and opens). */
const histories = new Map<string, LyricsHistory>();
const NO_HISTORY: LyricsHistory = { past: [], future: [] };

type Saved = { instanceId?: string; hint?: boolean; description?: boolean; text?: string };
type EventsApi = { onDomainEvent(type: string, cb: (event: unknown) => void): () => void };

function isEventsApi(v: unknown): v is EventsApi {
  return typeof v === 'object' && v !== null && 'onDomainEvent' in v && typeof v.onDomainEvent === 'function';
}

function eventsApi(): EventsApi | null {
  const api: unknown = (window as unknown as { electronAPI?: { events?: unknown } }).electronAPI?.events;
  return isEventsApi(api) ? api : null;
}

const run = async (tool: string, params: Record<string, unknown> = {}): Promise<ToolReply> => readToolReply(await runTool(tool, params));

const btn = 'px-2 py-0.5 rounded text-[11px] border border-sas-border text-sas-text hover:border-sas-accent disabled:opacity-40 disabled:hover:border-sas-border';

export function LyricsTab({ boundProjectId, arrangementDoc, onSelectSection, onOpenSection, selection, undoRef }: LyricsTabProps): React.ReactElement {
  const [state, dispatch] = useReducer(lyricsTabReducer, INITIAL_LYRICS_TAB_STATE);

  const latest = useRef(state);
  useLayoutEffect(() => { latest.current = state; });
  /** The words as last read: the next write in line is planned on these. */
  const words = useRef<SongLyricsView | null>(null);
  const [, historyChanged] = useReducer((n: number) => n + 1, 0);

  const reload = useCallback(async (): Promise<SongLyricsView | null> => {
    const reply = await run('lyrics_get');
    if (reply.success && isSongLyricsView(reply.changes)) {
      words.current = reply.changes;
      dispatch({ type: 'loaded', view: reply.changes });
      return reply.changes;
    }
    dispatch({ type: 'unavailable', error: reply.message || 'The song lyrics are unavailable.' });
    return null;
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, boundProjectId, arrangementDoc]);

  useEffect(() => {
    const events = eventsApi();
    if (!events) return undefined;
    return events.onDomainEvent('lyrics:changed', (): void => void reload());
  }, [reload]);

  // One write at a time, in the order they were made: each is planned on the words the one before it left.
  const writing = useRef<Promise<unknown>>(Promise.resolve());
  const inTurn = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const next = writing.current.then(work);
    writing.current = next.catch(() => undefined);
    return next;
  }, []);

  /** One write; a no-op (`no_change`) is not an error. `params` null: nothing to write any more. */
  const write = useCallback(
    (tool: string, params: Record<string, unknown> | ((view: SongLyricsView) => Record<string, unknown> | null), saved?: Saved, visit: string | null = null): Promise<boolean> =>
      inTurn(async () => {
        const before = words.current;
        const sent = typeof params === 'function' ? before && params(before) : params;
        if (sent) {
          const reply = await run(tool, sent);
          if (!reply.success && reply.error !== 'no_change') {
            dispatch({ type: 'failed', error: plainError(reply.message || reply.error, 'The lyrics were not saved. Try again.') });
            return false;
          }
          const after = await reload();
          if (before && after) {
            const ids = reply.changes.instanceIds;
            const step = stepBetween(wordsOf(before), wordsOf(after), Array.isArray(ids) ? ids.map(String) : null, visit);
            if (step) {
              histories.set(after.arrangementId, recorded(histories.get(after.arrangementId) ?? NO_HISTORY, step));
              historyChanged();
            }
          }
        }
        if (saved) dispatch({ type: 'saved', ...saved });
        return true;
      }),
    [inTurn, reload]
  );

  const setSection = (instanceId: string, patch: Record<string, unknown>, saved?: Saved): Promise<boolean> =>
    write('lyrics_set_section', { instanceId, ...patch }, saved);

  /** Write a section's typed words, its locks staying with their lines. `leaving`: the field is left, so its draft may go. */
  const visit = useRef(0);
  const saveLines = useCallback((instanceId: string, text: string, leaving: boolean): void => {
    const lines = linesOfText(text);
    void write('lyrics_set_section', (now) => {
      const s = now.sections.find((x) => x.instanceId === instanceId);
      if (!s || s.lines.join('\n') === lines.join('\n')) return null;
      const locks = locksFollowing(s.lines, lines, s.locks);
      return { instanceId, lines, ...(s.locks.length > 0 ? { locks } : {}) };
    }, leaving ? { instanceId, text } : undefined, `${instanceId} ${visit.current}`);
  }, [write]);
  const saveDescription = useCallback((text: string, leaving: boolean): void => {
    void write('lyrics_set_description', (now) => (now.description === text ? null : { description: text }), leaving ? { description: true, text } : undefined, `about ${visit.current}`);
  }, [write]);

  // Words are safe without leaving the field: after a pause, and when the tab closes under the cursor.
  const { drafts, descriptionDraft } = state;
  useEffect(() => {
    const timer = setTimeout(() => {
      for (const [id, text] of Object.entries(drafts)) saveLines(id, text, false);
      if (descriptionDraft !== null) saveDescription(descriptionDraft, false);
    }, TYPING_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [drafts, descriptionDraft, saveLines, saveDescription]);
  useEffect(() => () => {
    for (const [id, text] of Object.entries(latest.current.drafts)) saveLines(id, text, false);
    if (latest.current.descriptionDraft !== null) saveDescription(latest.current.descriptionDraft, false);
  }, [saveLines, saveDescription]);

  const undo = useCallback((redo: boolean): void => void inTurn(async () => {
    const now = await reload();
    if (!now) return;
    const history = histories.get(now.arrangementId) ?? NO_HISTORY;
    const stack = redo ? history.future : history.past;
    const step = stack[stack.length - 1];
    if (!step) return;
    const [from, to] = redo ? [step.before, step.after] : [step.after, step.before];
    const rest = stack.slice(0, -1);
    const kept = (taken: boolean): LyricsHistory => {
      const other = redo ? history.past : history.future;
      const moved = taken ? [...other, { ...step, visit: null }] : other;
      return redo ? { past: moved, future: rest } : { past: rest, future: moved };
    };
    if (!stillHolds(wordsOf(now), from, to)) {
      histories.set(now.arrangementId, kept(false));
      dispatch({ type: 'failed', error: `These words were changed since, so ${redo ? 'Redo' : 'Undo'} left them as they are.` });
    } else {
      for (const { tool, params } of writesBetween(from, to, wordsOf(now))) {
        const reply = await run(tool, params);
        if (!reply.success && reply.error !== 'no_change') {
          dispatch({ type: 'failed', error: plainError(reply.message || reply.error, 'The lyrics were not saved. Try again.') });
          break;
        }
      }
      histories.set(now.arrangementId, kept(true));
      await reload();
    }
    historyChanged();
  }), [inTurn, reload]);
  useEffect(() => {
    if (!undoRef) return undefined;
    undoRef.current = undo;
    return () => { undoRef.current = null; };
  }, [undo, undoRef]);
  /** Sections without a voice that the musician writes words for. */
  const [opened, setOpened] = useState<readonly string[]>([]);

  const view = state.view;
  const cards = lyricsCards(state, !isBrowserShimActive(window.electronAPI)).map((c) => (opened.includes(c.instanceId) ? { ...c, instrumental: false } : c));
  const history = (view && histories.get(view.arrangementId)) ?? NO_HISTORY;
  const writer = songWriterButton(view);
  const toRender = scenesNeedingRender(view);

  const writeSong = async (sections?: string[]): Promise<void> => {
    if (!writer.tool) return;
    dispatch({ type: 'busy', what: sections ? sections[0] : 'song' });
    await write(writer.tool, sections ? { sections } : {});
    dispatch({ type: 'busy', what: null });
  };

  if (state.loading && !view) return <div className="flex-1 flex items-center justify-center text-[12px] text-sas-muted" data-testid="lyrics-loading">Loading…</div>;
  if (!view) {
    return (
      <div className="flex-1 flex items-center justify-center text-[12px] text-sas-muted" data-testid="lyrics-unavailable">
        {state.error ?? 'The song lyrics are unavailable.'}
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col" data-testid="lyrics-tab" data-own-undo>
      <div className="flex items-center gap-2 px-3 py-1 border-b border-sas-border">
        <button
          className={btn}
          data-testid="lyrics-write-song"
          disabled={!writer.enabled || state.busy !== null}
          title={writer.reason}
          onClick={(): void => void writeSong()}
        >
          {state.busy === 'song' ? 'Writing…' : "✍ Write the song's lyrics"}
        </button>
        <input
          className="flex-1 min-w-0 bg-sas-panel border border-sas-border rounded px-2 py-0.5 text-[11px] text-sas-text"
          data-testid="lyrics-description"
          placeholder="What is the song about? (one or two sentences)"
          value={state.descriptionDraft ?? view.description}
          onChange={(e): void => dispatch({ type: 'descriptionDraft', text: e.target.value })}
          onFocus={(): void => { visit.current++; }}
          onBlur={(): void => {
            if (state.descriptionDraft !== null) saveDescription(state.descriptionDraft, true);
          }}
        />
        <button className={btn} data-testid="lyrics-undo" disabled={history.past.length === 0} title="Undo the last change of the words" aria-label="Undo the last change of the words" onClick={(): void => undo(false)}>
          ↶
        </button>
        <button className={btn} data-testid="lyrics-redo" disabled={history.future.length === 0} title="Redo the last change of the words" aria-label="Redo the last change of the words" onClick={(): void => undo(true)}>
          ↷
        </button>
        {toRender > 0 && (
          <span className="text-[11px] text-sas-brass" data-testid="lyrics-render-count">
            {toRender} scene{toRender === 1 ? '' : 's'} need{toRender === 1 ? 's' : ''} Re-render
          </span>
        )}
      </div>
      {state.error && (
        <div className="flex items-center gap-2 px-3 py-1 text-[11px] text-sas-danger bg-sas-danger/10 border-b border-sas-border" data-testid="lyrics-error">
          <span className="whitespace-normal">{state.error}</span>
          <button className="ml-auto text-sas-muted hover:text-sas-text" aria-label="Close" onClick={(): void => dispatch({ type: 'clearError' })}>
            ×
          </button>
        </div>
      )}
      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2 flex flex-col gap-2">
        {cards.length === 0 && <div className="text-[12px] text-sas-muted">Place scenes on the timeline: each placement is a section of the song.</div>}
        {cards.map((card: LyricsCard) => (
          <SectionCard
            key={card.instanceId}
            card={card}
            selected={selection.includes(card.instanceId)}
            busy={state.busy === card.instanceId}
            canRewrite={writer.enabled}
            onSelect={(): void => onSelectSection(card.instanceId)}
            onDraft={(text: string): void => dispatch({ type: 'draft', instanceId: card.instanceId, text })}
            onVisit={(): void => { visit.current++; }}
            onCommit={(): void => {
              const typed = state.drafts[card.instanceId];
              if (typed !== undefined) saveLines(card.instanceId, typed, true);
            }}
            onWriteWords={(): void => setOpened((ids) => [...ids, card.instanceId])}
            onRole={(role: string): void => {
              if (role.trim().toLowerCase() !== card.role) void setSection(card.instanceId, { role: role.trim() === '' ? null : role.trim() });
            }}
            onLock={(index: number): void =>
              void write('lyrics_set_section', (now) => {
                const s = now.sections.find((x) => x.instanceId === card.instanceId);
                return s ? { instanceId: card.instanceId, locks: lockToggled(s.locks, index) } : null;
              })
            }
            onRepeat={(target: string | null): void => void setSection(card.instanceId, { sameAs: target, vary: true })}
            onHintDraft={(text: string): void => dispatch({ type: 'hintDraft', instanceId: card.instanceId, text })}
            onHint={(): void => {
              const text = card.hintText.trim();
              if (!text) return;
              void (async (): Promise<void> => {
                const ok = await setSection(card.instanceId, { hints: hintAppended(card.hints, text, Date.now()) }, { instanceId: card.instanceId, hint: true, text: card.hintText });
                if (ok && writer.enabled) await writeSong([card.instanceId]);
              })();
            }}
            onAddVocals={(): void => onOpenSection(card.instanceId)}
          />
        ))}
      </div>
    </div>
  );
}

interface SectionCardProps {
  card: LyricsCard;
  selected: boolean;
  busy: boolean;
  canRewrite: boolean;
  onSelect(): void;
  onDraft(text: string): void;
  onVisit(): void;
  onCommit(): void;
  onWriteWords(): void;
  onRole(role: string): void;
  onLock(index: number): void;
  onRepeat(target: string | null): void;
  onHintDraft(text: string): void;
  onHint(): void;
  onAddVocals(): void;
}

function SectionCard({ card, selected, busy, canRewrite, onSelect, onDraft, onVisit, onCommit, onWriteWords, onRole, onLock, onRepeat, onHintDraft, onHint, onAddVocals }: SectionCardProps): React.ReactElement {
  const [role, setRole] = React.useState(card.role);
  useEffect(() => setRole(card.role), [card.role]);
  return (
    <div
      className={`rounded border px-2 py-1.5 ${selected ? 'border-sas-accent' : 'border-sas-border'} ${card.instrumental ? 'opacity-50' : ''}`}
      data-testid={`lyrics-card-${card.instanceId}`}
      data-status={card.status}
    >
      <div className="flex items-center gap-2 text-[11px]">
        <button className="font-semibold text-sas-text hover:text-sas-accent" data-testid={`lyrics-select-${card.instanceId}`} onClick={onSelect}>
          {card.label}
        </button>
        <input
          className="w-24 bg-sas-panel border border-sas-border rounded px-1 text-[10px] uppercase tracking-wider text-sas-muted"
          data-testid={`lyrics-role-${card.instanceId}`}
          placeholder="role"
          title="The section's part in the song (verse, chorus, bridge …)"
          value={role}
          onChange={(e): void => setRole(e.target.value)}
          onBlur={(): void => onRole(role)}
        />
        <span className="ml-auto text-sas-muted" data-testid={`lyrics-status-${card.instanceId}`}>
          {card.statusText}
        </span>
      </div>
      {card.instrumental ? (
        <div className="flex items-center gap-2 pt-1 text-[11px] text-sas-muted">
          <span>No vocals here.</span>
          <button className={btn} data-testid={`lyrics-add-vocals-${card.instanceId}`} onClick={onAddVocals}>
            + add vocals
          </button>
          <button className={btn} data-testid={`lyrics-write-words-${card.instanceId}`} title="Write this section's words now; a voice can sing them later" onClick={onWriteWords}>
            Write words
          </button>
        </div>
      ) : card.repeats ? (
        <div className="flex flex-col gap-1 pt-1 text-[11px]">
          <div className="flex items-center gap-2 text-sas-muted">
            <span data-testid={`lyrics-repeats-${card.instanceId}`}>Repeats {card.repeats.label}</span>
            <button className={btn} data-testid={`lyrics-own-words-${card.instanceId}`} onClick={(): void => onRepeat(null)}>
              Own words
            </button>
          </div>
          <div className="whitespace-pre-wrap text-sas-muted">{card.text}</div>
        </div>
      ) : (
        <div className="flex flex-col gap-1 pt-1">
          <textarea
            className="w-full bg-sas-panel border border-sas-border rounded px-2 py-1 text-[12px] text-sas-text"
            data-testid={`lyrics-lines-${card.instanceId}`}
            aria-label="Words of this section"
            rows={Math.max(2, card.text.split('\n').length)}
            placeholder="One line per sung phrase"
            value={card.text}
            onChange={(e): void => onDraft(e.target.value)}
            onFocus={onVisit}
            onBlur={onCommit}
          />
          {card.lines.length > 0 && (
            <div className="flex flex-wrap gap-1 text-[10px] text-sas-muted">
              {card.lines.map((l) => (
                <button
                  key={l.index}
                  className={`px-1 rounded border ${l.locked ? 'border-sas-accent text-sas-accent' : 'border-sas-border'}`}
                  data-testid={`lyrics-lock-${card.instanceId}-${l.index}`}
                  title={l.locked ? 'Locked: a rewrite keeps this line' : 'Lock this line'}
                  onClick={(): void => onLock(l.index)}
                >
                  {l.locked ? '🔒' : '🔓'} {l.index + 1}
                </button>
              ))}
            </div>
          )}
          {card.repeatTarget && (
            <button className={`${btn} self-start`} data-testid={`lyrics-repeat-${card.instanceId}`} onClick={(): void => onRepeat(card.repeatTarget?.instanceId ?? null)}>
              Repeat {card.repeatTarget.label}
            </button>
          )}
          <div className="flex items-center gap-1 min-w-0">
            <input
              enterKeyHint="send"
              className="flex-1 min-w-0 bg-sas-panel border border-sas-border rounded px-2 py-0.5 text-base sm:text-[11px] text-sas-text"
              data-testid={`lyrics-hint-${card.instanceId}`}
              placeholder="A note for this section (“darker”, “mention the river”)"
              value={card.hintText}
              onChange={(e): void => onHintDraft(e.target.value)}
              onKeyDown={(e): void => {
                if (isComposingKey(e.nativeEvent)) return;
                if (e.key === 'Enter') onHint();
              }}
            />
            <button className={`${btn} shrink-0 whitespace-nowrap`} data-testid={`lyrics-hint-send-${card.instanceId}`} disabled={busy || card.hintText.trim() === ''} onClick={onHint}>
              {busy ? 'Writing…' : canRewrite ? 'Rewrite this section' : 'Save note'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
