// Which effect's controls are open on Web. Desktop opens the plug-in's own window; a built-in effect has none, so the
// page shows its values (components/WebFxEditor.tsx). One at a time.
import type { PanelFx } from './browserPanelFx';

export interface FxEditorTarget {
  /** The effect as it is saved now, or null when it is gone: removed, undone, or in another project. */
  read: () => PanelFx | null;
  /** Save one value. False when it could not be saved. */
  set: (key: string, value: number, step?: string) => Promise<boolean>;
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
