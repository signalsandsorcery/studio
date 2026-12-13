/**
 * The arrangement clipboard (S-097, D-048): ONE per app session, shared by the
 * editor (⌘C / ⌘X / ⌘V / ⌥⌘V / ⌘D) and the agent tools (arrangement_copy /
 * arrangement_paste / arrangement_duplicate), across every arrangement of the
 * project it was copied in — copy the kick in one arrangement, paste it in
 * another.
 *
 * It is the contract's plain-JSON ArrangementClipboard (clipboard.ts; a region
 * copied at beat resolution is its v2, S-373):
 * regions name tracks, sections carry variant content, so it only means
 * something in the project it came from — another project reads it as empty.
 * Memory only: nothing is written (D-045), and a restart starts empty.
 */
import type { ArrangementClipboard } from '@signalsandsorcery/arranger-contract';

export interface ArrangementClipboardChange {
  projectId: string;
  clipboard: ArrangementClipboard | null;
  /** Who copied it: the editor or an agent's tool. */
  source: 'editor' | 'agent';
}

export class ArrangementClipboardStore {
  private entry: { projectId: string; clipboard: ArrangementClipboard } | null = null;
  private readonly listeners = new Set<(change: ArrangementClipboardChange) => void>();

  /** The clipboard of this project, or null (empty, or copied in another project). */
  get(projectId: string): ArrangementClipboard | null {
    return this.entry && this.entry.projectId === projectId ? this.entry.clipboard : null;
  }

  /** Replace it (null clears it) and tell the listeners. */
  set(projectId: string, clipboard: ArrangementClipboard | null, source: ArrangementClipboardChange['source']): void {
    this.entry = clipboard ? { projectId, clipboard } : null;
    for (const listener of [...this.listeners]) {
      try {
        listener({ projectId, clipboard, source });
      } catch (err) {
        console.warn('[ArrangementClipboard] listener threw:', err);
      }
    }
  }

  onChange(listener: (change: ArrangementClipboardChange) => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }
}

/** The session's clipboard. */
export const arrangementClipboard = new ArrangementClipboardStore();

/**
 * A clipboard from the renderer: the contract's shape, checked before it is kept. A whole-bar region
 * and sections are `v: 1` (as before 0.12.0); a beat-resolution region (S-373, contract 0.12.0) is
 * `v: 2`, one cell per beat, and is checked lane by lane — it is new, so nothing older wrote a looser one.
 */
export function isArrangementClipboard(value: unknown): value is ArrangementClipboard {
  if (!value || typeof value !== 'object') return false;
  const v = value as { kind?: unknown; v?: unknown; lanes?: unknown; items?: unknown; label?: unknown; lengthBeats?: unknown };
  if (typeof v.label !== 'string') return false;
  if (v.v === 2) return v.kind === 'region' && isCount(v.lengthBeats) && Array.isArray(v.lanes) && v.lanes.every(isBeatLane);
  if (v.v !== 1) return false;
  if (v.kind === 'region') return Array.isArray(v.lanes);
  if (v.kind === 'sections') return Array.isArray(v.items);
  return false;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** A whole number ≥ 0. */
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** One cell of a copied lane: what it played (ClipBar), or null (off). */
function isClipCell(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value) || !isFiniteNumber(value.phaseBeats)) return false;
  return (['gainDb', 'fadeInBeats', 'fadeOutBeats'] as const).every((key) => value[key] === undefined || isFiniteNumber(value[key]));
}

/** A v2 lane: { trackId, offsetBeats, cells: (ClipBar | null)[], treatments: [{ beat, type, params? }], splits?: number[] }. */
function isBeatLane(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.trackId !== 'string' || !value.trackId || !isCount(value.offsetBeats)) return false;
  if (!Array.isArray(value.cells) || !value.cells.every(isClipCell)) return false;
  const treatmentOk = (t: unknown): boolean =>
    isRecord(t) && isCount(t.beat) && typeof t.type === 'string' && (t.params === undefined || isRecord(t.params));
  if (!Array.isArray(value.treatments) || !value.treatments.every(treatmentOk)) return false;
  return value.splits === undefined || (Array.isArray(value.splits) && value.splits.every(isCount));
}
