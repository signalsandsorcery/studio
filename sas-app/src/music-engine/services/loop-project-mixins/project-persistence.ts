import { createLoopProject, type LoopProject } from '../../models/LoopProject';
import type { LoopProjectServiceCore } from '../loop-project-service';
import {
  DEBUG_LOOP_PROJECT_SERVICE,
  loadLoopProject,
  getAllLoopProjects,
  deleteLoopProject,
  loopProjectExists,
  updateLoopProjectMetadata,
} from './shared';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Project-lifecycle / persistence methods (loadProject, getAllProjects,
 * deleteProject, projectExists, updateProjectMetadata, newProject,
 * setAutoSave) for LoopProjectService, extracted as a mixin
 * from loop-project-service.ts (god-file split W8). The database accessors live
 * in ./shared; saveProject / scheduleAutoSave stay in Core
 * (called from many groups) and are reached via protected members.
 */
export function ProjectPersistenceMethods<TBase extends GConstructor<LoopProjectServiceCore>>(Base: TBase) {
  return class extends Base {

  /**
   * Load a project from the database
   */
  async loadProject(projectId: string): Promise<LoopProject> {
    const project = loadLoopProject(projectId);

    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }

    // Clear current project
    this.clearProject();

    // Set the loaded project as current
    this.currentProject = project;

    this.emit('project-loaded', project);
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Project loaded:', project.id);

    return project;
  }

  /**
   * Get all saved projects
   */
  getAllProjects(): LoopProject[] {
    try {
      return getAllLoopProjects();
    } catch (error) {
      console.error('[LoopProjectService] Failed to get all projects:', error);
      return [];
    }
  }

  /**
   * Delete a saved project
   */
  async deleteProject(projectId: string): Promise<boolean> {
    try {
      const success = deleteLoopProject(projectId);
      if (success) {
        this.emit('project-deleted', projectId);
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Project deleted:', projectId);

        // If deleted project was current, create a new one
        if (this.currentProject?.id === projectId) {
          this.currentProject = createLoopProject('Untitled Project');
          this.emit('project-created', this.currentProject);
        }
      }
      return success;
    } catch (error) {
      console.error('[LoopProjectService] Failed to delete project:', error);
      return false;
    }
  }

  /**
   * Check if a project exists
   */
  projectExists(projectId: string): boolean {
    return loopProjectExists(projectId);
  }

  /**
   * Update project metadata (name, tempo, etc)
   */
  async updateProjectMetadata(updates: Partial<Pick<LoopProject, 'name' | 'tempo' | 'timeSignature'>>): Promise<void> {
    if (!this.currentProject) return;

    const updated = updateLoopProjectMetadata(this.currentProject.id, updates);
    if (updated) {
      this.currentProject = updated;
      this.emit('project-updated', this.currentProject);
      this.scheduleAutoSave();
    }
  }

  /**
   * Create a new project (optionally save current first)
   */
  async newProject(saveCurrentFirst: boolean = true): Promise<void> {
    if (saveCurrentFirst && this.currentProject && this.currentProject.currentLoop.tracks.length > 0) {
      await this.saveProject();
    }

    this.clearProject();
    this.currentProject = createLoopProject('Untitled Project');
    await this.initializeWithDefaultData();
  }

  /**
   * Enable or disable auto-save
   */
  setAutoSave(enabled: boolean): void {
    this.autoSaveEnabled = enabled;

    if (!enabled && this.autoSaveTimeout) {
      clearTimeout(this.autoSaveTimeout);
      this.autoSaveTimeout = null;
    }
  }
  };
}
