import { ipcMain } from 'electron';
import * as path from 'path';
import { getConsistentUserDataPath } from '../../shared/paths';
import { userIntentHandler } from '../services/user-intent';

/**
 * Audio-texture generation + storage-path IPC handlers (audio-texture:generate,
 * audio:getStoragePath). Extracted verbatim from ipc.ts (god-file split W8);
 * relative import paths bumped one level for the new ipc-handlers/ depth.
 */
export function registerAudioTextureHandlers(): void {
  // Audio texture generation handler
  ipcMain.handle('audio-texture:generate', userIntentHandler('audio-texture:generate', async (_, request: {
    bpm: number;
    key: string;
    chords: string[];
    description: string;
    bar_count?: number;
    time_sig?: string;
    negative_prompt?: string;
    sceneId?: string;  // Optional scene ID for filename organization
  }) => {
    try {
      console.log('[IPC] Audio texture generation request:', request);
      // J7 (S-871): on a core project the files go machine-level (no music-DB project row; the package is the core's)
      const { isCoreProjectOpen } = await import('../services/core-project-state');
      if (isCoreProjectOpen()) {
        const { coreGenerateTextureFiles } = await import('../services/core-stems');
        return await coreGenerateTextureFiles(request, request.sceneId);
      }
      const { generateAndSaveAudioTexture } = await import('../services/audio-texture-service');
      const { projectBindingService } = await import('../../music-engine/services/project-binding-service');

      // Get current project info for path and filename construction
      const currentProject = projectBindingService.getCurrentProject();
      const projectPath = currentProject?.projectPath || null;
      const projectId = currentProject?.id || undefined;

      console.log('[IPC] Project context for audio save:', {
        projectPath,
        projectId: projectId?.substring(0, 6) || 'unbound',
        sceneId: request.sceneId?.substring(0, 6) || 'global'
      });

      const result = await generateAndSaveAudioTexture(request, projectPath, projectId, request.sceneId);
      return result;
    } catch (error: unknown) {
      console.error('[IPC] Audio texture generation failed:', error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: errorMessage
      };
    }
  }));

  // Handler to get current audio storage path for display in UI
  ipcMain.handle('audio:getStoragePath', async () => {
    try {
      const { projectBindingService } = await import('../../music-engine/services/project-binding-service');

      // S-372: a read — answered in the bind window too (the DB's bound row before main's cache is set).
      const project = projectBindingService.resolveBoundProject();
      if (project?.projectPath) {
        // Project-relative storage: {projectDir}/raw_audio and {projectDir}/processed_audio
        const projectDir = path.dirname(project.projectPath);
        return {
          success: true,
          path: path.join(projectDir, 'raw_audio'),
          isProjectRelative: true
        };
      }

      // Fallback: app userData - use consistent path for dev/prod
      return {
        success: true,
        path: path.join(getConsistentUserDataPath(), 'audio', 'raw_audio'),
        isProjectRelative: false
      };
    } catch (error) {
      console.error('[IPC] Failed to get audio storage path:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });
}
