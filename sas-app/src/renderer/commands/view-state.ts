/**
 * `ui_view_state` (S-390): what is on screen right now — PRESENCE, never document or log (design D invariant 6).
 * It reads only the renderer: the targets components lend (Compose's scene + sections, the decks, the arranger
 * selection), the focus mark and the DOM (rows, drawers, modals). It never asks main, the DB or the engine, and
 * nothing it returns is ever written to the intent log.
 */
import type { UiTransportContext, UiViewRow, UiViewState } from '../../shared/ui-commands/protocol';
import { isRowGenerating, promptInput, ROW_WRAPPER, sectionOf, TRACK_DB_ID_ATTR, TRACK_ENGINE_ID_ATTR } from './dom-actions';
import { transportContext } from './transport-context';
import type { TargetLookup } from './types';

export interface ViewStateDeps {
  doc: Document;
  targets: TargetLookup;
  focusedTrackId(): string | null;
  performing(): { commandId: string; source: string } | null;
  /** S-419: the active transport row (default: the renderer's transport-context store). */
  transportContext?(): UiTransportContext;
}

/** Selectors of what counts as an open modal: dialogs and the app's `*-modal` containers. */
const MODAL_SELECTOR = '[role="dialog"], [data-testid$="-modal"]';

function isShown(el: Element): boolean {
  const html = el as HTMLElement;
  if (html.hidden) return false;
  const style = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(html) : null;
  return !style || (style.display !== 'none' && style.visibility !== 'hidden');
}

export function readRows(doc: Document, focusedTrackId: string | null): UiViewRow[] {
  return Array.from(doc.querySelectorAll<HTMLElement>(ROW_WRAPPER)).map((row: HTMLElement): UiViewRow => {
    const dbId = row.getAttribute(TRACK_DB_ID_ATTR);
    const prompt = promptInput(row);
    return {
      trackDbId: dbId,
      trackId: row.getAttribute(TRACK_ENGINE_ID_ATTR),
      role: row.getAttribute('data-track-role'),
      panelId: sectionOf(row),
      generating: isRowGenerating(row),
      prompt: prompt ? prompt.value : null,
      focused: dbId !== null && dbId === focusedTrackId,
      drawerOpen: row.querySelector('[data-testid="sdk-track-drawer"]') !== null,
    };
  });
}

export function readViewState(deps: ViewStateDeps): UiViewState {
  const compose = deps.targets.get('compose');
  const focused = deps.focusedTrackId();
  const rows = readRows(deps.doc, focused);
  const modals = Array.from(deps.doc.querySelectorAll(MODAL_SELECTOR))
    .filter(isShown)
    .map((el: Element): string => el.getAttribute('data-testid') ?? el.getAttribute('aria-label') ?? 'dialog');
  let arrangerSelection: unknown = null;
  try {
    arrangerSelection = deps.targets.get('arranger')?.selection() ?? null;
  } catch {
    arrangerSelection = null;
  }
  return {
    page: compose ? 'workstation' : 'other',
    decks: deps.targets.get('decks')?.decks() ?? [],
    composeSceneId: compose?.currentSceneId() ?? null,
    expandedSections: compose?.expandedSections() ?? [],
    focusedTrackId: focused,
    drawers: rows.filter((r: UiViewRow): boolean => r.drawerOpen && r.trackDbId !== null).map((r: UiViewRow): string => r.trackDbId as string),
    rows,
    arrangerSelection,
    modals: [...new Set(modals)],
    performing: deps.performing(),
    transportContext: deps.transportContext ? deps.transportContext() : transportContext().get(),
  };
}
