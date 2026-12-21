import {
  createScene,
  type Scene,
  type ChordSymbol,
  type Key,
  type LoopProject,
} from '../../models/LoopProject';
import type { LoopProjectServiceCore } from '../loop-project-service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Scene + chord-progression methods (updateTempo, getProject,
 * reloadChordProgression, createScene, switchActiveScene, updateChordProgression)
 * for LoopProjectService, extracted as a mixin from loop-project-service.ts
 * (god-file split W8). Reaches shared state and the cross-cluster helpers
 * (recalculateSceneLockedStates, generateTrackContent, scheduleAutoSave,
 * trackToMain) via the protected/public members on LoopProjectServiceCore.
 */
export function SceneChordMethods<TBase extends GConstructor<LoopProjectServiceCore>>(Base: TBase) {
  return class extends Base {

  /**
   * Update the in-memory project tempo without emitting events.
   * Called from LoopWorkstation after handleTempoChange persists to DB.
   * Ensures subsequent project-updated events carry the correct tempo.
   */
  updateTempo(bpm: number): void {
    if (this.currentProject) {
      this.currentProject.tempo = bpm;
      console.log('[LoopProjectService] In-memory tempo updated to:', bpm);
    }
  }

  /**
   * Update the in-memory bar length of a scene without emitting events.
   * Called from LoopWorkstation after scene.setBars persists to DB.
   * Ensures subsequent project-updated events carry the correct bar count.
   *
   * scene:setBars is a main-process IPC that writes the DB + engine deck loop
   * but never touches this renderer-side in-memory model. Without this sync a
   * later project-updated emit (e.g. after adding a track, or the 30s background
   * scan) rebuilds the scene from the stale `bars` and clobbers the optimistic
   * UI value back to the old length — the "16-bar scene shows/previews as 4 bars"
   * desync. Mirrors updateTempo, which solves the same staleness for tempo.
   */
  updateSceneBars(sceneId: string, bars: number): void {
    if (this.currentProject) {
      const scene = this.currentProject.scenes.find(s => s.id === sceneId);
      if (scene) {
        scene.bars = bars;
        console.log(`[LoopProjectService] In-memory bars updated for scene ${sceneId}:`, bars);
      }
    }
  }

  /**
   * Update the in-memory time signature of a scene without emitting events
   * (Migration 078) — the meter twin of updateSceneBars. Called from
   * LoopWorkstation after scene.setTimeSignature persists to DB, so a later
   * project-updated emit doesn't rebuild the scene from a stale meter and
   * clobber the optimistic UI value back.
   *
   * When the persist reported `chordProgressionCleared` (the DB dropped the
   * progression row because the meter actually changed), mirror that here
   * too — otherwise the same stale-emit clobber would resurrect the cleared
   * chords in the UI.
   */
  updateSceneTimeSignature(
    sceneId: string,
    timeSignature: string,
    options?: { chordProgressionCleared?: boolean }
  ): void {
    if (this.currentProject) {
      const scene = this.currentProject.scenes.find(s => s.id === sceneId);
      if (scene) {
        scene.timeSignature = timeSignature;
        if (options?.chordProgressionCleared && scene.chordProgression) {
          scene.chordProgression.chords = [];
          scene.chordProgression.seed = undefined;
        }
        console.log(
          `[LoopProjectService] In-memory time signature updated for scene ${sceneId}:`,
          timeSignature,
          options?.chordProgressionCleared ? '(chord progression cleared)' : ''
        );
      }
    }
  }

  /**
   * Get the current Loop Project
   */
  getProject(): LoopProject | null {
    // CRITICAL: Always recalculate locked states before returning the project
    // This ensures the locked state is correct even if the project was loaded
    // before tryInitializeWithPersistedData() completed
    if (this.currentProject) {
      this.recalculateSceneLockedStates();
    }
    return this.currentProject;
  }

  /**
   * Reload the chord progression from the database when project changes
   */
  async reloadChordProgression(): Promise<void> {
    if (!this.currentProject) {
      return;
    }

    try {
      // Load from database via IPC
      if (typeof window !== 'undefined' && window.electronAPI?.projectBinding) {
        const projectData = await window.electronAPI.projectBinding.getCurrentProject();

        // @ts-expect-error - chordProgression may exist on project but not in type definition
        if (projectData?.success && projectData.project?.chordProgression) {
          // @ts-expect-error - chordProgression property not in strict type definition but exists at runtime
          const cp = projectData.project.chordProgression;

          // Update the current project with new chord progression
          this.currentProject.currentLoop.chordProgression = {
            key: cp.key,
            chords: cp.chords.map((c: any) => `${c.root}:${c.quality}`),
            barsPerChord: cp.barsPerChord || 1,
            locked: cp.locked || false,
            seed: cp.seed || null
          };

          // Emit update event
          this.emit('project-updated', this.currentProject);
          this.emit('chord-progression-updated', this.currentProject.currentLoop.chordProgression.chords);

        }
      }
    } catch (error) {
      console.error('[LoopProjectService] Failed to reload chord progression:', error);
    }
  }

  /**
   * Create a new scene in the project
   */
  async createScene(name: string): Promise<Scene> {
    console.log(`[LoopProjectService] createScene called with name: "${name}"`);

    if (!this.currentProject) {
      throw new Error('[LoopProjectService] Project not initialized. Call initialize() first.');
    }

    // Calculate position for new scene
    const position = this.currentProject.scenes.length;

    // Meter inheritance (Migration 078): the renderer twin of the
    // main-process rule — a new scene takes the ACTIVE scene's time
    // signature (no active scene → '4/4'). The main process re-derives the
    // same value from the DB, so the optimistic in-memory scene and the
    // persisted row agree.
    const activeScene = this.currentProject.activeSceneId
      ? this.currentProject.scenes.find(s => s.id === this.currentProject!.activeSceneId)
      : undefined;
    const inheritedTimeSignature = activeScene?.timeSignature ?? '4/4';

    // Create new scene in memory with intelligent key selection based on previous scenes
    const newScene = createScene(
      name,
      position,
      this.currentProject.id,
      this.currentProject.scenes,
      inheritedTimeSignature
    );

    console.log(`[LoopProjectService] Created scene: ${newScene.name} (${newScene.id}) at position ${position}`);

    // Persist to database via projectBinding if available
    if (typeof window !== 'undefined' && window.electronAPI?.projectBinding?.createScene) {
      try {
        const dbScene = await window.electronAPI.projectBinding.createScene(name, newScene.color);
        console.log(`[LoopProjectService] Scene persisted to database:`, dbScene);

        // Use the database-generated ID and the engine folder id if available
        if (dbScene?.id) {
          newScene.id = dbScene.id;
          newScene.engineFolderId = dbScene.engine_item_id || dbScene.engine_folder_id || null;
          if (typeof dbScene.displayName === 'string' && dbScene.displayName) {
            newScene.displayName = dbScene.displayName;
          }
          if (typeof dbScene.name === 'string' && dbScene.name && !newScene.name) {
            newScene.name = dbScene.name;
          }
        }
      } catch (error) {
        console.error('[LoopProjectService] Failed to persist scene to database:', error);
        // Continue with in-memory scene anyway
      }
    } else {
      console.warn('[LoopProjectService] Database persistence not available, scene exists in memory only');
    }

    // Add to project
    this.currentProject.scenes.push(newScene);

    // Update timestamps
    this.currentProject.updatedAt = new Date();

    // Emit events
    this.emit('scene-created', newScene);
    this.emit('project-updated', this.currentProject);
    this.scheduleAutoSave();

    console.log(`[LoopProjectService] ✓ Scene created successfully: ${newScene.name}`);

    return newScene;
  }

  /**
   * Create a TRANSITION scene (transition-as-scene, Migration 073) that bridges
   * fromSceneId → toSceneId in the target scene's key AND time signature
   * (Migration 078 — the main-process service stamps the TARGET scene's meter
   * onto the transition row). Unlike createScene, the transition scene
   * (including its generated contract) is built entirely in the main process,
   * so we don't construct an in-memory Scene here — the caller is expected to
   * call reloadTracks() afterwards to pull it (target meter included, via row
   * hydration) into project.scenes; there is no local model to stamp.
   *
   * Returns the new scene's DB id and whether the contract was partial (the LLM
   * was unavailable so a deterministic fallback progression was used).
   */
  async createTransitionScene(
    fromSceneId: string,
    toSceneId: string,
    barLength: number
  ): Promise<{ id: string; partial: boolean }> {
    if (!this.currentProject) {
      throw new Error('[LoopProjectService] Project not initialized. Call initialize() first.');
    }
    if (typeof window === 'undefined' || !window.electronAPI?.projectBinding?.createTransitionScene) {
      throw new Error('[LoopProjectService] createTransitionScene IPC unavailable');
    }

    const result = await window.electronAPI.projectBinding.createTransitionScene(
      fromSceneId,
      toSceneId,
      barLength
    );
    if (!result?.success || !result.scene) {
      throw new Error(result?.error || 'Failed to create transition scene');
    }

    console.log(
      `[LoopProjectService] Transition scene created: ${result.scene.id} ` +
        `(${result.scene.key}, ${result.scene.barLength} bars, partial=${result.partial})`
    );

    // The caller reloads scenes from the DB; emit so listeners refresh.
    this.emit('project-updated', this.currentProject);
    return { id: result.scene.id, partial: !!result.partial };
  }

  /**
   * Switch the active scene
   */
  async switchActiveScene(sceneId: string): Promise<void> {
    console.log(`[LoopProjectService] switchActiveScene called with sceneId: ${sceneId}`);

    if (!this.currentProject) {
      throw new Error('[LoopProjectService] Project not initialized.');
    }

    // Validate scene exists
    const scene = this.currentProject.scenes.find(s => s.id === sceneId);
    if (!scene) {
      throw new Error(`[LoopProjectService] Scene ${sceneId} not found.`);
    }

    // Persist active scene change to database first
    if (typeof window !== 'undefined' && window.electronAPI?.projectBinding?.switchActiveScene) {
      try {
        const success = await window.electronAPI.projectBinding.switchActiveScene(sceneId);
        if (success) {
          console.log(`[LoopProjectService] Active scene persisted to database: ${sceneId}`);
        } else {
          console.warn('[LoopProjectService] Failed to persist active scene change to database');
        }
      } catch (error) {
        console.error('[LoopProjectService] Error persisting active scene:', error);
        // Continue with in-memory update anyway
      }
    }

    // Switch active scene in memory
    const previousSceneId = this.currentProject.activeSceneId;
    this.currentProject.activeSceneId = sceneId;

    console.log(`[LoopProjectService] Switched active scene from ${previousSceneId} to ${sceneId}`);

    // Get tracks for this scene
    const sceneTracks = this.currentProject.currentLoop.tracks.filter(t => t.sceneId === sceneId);

    // Determine if this scene's chord progression should be locked (has tracks)
    const shouldBeLocked = sceneTracks.length > 0;

    // Update currentLoop to reflect new active scene (for backward compatibility)
    this.currentProject.currentLoop.chordProgression = {
      ...scene.chordProgression,
      // Ensure locked state reflects whether this scene has tracks
      locked: scene.chordProgression?.locked ?? shouldBeLocked
    };

    // Also update the scene's locked state if it wasn't set
    if (scene.chordProgression && scene.chordProgression.locked === undefined) {
      scene.chordProgression.locked = shouldBeLocked;
    }

    console.log(`[LoopProjectService] Scene ${scene.name} has ${sceneTracks.length} tracks, locked: ${this.currentProject.currentLoop.chordProgression.locked}`);
    console.log(`[LoopProjectService] Active scene has ${sceneTracks.length} tracks`);

    // Update timestamps
    this.currentProject.updatedAt = new Date();

    // Emit events
    this.emit('scene-switched', { from: previousSceneId, to: sceneId });
    this.emit('project-updated', this.currentProject);
    this.scheduleAutoSave();

    console.log(`[LoopProjectService] ✓ Active scene switched to: ${scene.name}`);
  }

  /**
   * Update chord progression
   * @param chords - New chord symbols
   * @param key - New key
   * @param sceneId - Optional scene ID to update (for deck-specific updates). If not provided, updates active scene.
   */
  async updateChordProgression(chords?: ChordSymbol[], key?: Key, sceneId?: string): Promise<void> {
    console.log('[LoopProjectService] updateChordProgression called', {
      hasChords: !!chords,
      hasKey: !!key,
      explicitSceneId: sceneId,
      hasCurrentProject: !!this.currentProject
    });

    if (!this.currentProject) {
      console.warn('[LoopProjectService] updateChordProgression - no current project, returning early');
      return;
    }

    // Track whether this is a deck-specific update (explicit sceneId passed)
    const isDeckSpecific = !!sceneId;

    // Determine which scene to update
    // Priority: explicit sceneId > activeSceneId > first scene (fallback)
    const targetSceneId = sceneId
      || this.currentProject.activeSceneId
      || this.currentProject.scenes?.[0]?.id
      || null;

    console.log('[LoopProjectService] updateChordProgression - scene resolution', {
      explicitSceneId: sceneId,
      activeSceneId: this.currentProject.activeSceneId,
      firstSceneId: this.currentProject.scenes?.[0]?.id,
      scenesCount: this.currentProject.scenes?.length || 0,
      targetSceneId
    });

    // Find the target scene
    const sceneToUpdate = targetSceneId
      ? this.currentProject.scenes?.find(s => s.id === targetSceneId)
      : undefined;

    console.log('[LoopProjectService] updateChordProgression - sceneToUpdate:', sceneToUpdate ? sceneToUpdate.id : 'NOT FOUND');

    // Get tracks for the target scene only
    const sceneTracks = this.currentProject.currentLoop.tracks.filter(
      t => t.sceneId === targetSceneId
    );

    // Check if the SCENE's chord progression is locked (not project-level)
    // Only block if the scene has tracks AND its progression is locked
    const sceneProgression = sceneToUpdate?.chordProgression;
    if (sceneProgression?.locked && sceneTracks.length > 0) {
      throw new Error('Cannot change chord progression while tracks exist in this scene. Remove all tracks first.');
    }

    // Block chord changes while any scene track is generating MIDI
    const isAnyTrackGenerating = sceneTracks.some(t => t.ui.generating);
    if (isAnyTrackGenerating) {
      throw new Error('Cannot change chord progression while tracks are generating. Wait for generation to complete.');
    }

    // Track the old values for comparison (use scene values if available)
    const oldChords = sceneProgression ? [...sceneProgression.chords] : [];
    const oldKey = sceneProgression ? { ...sceneProgression.key } : { tonic: 'C', mode: 'major' as const };

    // Update the target scene's chord progression ONLY (not project-level)
    if (sceneToUpdate) {
      if (chords) {
        sceneToUpdate.chordProgression.chords = chords;
      }
      if (key) {
        sceneToUpdate.chordProgression.key = key;
      }
      sceneToUpdate.chordProgression.seed = Math.floor(Math.random() * 1000000);

      console.log('[LoopProjectService] Updated scene chord progression:', {
        sceneId: sceneToUpdate.id,
        sceneName: sceneToUpdate.name,
        key: sceneToUpdate.chordProgression.key,
        chords: sceneToUpdate.chordProgression.chords.slice(0, 4),
        explicitSceneId: sceneId || 'none (using active)'
      });

      // CRITICAL: Persist scene chord progression to database immediately
      // This prevents the chord progression from being lost when addTrack reloads from DB
      console.log('[LoopProjectService] 🎹 About to save chord progression - checking API availability:', {
        hasWindow: typeof window !== 'undefined',
        hasElectronAPI: !!(typeof window !== 'undefined' && window.electronAPI),
        hasProjectBinding: !!(typeof window !== 'undefined' && window.electronAPI?.projectBinding),
        hasSaveFunc: !!(typeof window !== 'undefined' && window.electronAPI?.projectBinding?.saveSceneChordProgression)
      });

      if (typeof window !== 'undefined' && window.electronAPI?.projectBinding?.saveSceneChordProgression) {
        try {
          // Convert chords to the format expected by the database
          const formattedChords = sceneToUpdate.chordProgression.chords.map((chord, index) => {
            if (typeof chord === 'string') {
              const parts = chord.split(':');
              return {
                root: parts[0] || chord,
                quality: parts[1] || 'maj',
                position: index
              };
            }
            return { root: 'C', quality: 'maj', position: index };
          });

          console.log('[LoopProjectService] 🎹 Calling saveSceneChordProgression with:', {
            sceneId: sceneToUpdate.id,
            key: sceneToUpdate.chordProgression.key,
            chordsPreview: formattedChords.slice(0, 4).map(c => `${c.root}:${c.quality}`)
          });

          await window.electronAPI.projectBinding.saveSceneChordProgression({
            sceneId: sceneToUpdate.id,
            chordProgression: {
              key: sceneToUpdate.chordProgression.key,
              chords: formattedChords,
              barsPerChord: sceneToUpdate.chordProgression.barsPerChord || 1,
              locked: sceneToUpdate.chordProgression.locked || false,
              seed: sceneToUpdate.chordProgression.seed
            }
          });
          console.log('[LoopProjectService] ✅ Scene chord progression saved to database');
        } catch (error) {
          console.error('[LoopProjectService] ❌ Failed to save scene chord progression to database:', error);
        }
      } else {
        console.warn('[LoopProjectService] ⚠️ Cannot save chord progression - API not available!');
      }
    } else {
      console.warn('[LoopProjectService] updateChordProgression - NO SCENE TO UPDATE!', {
        targetSceneId,
        availableScenes: this.currentProject.scenes?.map(s => s.id) || []
      });
    }

    // Update project-level progression for backwards compatibility:
    // - Do NOT update if this is a deck-specific update (explicit sceneId passed)
    //   This ensures deck A's shuffle doesn't affect deck B's display
    // - DO update if no explicit sceneId (legacy single-deck behavior)
    if (!isDeckSpecific) {
      const progression = this.currentProject.currentLoop.chordProgression;
      if (chords) {
        progression.chords = chords;
      }
      if (key) {
        progression.key = key;
      }
      progression.seed = Math.floor(Math.random() * 1000000);
    }

    // Track and log chord progression change
    const newChords = sceneToUpdate?.chordProgression.chords || chords || [];
    const newKey = sceneToUpdate?.chordProgression.key || key || oldKey;
    const chordChangeData = {
      oldProgression: oldChords.filter((c: string, i: number, arr: string[]) => i === 0 || c !== arr[i - 1]),
      newProgression: newChords.filter((c: string, i: number, arr: string[]) => i === 0 || c !== arr[i - 1]),
      oldKey,
      newKey,
      trigger: 'manual_refresh',
      targetSceneId,
      affectedTracks: sceneTracks.map(t => t.id)
    };
    console.log('[LOOP-TRACK] Chord Progression Changed:', chordChangeData);
    await this.trackToMain('track-chord-change', chordChangeData);

    this.currentProject.updatedAt = new Date();

    this.emit('chord-progression-updated', newChords);
    this.emit('project-updated', this.currentProject);
    this.scheduleAutoSave();

    // Regenerate only tracks in the target scene with new progression
    console.log(`[LoopProjectService] Starting parallel generation for ${sceneTracks.length} tracks in scene ${targetSceneId}`);
    await Promise.all(
      sceneTracks.map(track =>
        this.generateTrackContent(track.id)
      )
    );

    // NOTE: Chord progression is already saved via saveSceneChordProgression() above.
    // DO NOT call saveProjectState() here - it would overwrite with stale currentLoop.chordProgression
  }
  };
}
