import { createAudioTrack, type AudioTrack } from '../../models/LoopProject';
import type { LoopProjectServiceCore } from '../loop-project-service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Audio-track CRUD methods (Migration 009) for LoopProjectService, extracted as
 * a mixin from loop-project-service.ts (god-file split W8). Reaches shared state
 * and the cross-cluster helpers (ensureSceneFolderExists, isMCPAvailable,
 * scheduleAutoSave, …) via the protected members on LoopProjectServiceCore.
 */
export function AudioTrackMethods<TBase extends GConstructor<LoopProjectServiceCore>>(Base: TBase) {
  return class extends Base {

  /**
   * Add a new audio track to the project with engine binding
   * Creates a track in engine inside the active scene's folder, then creates the AudioTrack
   * @param description - User's description/prompt for audio generation
   * @param sceneId - Optional scene ID to add track to (for deck-specific track creation)
   * @returns The created AudioTrack with engine binding
   */
  async addAudioTrack(description: string, sceneId?: string): Promise<AudioTrack> {
    console.log(`[LoopProjectService] addAudioTrack called with description: "${description}", sceneId: ${sceneId || 'none (using active)'}`);

    if (!this.currentProject) {
      throw new Error('[LoopProjectService] Project not initialized. Call initialize() first.');
    }

    // Ensure audioTracks array exists
    if (!this.currentProject.audioTracks) {
      this.currentProject.audioTracks = [];
    }

    // Use explicit sceneId (from deck) if provided, otherwise use project's active scene
    const targetSceneId = sceneId || this.currentProject.activeSceneId;
    console.log(`[LoopProjectService] Audio track target scene: explicit=${sceneId}, active=${this.currentProject.activeSceneId}, using=${targetSceneId}`);

    // Get target scene for engine folder binding
    const activeScene = this.currentProject.scenes.find(s => s.id === targetSceneId);
    if (!activeScene) {
      throw new Error(`[LoopProjectService] Scene not found: ${targetSceneId}. Cannot create audio track.`);
    }

    // Get a color for the new track
    const colors = ['#FF6B6B', '#4ECDC4', '#45B7D1', '#FFA07A', '#98D8C8', '#F7DC6F', '#BB8FCE', '#85C1E2'];
    const color = colors[this.currentProject.audioTracks.length % colors.length];

    // Create the audio track object
    const audioTrack = createAudioTrack(description, color);
    audioTrack.sceneId = targetSceneId ?? undefined;
    console.log(`[LoopProjectService] Audio track ${audioTrack.id} assigned to scene: ${targetSceneId}`);

    // Create corresponding engine track if MCP is available
    if (this.isMCPAvailable()) {
      try {
        // IMPORTANT: Ensure scene folder exists before adding track (same as addTrack)
        console.log(`[LoopProjectService] Active scene before ensureSceneFolderExists (audio):`, {
          id: activeScene.id,
          name: activeScene.name,
          engineFolderId: activeScene.engineFolderId
        });
        const folderGuid = await this.ensureSceneFolderExists(activeScene);
        console.log(`[LoopProjectService] Active scene after ensureSceneFolderExists (audio):`, {
          id: activeScene.id,
          name: activeScene.name,
          engineFolderId: activeScene.engineFolderId
        });
        audioTrack.parentFolderGuid = folderGuid || undefined;
        console.log(`[LoopProjectService] Audio track ${audioTrack.id} parent folder GUID: ${audioTrack.parentFolderGuid}`);

        // Generate unique track name (same pattern as synth tracks)
        const timestamp = Date.now();
        const randomId = Math.random().toString(36).substring(2, 8);
        const trackName = `sas_audio_${randomId}-${timestamp}`;

        // Always create track first using dsl_track_create
        console.log(`[LoopProjectService] Creating audio track with dsl_track_create: ${trackName}`);
        const createResult = await this.mcpClient!.callTool('dsl_track_create', {
          name: trackName,
          role: null
        });
        console.log(`[LoopProjectService] dsl_track_create result:`, JSON.stringify(createResult, null, 2));

        // If we have a folder/scene ID and track was created, add it to the scene
        if (folderGuid && createResult?.success && createResult?.result?.[0]?.text) {
          try {
            const parsed = JSON.parse(createResult.result[0].text);
            const newTrackId = parsed.changes?.trackId || parsed.targets?.[0]?.id;
            if (newTrackId) {
              console.log(`[LoopProjectService] Adding audio track ${newTrackId} to scene ${folderGuid}`);
              const addToSceneResult = await this.mcpClient!.callTool('scene_add_track', {
                sceneId: folderGuid,
                trackId: newTrackId
              });
              console.log(`[LoopProjectService] scene_add_track result:`, JSON.stringify(addToSceneResult, null, 2));
            } else {
              console.warn(`[LoopProjectService] Could not get audio track ID from create result, track not added to scene`);
            }
          } catch (e) {
            console.warn(`[LoopProjectService] Error adding audio track to scene:`, e);
          }
        }

        // Parse result to get track info
        let trackInfo: { index: number; name: string; guid?: string } | null = null;
        if (createResult?.success && createResult?.result?.[0]?.text) {
          try {
            const parsed = JSON.parse(createResult.result[0].text);
            if (parsed.success === true) {
              if (parsed.targets && parsed.targets[0]) {
                trackInfo = {
                  index: parsed.targets[0].index,
                  name: parsed.targets[0].name || trackName,
                  guid: parsed.targets[0].guid
                };
              } else if (parsed.changes) {
                trackInfo = {
                  index: parsed.changes.trackIndex ?? parsed.changes.position ?? 0,
                  name: parsed.changes.name || trackName,
                  guid: parsed.changes.trackGuid ?? parsed.changes.guid
                };
              }
            }
          } catch (e) {
            console.error('[LoopProjectService] Failed to parse track create result:', e);
          }
        }

        // Store engine track binding
        if (trackInfo) {
          audioTrack.engineTrack = {
            trackIndex: trackInfo.index,
            trackGuid: trackInfo.guid || null,
            trackName: trackInfo.name
          };
          console.log(`[LoopProjectService] Audio track engine binding:`, audioTrack.engineTrack);
        } else {
          // Use defaults if parsing failed
          audioTrack.engineTrack = {
            trackIndex: this.currentProject.audioTracks.length,
            trackGuid: null,
            trackName: trackName
          };
          console.log(`[LoopProjectService] Audio track using default engine binding:`, audioTrack.engineTrack);
        }
      } catch (error) {
        console.error('[LoopProjectService] Failed to create engine track for audio:', error);
        throw new Error('Failed to create engine track for audio track');
      }
    } else {
      throw new Error('Cannot create audio track: engine connection not available');
    }

    // Add to project's audio tracks (only after engine creation succeeds)
    this.currentProject.audioTracks.push(audioTrack);

    // Emit events
    this.emit('audio-track-added', audioTrack);
    this.emit('project-updated', this.currentProject);

    return audioTrack;
  }

  /**
   * Update an existing audio track
   * @param trackId - The audio track ID
   * @param updates - Partial updates to apply
   */
  async updateAudioTrack(trackId: string, updates: Partial<AudioTrack>): Promise<void> {
    console.log(`[LoopProjectService] updateAudioTrack called for track: ${trackId}`);

    if (!this.currentProject) {
      throw new Error('[LoopProjectService] Project not initialized');
    }

    const trackIndex = this.currentProject.audioTracks?.findIndex(t => t.id === trackId) ?? -1;
    if (trackIndex === -1) {
      throw new Error(`[LoopProjectService] Audio track ${trackId} not found`);
    }

    // Apply updates
    const track = this.currentProject.audioTracks[trackIndex];
    Object.assign(track, updates);
    track.updatedAt = new Date();

    // Emit events
    this.emit('audio-track-updated', track);
    this.emit('project-updated', this.currentProject);
  }

  /**
   * Toggle mute state for an audio track
   * @param trackId - The audio track ID
   */
  async toggleAudioTrackMute(trackId: string): Promise<void> {
    console.log(`[LoopProjectService] toggleAudioTrackMute called for track: ${trackId}`);

    if (!this.currentProject) {
      throw new Error('[LoopProjectService] Project not initialized');
    }

    const track = this.currentProject.audioTracks?.find(t => t.id === trackId);
    if (!track) {
      throw new Error(`[LoopProjectService] Audio track ${trackId} not found`);
    }

    // Toggle mute
    track.ui.muted = !track.ui.muted;
    track.updatedAt = new Date();

    // Persist the change
    await this.updateAudioTrack(trackId, { ui: track.ui });
  }

  /**
   * Get audio tracks for the active scene
   * @returns Array of audio tracks belonging to the active scene
   */
  getActiveSceneAudioTracks(): AudioTrack[] {
    if (!this.currentProject) {
      return [];
    }

    const activeSceneId = this.currentProject.activeSceneId;
    if (!activeSceneId) {
      return this.currentProject.audioTracks || [];
    }

    return (this.currentProject.audioTracks || []).filter(t => t.sceneId === activeSceneId);
  }
  };
}
