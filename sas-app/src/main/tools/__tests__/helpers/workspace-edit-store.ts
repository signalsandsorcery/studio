/**
 * S-591C: the arrangement edit tools' store over a fixture DB, for tests. The tools edit through
 * `ArrangementEditStore` (core-arrangement-store.ts); production opens the core's store
 * (`openCoreArrangementStore`). The legacy arrangement runtime the tests used to drive the tools with is gone, so
 * the tests stand the music-DB workspace in for the store: the tools' edit logic (plans, refusals, labels, envelopes)
 * is exercised exactly as on a core project, over the same fixture data.
 *
 * Use with:
 *   jest.mock('../lib/core-shared-route', () => ({ ...jest.requireActual('../lib/core-shared-route'), isCoreSharedRoute: () => true }));
 *   jest.mock('../../services/core-arrangement-store', () => ({
 *     ...jest.requireActual('../../services/core-arrangement-store'),
 *     openCoreArrangementStore: (action: string) => mockOpenStore(action),
 *   }));
 */
import type Database from 'better-sqlite3';
import { ArrangementWorkspace } from '../../../services/arranger/arrangement-workspace';
import type { CoreStoreOpen } from '../../../services/core-arrangement-store';

export interface WorkspaceEditStore {
  /** The workspace the store edits (tests read and seed it). */
  workspace: ArrangementWorkspace;
  /** `openCoreArrangementStore`'s stand-in. */
  open(action: string): Promise<CoreStoreOpen>;
  /**
   * One undo / redo step of the project's arrangement, as the store records it (the edit tools' own undo ran on the
   * legacy runtime; a core project's arrangement_undo is core-arrangement-handlers.ts). `success` = a step was taken.
   */
  undo(): Promise<{ success: boolean }>;
  redo(): Promise<{ success: boolean }>;
}

export function workspaceEditStore(db: Database.Database, projectId: string): WorkspaceEditStore {
  const workspace = new ArrangementWorkspace({ db });
  const step = async (which: 'undo' | 'redo'): Promise<{ success: boolean }> => {
    const arrangementId = workspace.projectArrangementId(projectId);
    if (!arrangementId) return { success: false };
    return { success: !!(which === 'undo' ? workspace.undo(projectId, arrangementId) : workspace.redo(projectId, arrangementId)) };
  };
  return {
    workspace,
    undo: () => step('undo'),
    redo: () => step('redo'),
    async open(action: string): Promise<CoreStoreOpen> {
      const arrangementId = workspace.projectArrangementId(projectId);
      if (!arrangementId) {
        return { ok: false, absence: 'none', result: { success: false, action, message: 'This project has no arrangement yet.', error: 'no_arrangement' } };
      }
      return {
        ok: true,
        projectId,
        arrangementId,
        store: {
          kind: 'legacy',
          load: () => workspace.load(projectId, arrangementId),
          catalog: () => workspace.catalog(projectId),
          undoState: () => workspace.undoState(projectId, arrangementId),
          apply: async (_action, ops, label) => ({ ok: true, result: workspace.apply(projectId, arrangementId, ops, 'edit', label) }),
        },
      };
    },
  };
}
