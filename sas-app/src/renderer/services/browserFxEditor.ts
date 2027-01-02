// Which effect's controls are open on Web. Desktop opens the plug-in's own window; a built-in effect has none, so the
// page shows its values (components/WebFxEditor.tsx). One at a time.
import type { PanelFx } from './browserPanelFx';

/** The master's drawer has opened or closed: open controls take their place again. */
export const MASTER_DRAWER_EVENT = 'sas:master-fx-drawer';

export interface FxEditorTarget {
  /** The effect as it is saved now, or null when it is gone: removed, undone, or in another project. */
  read: () => PanelFx | null;
  /** Save one value. False when it could not be saved. */
  set: (key: string, value: number, step?: string) => Promise<boolean>;
  /** Put the effect that took this one's place here, as one step. False when it could not be saved. */
  renew: () => Promise<boolean>;
  /** It is on the master: no song has it, and Undo does not reach it. */
  master?: true;
  /** The song's tempo now, for a time that keeps to it. */
  bpm: () => number;
}

let open: FxEditorTarget | null = null;
const listeners = new Set<() => void>();

export const openFxEditor = (): FxEditorTarget | null => open;

export function showFxEditor(target: FxEditorTarget | null): void {
  open = target;
  for (const listener of [...listeners]) listener();
}

export function onFxEditor(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
