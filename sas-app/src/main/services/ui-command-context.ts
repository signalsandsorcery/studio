/**
 * The `ui.*` commands the renderer is performing for the CommandGateway right now, by the renderer's webContents id
 * (S-390). While one is in flight, the IPC handlers that renderer calls run inside the command's execute context —
 * its intent, its actor (IPC provenance passthrough, services/user-intent.ts). The gateway performs one command at
 * a time per window, so a window has at most one.
 *
 * Known M0 limit: a gesture the person makes in the SAME window while an agent's narrated command is in flight is
 * attributed to that command (the window is the finest grain main can see without per-call tagging, M1).
 */
import type { ExecuteAsyncContext } from './execute-context';

const active = new Map<number, ExecuteAsyncContext>();

/** Mark `ctx` in flight for the renderer `webContentsId`; returns the clear (only clears its own entry). */
export function setActiveUiCommand(webContentsId: number, ctx: ExecuteAsyncContext): () => void {
  const entry: ExecuteAsyncContext = { ...ctx, viaUi: true };
  active.set(webContentsId, entry);
  return (): void => {
    if (active.get(webContentsId) === entry) active.delete(webContentsId);
  };
}

export function activeUiCommandFor(webContentsId: number): ExecuteAsyncContext | undefined {
  return active.get(webContentsId);
}

/** Tests. */
export function clearActiveUiCommandsForTests(): void {
  active.clear();
}
