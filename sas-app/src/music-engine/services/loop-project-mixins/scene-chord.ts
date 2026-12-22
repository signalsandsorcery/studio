import {
  createScene,
  type Scene,
  type ChordSymbol,
  type Key,
  type LoopProject,
} from '../../models/LoopProject';
import { chordSlotToString } from '../../../shared/utils/chord-grid';
import type { LoopProjectServiceCore } from '../loop-project-service';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

// Requests on separate workstations must not supersede each other: one table per service, by scene id.
const pendingChordWrite = new WeakMap<object, Map<string, object>>();
const pendingSceneSelection = new WeakMap<object, object>();
export class SceneSelectionSupersededError extends Error {}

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
   * `chordProgressionCleared`: as for updateSceneTimeSignature below.
   */
  updateSceneBars(
    sceneId: string,
    bars: number,
    options?: { chordProgressionCleared?: boolean }
  ): void {
    if (this.currentProject) {
      const scene = this.currentProject.scenes.find(s => s.id === sceneId);
      if (scene) {
        scene.bars = bars;
        if (options?.chordProgressionCleared && scene.chordProgression) {
          scene.chordProgression.chords = [];
          scene.chordProgression.seed = undefined;
        }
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
        const owner = this.currentProject;
        const id = owner.id;
        const scene = owner.activeSceneId;
        const request = Symbol();
        this.chordRead = request;
        const projectData = await window.electronAPI.projectBinding.getCurrentProject();
        if (this.chordRead !== request || this.currentProject !== owner ||
            owner.id !== id || owner.activeSceneId !== scene) return;
        if (!projectData?.success || !projectData.project ||
            (projectData.project.id && projectData.project.id !== id)) return;
        if (this.adoptLoopChords(projectData.project)) {
          this.emit('project-updated', owner);
          if (this.currentProject === owner && this.chordRead === request) {
            this.emit('chord-progression-updated', owner.currentLoop.chordProgression.chords);
          }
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

    const opening = this.observedOpening;
    const owner = this.currentProject;
    const projectId = owner.id;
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

    if (this.observedOpening !== opening || this.currentProject !== owner || owner.id !== projectId) {
      throw new SceneSelectionSupersededError('Scene creation superseded by a new opening.');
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

    const opening = this.observedOpening;
    const owner = this.currentProject;
    const projectId = owner.id;
    const result = await window.electronAPI.projectBinding.createTransitionScene(
      fromSceneId,
      toSceneId,
      barLength
    );
    if (this.observedOpening !== opening || this.currentProject !== owner || owner.id !== projectId) {
      throw new SceneSelectionSupersededError('Transition creation superseded by a new opening.');
    }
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
  async switchActiveScene(sceneId: string, playbackOwner?: number): Promise<void> {
    console.log(`[LoopProjectService] switchActiveScene called with sceneId: ${sceneId}`);

    if (!this.currentProject) {
      throw new Error('[LoopProjectService] Project not initialized.');
    }

    // Validate scene exists
    const scene = this.currentProject.scenes.find(s => s.id === sceneId);
    if (!scene) {
      throw new Error(`[LoopProjectService] Scene ${sceneId} not found.`);
    }

    const project = this.currentProject;
    const request = {};
    const opening = this.observedOpening;
    pendingSceneSelection.set(this, request);
    try {
      const binding = typeof window === 'undefined' ? undefined : window.electronAPI?.projectBinding;
      let accepted = true;
      if (binding?.switchActiveScene) {
        try {
          accepted = (await binding.switchActiveScene(
            sceneId, ...(playbackOwner === undefined ? [] : [playbackOwner]),
          )) === true;
        } catch {
          accepted = false;
        }
      }
      if (this.observedOpening !== opening || pendingSceneSelection.get(this) !== request || this.currentProject !== project ||
          project.scenes.find(candidate => candidate.id === sceneId) !== scene) {
        throw new SceneSelectionSupersededError('Scene selection was superseded.');
      }
      if (!accepted) throw new Error('Scene selection was refused.');
    } finally {
      if (pendingSceneSelection.get(this) === request) pendingSceneSelection.delete(this);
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
   * @param contract - A contract description's genre, written in the SAME save as the key and chords (one undo step,
   *   all or nothing), so the scene never holds a description's key without its genre.
   */
  async updateChordProgression(
    chords?: ChordSymbol[], key?: Key, sceneId?: string, ownsRequest: () => boolean = () => true, contract?: { genre?: string | null; undoStep?: string },
  ): Promise<void> {
    console.log('[LoopProjectService] updateChordProgression called', {
      hasChords: !!chords,
      hasKey: !!key,
      explicitSceneId: sceneId,
      hasCurrentProject: !!this.currentProject
    });

    if (!this.currentProject) {
      throw new Error('No open project for this chord change.');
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

    if (!sceneToUpdate) {
      if (isDeckSpecific || this.currentProject.scenes?.length) {
        throw new Error('The target scene is no longer available.');
      }
      // A scene-less legacy loop has no scene write. Only the local loop is editable.
      if (!ownsRequest()) throw new SceneSelectionSupersededError('Chord change superseded.');
      const local = this.currentProject.currentLoop.chordProgression;
      if (chords) local.chords = [...chords];
      if (key) local.key = { ...key };
      local.seed = Math.floor(Math.random() * 1000000);
      this.emit('project-updated', this.currentProject);
      return;
    }
    const owner = this.currentProject;
    const projectId = owner.id;
    const sceneKey = sceneToUpdate.id;
    const operation = {};
    const opening = this.observedOpening;
    const writes = pendingChordWrite.get(this) ?? new Map<string, object>();
    pendingChordWrite.set(this, writes);
    // A re-read of the same project (500 ms after any edit) builds new scene objects, so the scene is found again
    // by its id. Only another opening, another project, a removed scene, a newer write for this scene or a lost
    // selection supersedes this write: a re-read does not, or a save the store has taken would be thrown away.
    const assertCurrent = (): Scene => {
      const scene = owner.id === projectId ? owner.scenes.find(candidate => candidate.id === sceneKey) : undefined;
      if (this.observedOpening !== opening || this.currentProject !== owner || !scene ||
          writes.get(sceneKey) !== operation || !ownsRequest()) {
        throw new SceneSelectionSupersededError('Chord change superseded by another edit or opening.');
      }
      return scene;
    };
    if (typeof window === 'undefined' || !window.electronAPI?.projectBinding?.saveSceneChordProgression) {
      throw new Error('Chord persistence is unavailable.');
    }
    if (!ownsRequest()) throw new SceneSelectionSupersededError('Chord change superseded.');
    writes.set(sceneKey, operation);
    const next = {
      ...sceneToUpdate.chordProgression,
      chords: [...(chords ?? sceneToUpdate.chordProgression.chords)],
      key: { ...(key ?? sceneToUpdate.chordProgression.key) },
      seed: Math.floor(Math.random() * 1000000),
    };
    // Keep the draft private until the original project's write has succeeded.
    const saved = await window.electronAPI.projectBinding.saveSceneChordProgression({
      sceneId: sceneToUpdate.id,
      chordProgression: {
        ...next,
        barsPerChord: next.barsPerChord || 1,
        locked: next.locked || false,
        chords: next.chords.map((chord, position) => {
          // A slot is a string here when the page made it, and the document's own { root, quality } when the
          // chords were written from outside the page (an agent's tool) and adopted on a reload. Both are kept as
          // they are: a slot the page did not touch is never rewritten to another chord.
          const [root, quality] = chordSlotToString(chord).split(':');
          return { root: root || 'C', quality: quality ?? 'maj', position };
        }),
      },
      ...(contract?.genre !== undefined ? { genre: contract.genre } : {}),
      ...(contract?.undoStep !== undefined ? { undoStep: contract.undoStep } : {}),
    });
    const written = assertCurrent();
    if (saved?.success !== true) throw new Error(saved?.error || 'Chord change was not accepted.');
    written.chordProgression = next;
    if (contract?.genre !== undefined) written.genre = contract.genre;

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
    const newChords = written.chordProgression.chords || chords || [];
    const newKey = written.chordProgression.key || key || oldKey;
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
    assertCurrent();

    this.currentProject.updatedAt = new Date();

    this.emit('chord-progression-updated', newChords);
    assertCurrent();
    this.emit('project-updated', owner);
    assertCurrent();
    this.scheduleAutoSave();

    // Regenerate only tracks in the target scene with new progression
    console.log(`[LoopProjectService] Starting parallel generation for ${sceneTracks.length} tracks in scene ${targetSceneId}`);
    await Promise.all(
      sceneTracks.map(track => {
        assertCurrent();
        if (!owner.currentLoop.tracks.includes(track) || track.sceneId !== targetSceneId) return;
        return this.generateTrackContent(track.id);
      })
    );

    // NOTE: Chord progression is already saved via saveSceneChordProgression() above.
    // DO NOT call saveProjectState() here - it would overwrite with stale currentLoop.chordProgression
  }
  };
}
