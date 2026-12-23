/**
 * S-406 — the arrangement row's Lyrics tab (design §3.2): the song's words in song order, one card per section.
 * Thin over `lyrics-tab-model.ts`: it reads `lyrics_get`, re-reads on `lyrics:changed` and on every arrangement
 * change, and every edit is a `tools:execute` call (`lyrics_set_section`, `lyrics_set_description`, the registered
 * song writer) — the same tools the agent and the plugins use, so the tab is one writer among them.
 */
import React, { useCallback, useEffect, useReducer } from 'react';
import { isBrowserShimActive } from '../../../services/browserModeAuth';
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

export interface LyricsTabProps {
  boundProjectId: string;
  /** The arrangement document as the editor holds it: a new value = re-read (sections added, moved, removed). */
  arrangementDoc: unknown;
  /** Select the section on the timeline (the pane's shared selection). */
  onSelectSection(instanceId: string): void;
  /** "+ add vocals": open the section's scene in Compose (its vocal panel adds the reading). */
  onOpenSection(instanceId: string): void;
  selection: readonly string[];
}

type ToolsApi = { execute(method: string, params?: Record<string, unknown>): Promise<unknown> };
type EventsApi = { onDomainEvent(type: string, cb: (event: unknown) => void): () => void };

function isToolsApi(v: unknown): v is ToolsApi {
  return typeof v === 'object' && v !== null && 'execute' in v && typeof v.execute === 'function';
}

function isEventsApi(v: unknown): v is EventsApi {
  return typeof v === 'object' && v !== null && 'onDomainEvent' in v && typeof v.onDomainEvent === 'function';
}

function toolsApi(): ToolsApi | null {
  const api: unknown = (window as unknown as { electronAPI?: { tools?: unknown } }).electronAPI?.tools;
  return isToolsApi(api) ? api : null;
}

function eventsApi(): EventsApi | null {
  const api: unknown = (window as unknown as { electronAPI?: { events?: unknown } }).electronAPI?.events;
  return isEventsApi(api) ? api : null;
}

async function run(tool: string, params: Record<string, unknown> = {}): Promise<ToolReply> {
  const api = toolsApi();
  if (!api) return { success: false, message: 'The app cannot run tools here.', error: 'no_tools', changes: {} };
  try {
    return readToolReply(await api.execute(tool, params));
  } catch (err: unknown) {
    return { success: false, message: err instanceof Error ? err.message : String(err), error: 'ipc', changes: {} };
  }
}

const btn = 'px-2 py-0.5 rounded text-[11px] border border-sas-border text-sas-text hover:border-sas-accent disabled:opacity-40 disabled:hover:border-sas-border';

export function LyricsTab({ boundProjectId, arrangementDoc, onSelectSection, onOpenSection, selection }: LyricsTabProps): React.ReactElement {
  const [state, dispatch] = useReducer(lyricsTabReducer, INITIAL_LYRICS_TAB_STATE);

  const reload = useCallback(async (): Promise<void> => {
    const reply = await run('lyrics_get');
    if (reply.success && isSongLyricsView(reply.changes)) dispatch({ type: 'loaded', view: reply.changes });
    else dispatch({ type: 'unavailable', error: reply.message || 'The song lyrics are unavailable.' });
  }, []);

  useEffect(() => {
    void reload();
  }, [reload, boundProjectId, arrangementDoc]);

  useEffect(() => {
    const events = eventsApi();
    if (!events) return undefined;
    return events.onDomainEvent('lyrics:changed', (): void => void reload());
  }, [reload]);

  /** One write; a no-op (`no_change`) is not an error. */
  const write = useCallback(
    async (tool: string, params: Record<string, unknown>, saved?: { instanceId?: string; hint?: boolean; description?: boolean }): Promise<boolean> => {
      const reply = await run(tool, params);
      if (!reply.success && reply.error !== 'no_change') {
        dispatch({ type: 'failed', error: reply.message || reply.error || 'The write was refused.' });
        return false;
      }
      if (saved) dispatch({ type: 'saved', ...saved });
      await reload();
      return true;
    },
    [reload]
  );

  const setSection = (instanceId: string, patch: Record<string, unknown>, saved?: { instanceId?: string; hint?: boolean }): Promise<boolean> =>
    write('lyrics_set_section', { instanceId, ...patch }, saved);

  const view = state.view;
  const cards = lyricsCards(state, !isBrowserShimActive(window.electronAPI));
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
    <div className="flex-1 min-h-0 flex flex-col" data-testid="lyrics-tab">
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
          onBlur={(): void => {
            if (state.descriptionDraft !== null && state.descriptionDraft !== view.description) {
              void write('lyrics_set_description', { description: state.descriptionDraft }, { description: true });
            }
          }}
        />
        {toRender > 0 && (
          <span className="text-[11px] text-yellow-300" data-testid="lyrics-render-count">
            {toRender} scene{toRender === 1 ? '' : 's'} need{toRender === 1 ? 's' : ''} Re-render
          </span>
        )}
      </div>
      {state.error && (
        <div className="flex items-center gap-2 px-3 py-1 text-[11px] text-red-300 bg-red-950/40 border-b border-sas-border" data-testid="lyrics-error">
          <span className="whitespace-normal">{state.error}</span>
          <button className="ml-auto text-sas-muted hover:text-sas-text" onClick={(): void => dispatch({ type: 'clearError' })}>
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
            onCommit={(): void => {
              if (card.dirty) void setSection(card.instanceId, { lines: linesOfText(card.text) }, { instanceId: card.instanceId });
            }}
            onRole={(role: string): void => {
              if (role.trim().toLowerCase() !== card.role) void setSection(card.instanceId, { role: role.trim() === '' ? null : role.trim() });
            }}
            onLock={(index: number): void =>
              void setSection(card.instanceId, { locks: lockToggled(card.lines.filter((l) => l.locked).map((l) => l.index), index) })
            }
            onRepeat={(target: string | null): void => void setSection(card.instanceId, { sameAs: target, vary: true })}
            onHintDraft={(text: string): void => dispatch({ type: 'hintDraft', instanceId: card.instanceId, text })}
            onHint={(): void => {
              const text = card.hintText.trim();
              if (!text) return;
              void (async (): Promise<void> => {
                const ok = await setSection(card.instanceId, { hints: hintAppended(card.hints, text, Date.now()) }, { instanceId: card.instanceId, hint: true });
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
  onCommit(): void;
  onRole(role: string): void;
  onLock(index: number): void;
  onRepeat(target: string | null): void;
  onHintDraft(text: string): void;
  onHint(): void;
  onAddVocals(): void;
}

function SectionCard({ card, selected, busy, canRewrite, onSelect, onDraft, onCommit, onRole, onLock, onRepeat, onHintDraft, onHint, onAddVocals }: SectionCardProps): React.ReactElement {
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
            rows={Math.max(2, card.text.split('\n').length)}
            placeholder="One line per sung phrase"
            value={card.text}
            onChange={(e): void => onDraft(e.target.value)}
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
