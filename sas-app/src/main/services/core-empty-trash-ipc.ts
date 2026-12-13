/**
 * S-527 (Steve, D-400: "Until you empty trash (Recommended)"): the `coreProject:emptyTrash` IPC door, the project
 * menu's "Empty set-aside edits..." on a core project. A native confirm naming the files and bytes (Cancel is the
 * default), then the core's `project.emptyTrash` (core-project-session.ts `emptyCoreProjectTrash`). A user-approval
 * channel: no agent tool reaches it. With no core project open (a legacy-engine project) nothing runs.
 */

import { getCurrentCoreProject } from './core-project-state';
import type { CoreEmptyTrashOutcome } from './core-project-session';

export interface EmptyTrashMessageBoxOptions {
  type: 'warning';
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: boolean;
  message: string;
  detail: string;
}

export type EmptyTrashMessageBox = (opts: EmptyTrashMessageBoxOptions) => Promise<{ response: number }>;

export async function coreEmptyTrashIpc(showMessageBox: EmptyTrashMessageBox): Promise<CoreEmptyTrashOutcome> {
  if (getCurrentCoreProject() === null) {
    return { success: false, errorCode: 'NOT_A_CORE_PROJECT', userMessage: 'Only a project made with the new engine has set-aside edits to empty.' };
  }
  try {
    const { emptyCoreProjectTrash } = await import('./core-project-session');
    return await emptyCoreProjectTrash(async (q) => {
      const answer = await showMessageBox({ type: 'warning', buttons: [q.confirmLabel, 'Cancel'], defaultId: 1, cancelId: 1, noLink: true, message: q.message, detail: q.detail });
      return answer.response === 0;
    });
  } catch (error: unknown) {
    console.error('[IPC] coreProject:emptyTrash error:', error);
    return { success: false, errorCode: 'ENGINE_ERROR', userMessage: `The trash could not be emptied: ${error instanceof Error ? error.message : String(error)}` };
  }
}
