/**
 * Project Binding Service: the app's in-memory legacy binding.
 *
 * S-591C (ProjectBindingService split, step 3): every method of the retired music database (D-672) is gone with its
 * store; nothing here reads or writes it. What is left is the in-memory binding (the current legacy project, which the
 * Rust-only app never sets, so it stays null), the bind-window read, the core session's release, and the binding
 * events. A core (.sasproject) project is answered by the core state (core-project-state.ts), never from here.
 */

import { isCoreProjectOpenOrOpening } from '../../main/services/core-project-state';
import { TypedEventEmitter } from '../../types/typed-event-emitter';
import type { ProjectBindingServiceEvents } from '../../types/event-types';

export interface Project {
  id: string;
  engineProjectId: string | null; // the engine's project id
  projectPath: string | null; // the project file path
  name: string;
  tempo: number;
  timeSignatureNum: number;
  timeSignatureDen: number;
  createdAt: string;
  updatedAt: string;
  lastSyncAt: string | null;
  bindingStatus: 'bound' | 'unbound' | 'orphaned';
  activeSceneId: string | null; // Migration 005: Multi-scene support
  targetSceneId: string | null; // Migration 016: Target scene for right deck
  // Migration 011: Strict binding (Migration 033: renamed)
  boundEngineProjectId: string | null;
  boundProjectPath: string | null;
  bindingLocked: boolean;
  // Migration 067: File-bound document model (.sasproj Save / Save As / Open).
  documentPath?: string | null;
  documentId?: string | null;
}

export class ProjectBindingService extends TypedEventEmitter<ProjectBindingServiceEvents> {
  private currentProject: Project | null = null;

  /**
   * Get the currently bound project
   */
  getCurrentProject(): Project | null {
    return this.currentProject;
  }

  /**
   * S-372: the project the app is bound to, for renderer-facing IPC that must answer during the BIND WINDOW.
   * READ-ONLY: it never sets the binding. S-483 (red team B1, re-read S-A): while a core (.sasproject) project is open
   * OR BEING OPENED, no legacy project is "the bound project": null means "no legacy project". The retired music
   * database's `binding_status = 'bound'` fallback went with the store (S-908 had already closed it: D-672).
   */
  resolveBoundProject(): Project | null {
    if (isCoreProjectOpenOrOpening()) return null;
    return this.currentProject;
  }

  /**
   * Trial 1 (2026-11-12): a project of the engine core is open or opening: no legacy project is "the current project".
   * In memory only, and only the core session calls it (core-project-session.ts `applyBinding`). No row is written.
   */
  releaseForCoreProject(target: string): void {
    const was = this.currentProject?.id ?? null;
    this.currentProject = null;
    console.log(`[ProjectBinding] Released ${was ?? '(no project)'} for the engine core project ${target}`);
  }
}

// Export singleton instance
export const projectBindingService = new ProjectBindingService();
