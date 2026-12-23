/**
 * S-406 — the Lyrics tab's state, pure (selectors + a reducer), so the component stays thin and every rule is
 * tested without a DOM. The tab shows `lyrics_get`'s view (the song in play order, design §3.2) and writes through
 * `tools:execute` only (`lyrics_set_section`, `lyrics_set_description`, the registered song writer).
 */
import { repeatTargetFor, type ChorusPlacement } from '../../../../shared/song-lyrics/chorus-rule';
import type {
  SectionLyricsStatus,
  SongLyrics,
  SongLyricsHint,
  SongLyricsSectionView,
  SongLyricsView,
} from '../../../../shared/types/song-lyrics.types';

// ─── the view from a tool reply ───────────────────────────────────────────────────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x: unknown) => typeof x === 'string');
const STATUSES: readonly SectionLyricsStatus[] = ['empty', 'written', 'take-stale', 'rendered'];

function isSectionView(v: unknown): v is SongLyricsSectionView {
  return (
    isRecord(v) &&
    typeof v.instanceId === 'string' &&
    typeof v.sceneId === 'string' &&
    typeof v.label === 'string' &&
    isStringArray(v.lines) &&
    Array.isArray(v.locks) &&
    Array.isArray(v.hints) &&
    typeof v.status === 'string' &&
    (STATUSES as readonly string[]).includes(v.status)
  );
}

/** `lyrics_get`'s `changes`, checked. */
export function isSongLyricsView(v: unknown): v is SongLyricsView {
  return (
    isRecord(v) &&
    typeof v.arrangementId === 'string' &&
    typeof v.description === 'string' &&
    Array.isArray(v.sections) &&
    v.sections.every(isSectionView) &&
    Array.isArray(v.spare) &&
    isStringArray(v.songWriters)
  );
}

/** A `tools:execute` reply's outcome (the registry's OperationResult, read defensively). */
export interface ToolReply {
  success: boolean;
  message: string;
  error: string | null;
  changes: Record<string, unknown>;
}

export function readToolReply(raw: unknown): ToolReply {
  if (!isRecord(raw)) return { success: false, message: 'No reply', error: 'no_reply', changes: {} };
  return {
    success: raw.success === true,
    message: typeof raw.message === 'string' ? raw.message : '',
    error: typeof raw.error === 'string' ? raw.error : null,
    changes: isRecord(raw.changes) ? raw.changes : {},
  };
}

// ─── state ────────────────────────────────────────────────────────────────────────────────────────────────────

export interface LyricsTabState {
  view: SongLyricsView | null;
  loading: boolean;
  /** Why the last read or write failed (shown once). */
  error: string | null;
  /** Unsaved text per section (the textarea while it is edited). */
  drafts: Record<string, string>;
  /** Unsaved hint text per section. */
  hintDrafts: Record<string, string>;
  /** The description while it is edited. */
  descriptionDraft: string | null;
  /** A write in flight (the song writer, or one section). */
  busy: string | null;
}

export const INITIAL_LYRICS_TAB_STATE: LyricsTabState = {
  view: null,
  loading: true,
  error: null,
  drafts: {},
  hintDrafts: {},
  descriptionDraft: null,
  busy: null,
};

export type LyricsTabAction =
  | { type: 'loaded'; view: SongLyricsView }
  | { type: 'unavailable'; error: string }
  | { type: 'draft'; instanceId: string; text: string }
  | { type: 'hintDraft'; instanceId: string; text: string }
  | { type: 'descriptionDraft'; text: string }
  /** Written: the draft goes, unless something else was typed meanwhile (`text`: what was written). */
  | { type: 'saved'; instanceId?: string; hint?: boolean; description?: boolean; text?: string }
  | { type: 'busy'; what: string | null }
  | { type: 'failed'; error: string }
  | { type: 'clearError' };

function without(map: Record<string, string>, key: string): Record<string, string> {
  const { [key]: _gone, ...rest } = map;
  void _gone;
  return rest;
}

export function lyricsTabReducer(state: LyricsTabState, action: LyricsTabAction): LyricsTabState {
  switch (action.type) {
    case 'loaded': {
      // A draft of a section that left the song is dropped; one still placed survives a re-read (another writer).
      const placed = new Set(action.view.sections.map((s) => s.instanceId));
      const keep = (m: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(m).filter(([id]) => placed.has(id)));
      // A field whose words are all saved shows another writer's new ones; unsaved words stay.
      const lines = (v: SongLyricsView | null, id: string): string => (v?.sections.find((s) => s.instanceId === id)?.lines ?? []).join('\n');
      const drafts = Object.fromEntries(Object.entries(keep(state.drafts)).filter(([id, text]) => {
        const typed = linesOfText(text).join('\n');
        return typed !== lines(state.view, id) || typed === lines(action.view, id);
      }));
      return { ...state, view: action.view, loading: false, drafts, hintDrafts: keep(state.hintDrafts) };
    }
    case 'unavailable':
      return { ...state, view: null, loading: false, error: action.error };
    case 'draft':
      return { ...state, drafts: { ...state.drafts, [action.instanceId]: action.text } };
    case 'hintDraft':
      return { ...state, hintDrafts: { ...state.hintDrafts, [action.instanceId]: action.text } };
    case 'descriptionDraft':
      return { ...state, descriptionDraft: action.text };
    case 'saved': {
      let next = state;
      const written = (typed: string | null | undefined): boolean => action.text === undefined || typed === action.text;
      const id = action.instanceId;
      if (id && !action.hint && written(state.drafts[id])) next = { ...next, drafts: without(next.drafts, id) };
      if (id && action.hint && written(state.hintDrafts[id])) next = { ...next, hintDrafts: without(next.hintDrafts, id) };
      if (action.description && written(state.descriptionDraft)) next = { ...next, descriptionDraft: null };
      return { ...next, error: null };
    }
    case 'busy':
      return { ...state, busy: action.what };
    case 'failed':
      return { ...state, busy: null, error: action.error };
    case 'clearError':
      return { ...state, error: null };
    default:
      return state;
  }
}

// ─── selectors ────────────────────────────────────────────────────────────────────────────────────────────────

export const STATUS_TEXT: Record<SectionLyricsStatus, string> = {
  empty: 'empty',
  written: 'written',
  'take-stale': 'take stale',
  rendered: 'rendered',
};

export interface LyricsCard {
  instanceId: string;
  label: string;
  sceneName: string;
  role: string;
  /** The textarea's text: the draft, else the words one per line. */
  text: string;
  /** Unsaved edits. */
  dirty: boolean;
  lines: Array<{ index: number; text: string; locked: boolean }>;
  hintText: string;
  hints: SongLyricsHint[];
  /** It repeats another placement: its words are that one's (read-only here). */
  repeats: { instanceId: string; label: string } | null;
  /** It could repeat an earlier placement of its scene ("Repeat <section>"). */
  repeatTarget: { instanceId: string; label: string } | null;
  status: SectionLyricsStatus;
  statusText: string;
  /** No vocal reading sings here and nothing is written: greyed, with "+ add vocals". */
  instrumental: boolean;
}

function placementsOfView(view: SongLyricsView): ChorusPlacement[] {
  return view.sections.map((s) => ({ instanceId: s.instanceId, sceneId: s.sceneId }));
}

/** A document-shaped stand-in from the view (roles and repeats), for the shared chorus helpers. */
function docOfView(view: SongLyricsView): SongLyrics {
  const sections: SongLyrics['sections'] = {};
  for (const s of view.sections) {
    sections[s.instanceId] = {
      sceneId: s.sceneId,
      voiceTrackDbId: s.voiceTrackDbId,
      lines: s.sameAs ? [] : [...s.lines],
      locks: [...s.locks],
      hints: [],
      ...(s.role ? { role: s.role } : {}),
      ...(s.sameAs ? { sameAs: s.sameAs } : {}),
    };
  }
  return { version: 1, arrangementId: view.arrangementId, description: view.description, sections, spare: [], updatedAt: view.updatedAt ?? 0 };
}

/** The cards in song order. Where no voice can sing (`voices` false), every section takes words. */
export function lyricsCards(state: LyricsTabState, voices = true): LyricsCard[] {
  const view = state.view;
  if (!view) return [];
  const label = new Map(view.sections.map((s) => [s.instanceId, s.label]));
  const placements = placementsOfView(view);
  const doc = docOfView(view);
  return view.sections.map((s): LyricsCard => {
    const draft = state.drafts[s.instanceId];
    const target = s.sameAs ? null : repeatTargetFor(placements, doc, s.instanceId);
    const written = s.lines.some((l: string) => l.trim() !== '');
    return {
      instanceId: s.instanceId,
      label: s.label,
      sceneName: s.sceneName,
      role: s.role ?? '',
      text: draft ?? s.lines.join('\n'),
      dirty: draft !== undefined && linesOfText(draft).join('\n') !== s.lines.join('\n'),
      lines: s.lines.map((text: string, index: number) => ({ index, text, locked: s.locks.includes(index) })),
      hintText: state.hintDrafts[s.instanceId] ?? '',
      hints: s.hints,
      repeats: s.sameAs ? { instanceId: s.sameAs, label: label.get(s.sameAs) ?? s.sameAs } : null,
      repeatTarget: target ? { instanceId: target, label: label.get(target) ?? target } : null,
      status: s.status,
      statusText: STATUS_TEXT[s.status],
      instrumental: voices && s.voiceTrackDbId === null && !written,
    };
  });
}

/** "N scenes need Re-render": the scenes with a section whose take is stale (one render per scene). */
export function scenesNeedingRender(view: SongLyricsView | null): number {
  if (!view) return 0;
  return new Set(view.sections.filter((s) => s.status === 'take-stale').map((s) => s.sceneId)).size;
}

/** The "✍ Write the song's lyrics" button: the registered writer, or disabled with the honest reason. */
export function songWriterButton(view: SongLyricsView | null): { enabled: boolean; tool: string | null; reason: string } {
  if (!view) return { enabled: false, tool: null, reason: 'No arrangement yet.' };
  const tool = view.songWriters[0] ?? null;
  if (!tool) {
    return {
      enabled: false,
      tool: null,
      reason: 'No song writer is installed: write_song_lyrics is not registered. Write each section here, or ask the agent.',
    };
  }
  if (view.sections.length === 0) return { enabled: false, tool, reason: 'Place the sections of the song first.' };
  return { enabled: true, tool, reason: "Write every vocal section's words in one pass (the whole song as context)." };
}

// ─── the patches a gesture sends (lyrics_set_section params) ──────────────────────────────────────────────────

/** A textarea's text as lines: one phrase per line, trailing blank lines dropped. */
export function linesOfText(text: string): string[] {
  const lines = text.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines;
}

export function lockToggled(locks: readonly number[], index: number): number[] {
  return locks.includes(index) ? locks.filter((i: number) => i !== index) : [...locks, index].sort((a: number, b: number) => a - b);
}

export function hintAppended(hints: readonly SongLyricsHint[], text: string, now: number): SongLyricsHint[] {
  return [...hints.map((h) => ({ ...h })), { role: 'user', text: text.trim(), at: now }];
}
