/**
 * Animate — the cross-track animation surface (SDK 2.64.0). THE deliberate,
 * single, capability-gated exception to the ownership model: a plugin
 * declaring `capabilities.crossTrackAutomation` (the built-in Animate panel)
 * may animate tracks it does not own, but ONLY through this declarative
 * surface. The mixin validates every spec, compiles it to deterministic
 * engine configs (animate-compiler.ts), and pushes them; nothing here
 * unlocks any direct per-track mutator.
 *
 * Lifecycle contract (the panelBus blob discipline, verbatim):
 *   - blob (`plugin_data` scene/'animate') = the user's specs, nothing else
 *   - every push re-derives scene shape (barQn/loopLengthQn/bpm) + listen
 *     onsets from the DB — clones, regenerated MIDI, and bar/meter edits
 *     self-heal on the next refresh
 *   - the pushState sidecar records which engine slots were last touched so
 *     delete/retarget can CLEAR them without ever creating idle plugins on
 *     never-touched tracks
 *   - amount 0 keeps configs (engine plugins idle) so settings survive
 *     toggling; removal idles the mechanism and clears curves
 */

import {
  PluginError,
  type AnimateState,
  type AnimateTrackRef,
  type AnimationInfo,
  type AnimationSpec,
} from '../../../shared/types/plugin-sdk.types';
import {
  ANIMATE_KEY,
  ANIMATE_PUSH_STATE_KEY,
  clearPushForSlot,
  compileAnimation,
  findSlotConflict,
  ghostGrid,
  slotForType,
  validateAnimationSpec,
  type AnimateBlob,
  type AnimatePush,
  type AnimateSceneShape,
  type AnimateSlot,
} from '../animate-compiler';
import { scheduleProjectSave } from '../debounced-project-save';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

export interface AnimatePushStateBlob {
  version: 1;
  pushed: Record<
    string,
    { slots: Array<{ trackDbId: string; slot: AnimateSlot }>; onsetCount?: number }
  >;
}

interface SceneTrackRow {
  id: string;
  display_name: string | null;
  engine_track_id: string | null;
}

export function AnimateMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {
    // -----------------------------------------------------------------------
    // SDK surface
    // -----------------------------------------------------------------------

    /** Specs + resolved census. Cheap read — no engine traffic, no pushes. */
    async getAnimateState(sceneId: string): Promise<AnimateState> {
      this.assertCapability('crossTrackAutomation');
      const blob = this.animateReadBlob(sceneId);
      const pushState = this.animateReadPushState(sceneId);
      const known = this.animateSceneTrackRows(sceneId);
      return {
        animations: (blob?.animations ?? []).map((spec) =>
          this.animateInfoFor(spec, known, pushState)
        ),
      };
    }

    /**
     * Upsert one animation (full-spec replace by `spec.id`) and push its
     * compiled configs. Validation order: structure → targets/sources exist
     * in the scene → slot conflicts → freeze gate — each failing loudly with
     * the reason, never a silent partial apply.
     */
    async setAnimation(sceneId: string, spec: AnimationSpec): Promise<AnimateState> {
      this.assertCapability('crossTrackAutomation');
      this.animateAssertScene(sceneId);
      validateAnimationSpec(spec);

      const known = this.animateSceneTrackRows(sceneId);
      const missingTargets = spec.targets.filter((t) => !known.has(t));
      if (missingTargets.length > 0) {
        throw new PluginError(
          'VALIDATION_ERROR',
          `Animation targets not found in this scene: ${missingTargets.join(', ')}`
        );
      }
      const missingSources = (spec.listen?.sources ?? []).filter((s) => !known.has(s));
      if (missingSources.length > 0) {
        throw new PluginError(
          'VALIDATION_ERROR',
          `Listen sources not found in this scene: ${missingSources.join(', ')}`
        );
      }

      const blob = this.animateReadBlob(sceneId) ?? { version: 1 as const, animations: [] };
      const others = blob.animations.filter((a) => a.id !== spec.id);
      const conflict = findSlotConflict(spec, others);
      if (conflict) {
        const claiming = others.find((a) => a.id === conflict.animationId);
        const trackName = known.get(conflict.trackDbId)?.display_name ?? conflict.trackDbId;
        throw new PluginError(
          'VALIDATION_ERROR',
          `'${spec.type}' conflicts with the enabled '${claiming?.type ?? conflict.animationId}' animation on "${trackName}" — ` +
            `both need the track's ${conflict.slot} slot. Disable one or retarget.`
        );
      }

      // Freeze gate: an animation on a frozen track would be inaudible, so
      // the edit lifts the freeze (dsl_sweep precedent). Missing-deps refusal
      // propagates; non-freezable targets (sample/audio) no-op inside.
      if (spec.enabled) {
        await this.animateUnfreezeTargets(spec.targets, known, `add ${spec.type} animation`);
      }

      blob.animations = [...others, spec];
      this.animateWriteBlob(sceneId, blob);
      await this.animateApply(sceneId);
      const engine = await this.getEngine();
      scheduleProjectSave(engine);
      return this.getAnimateState(sceneId);
    }

    /** Remove one animation and clear every slot it had pushed. */
    async removeAnimation(sceneId: string, animationId: string): Promise<AnimateState> {
      this.assertCapability('crossTrackAutomation');
      this.animateAssertScene(sceneId);
      const blob = this.animateReadBlob(sceneId);
      if (blob) {
        blob.animations = blob.animations.filter((a) => a.id !== animationId);
        this.animateWriteBlob(sceneId, blob);
        await this.animateApply(sceneId);
        const engine = await this.getEngine();
        scheduleProjectSave(engine);
      }
      return this.getAnimateState(sceneId);
    }

    /**
     * System-facing re-push (animate rows in the bus-DSP refresh service):
     * scene-explicit and deliberately NOT active-scene-asserted. No-op when
     * nothing is configured.
     */
    async refreshAnimations(sceneId: string): Promise<void> {
      this.assertCapability('crossTrackAutomation');
      const blob = this.animateReadBlob(sceneId);
      const pushState = this.animateReadPushState(sceneId);
      if ((blob?.animations.length ?? 0) === 0 && Object.keys(pushState.pushed).length === 0) return;
      await this.animateApply(sceneId);
    }

    // -----------------------------------------------------------------------
    // Blob + push-state persistence
    // -----------------------------------------------------------------------

    animateReadBlob(sceneId: string): AnimateBlob | null {
      const svc = this.assertDataService();
      const raw = svc.get<AnimateBlob>('scene', sceneId, ANIMATE_KEY);
      if (!raw || raw.version !== 1 || !Array.isArray(raw.animations)) return null;
      return raw;
    }

    animateWriteBlob(sceneId: string, blob: AnimateBlob): void {
      const svc = this.assertDataService();
      svc.set('scene', sceneId, ANIMATE_KEY, blob);
    }

    animateReadPushState(sceneId: string): AnimatePushStateBlob {
      const svc = this.assertDataService();
      const raw = svc.get<AnimatePushStateBlob>('scene', sceneId, ANIMATE_PUSH_STATE_KEY);
      if (!raw || raw.version !== 1 || typeof raw.pushed !== 'object' || raw.pushed === null) {
        return { version: 1, pushed: {} };
      }
      return raw;
    }

    animateWritePushState(sceneId: string, state: AnimatePushStateBlob): void {
      const svc = this.assertDataService();
      svc.set('scene', sceneId, ANIMATE_PUSH_STATE_KEY, state);
    }

    // -----------------------------------------------------------------------
    // Apply — compile everything, clear stale slots, push desired configs
    // -----------------------------------------------------------------------

    /**
     * Recompile ALL enabled animations for the scene and push. Idempotent and
     * cheap (declarative configs, a handful of animations); the diff against
     * pushState exists for CLEARS — a slot that was pushed but is no longer
     * desired gets an idle config, and a slot never touched is never created.
     */
    async animateApply(sceneId: string): Promise<void> {
      if (!this.projectId) return;
      const blob = this.animateReadBlob(sceneId);
      const previous = this.animateReadPushState(sceneId);
      const shape = await this.animateSceneShape(sceneId);
      const known = this.animateSceneTrackRows(sceneId);

      const next: AnimatePushStateBlob = { version: 1, pushed: {} };
      const desired: AnimatePush[] = [];

      for (const spec of blob?.animations ?? []) {
        if (!spec.enabled) continue;
        // Self-heal: drop targets/sources that no longer resolve (deleted or
        // moved tracks) rather than failing the whole scene's refresh.
        const targets = spec.targets.filter((t) => known.has(t));
        if (targets.length === 0) continue;
        const effective: AnimationSpec = { ...spec, targets };

        let onsetsQn: number[] | undefined;
        if (effective.listen) {
          onsetsQn = await this.animateDeriveOnsets(sceneId, effective, shape, known);
        }
        const compiled = compileAnimation(effective, shape, onsetsQn);
        desired.push(...compiled.pushes);
        next.pushed[spec.id] = {
          slots: targets.map((trackDbId) => ({ trackDbId, slot: slotForType(spec.type) })),
          ...(compiled.onsetCount !== undefined ? { onsetCount: compiled.onsetCount } : {}),
        };
      }

      // Clears: previously-pushed (track, slot) pairs nothing claims anymore.
      const desiredKeys = new Set<string>();
      for (const entry of Object.values(next.pushed)) {
        for (const s of entry.slots) desiredKeys.add(`${s.trackDbId}|${s.slot}`);
      }
      const clears: AnimatePush[] = [];
      const clearedKeys = new Set<string>();
      for (const entry of Object.values(previous.pushed)) {
        for (const s of entry.slots) {
          const key = `${s.trackDbId}|${s.slot}`;
          if (!desiredKeys.has(key) && !clearedKeys.has(key)) {
            clearedKeys.add(key);
            clears.push(clearPushForSlot(s.trackDbId, s.slot));
          }
        }
      }

      for (const push of [...clears, ...desired]) {
        await this.animateApplyPush(sceneId, push);
      }
      this.animateWritePushState(sceneId, next);
    }

    async animateApplyPush(sceneId: string, push: AnimatePush): Promise<void> {
      const engineTrackId = await this.animateResolveEngineId(push.trackDbId);
      if (!engineTrackId) {
        console.warn(
          `[PluginHost:${this.pluginId}] animate: no engine track for ${push.trackDbId} (scene ${sceneId}) — skipped`
        );
        return;
      }
      const engine = await this.getEngine();
      let result: { ok: boolean; error?: string };
      switch (push.kind) {
        case 'track-motion':
          result = await engine.setTrackMotion(engineTrackId, push.config);
          break;
        case 'track-duck':
          result = await engine.setTrackSidechain(engineTrackId, push.config);
          break;
        case 'volume-curve':
          result = await engine.setTrackVolumeAutomation(engineTrackId, push.points);
          break;
      }
      if (!result.ok) {
        console.warn(
          `[PluginHost:${this.pluginId}] animate ${push.kind} push failed for ${push.trackDbId}:`,
          result.error
        );
      }
    }

    // -----------------------------------------------------------------------
    // Derivations (DB reads — always fresh, never persisted)
    // -----------------------------------------------------------------------

    async animateSceneShape(_sceneId: string): Promise<AnimateSceneShape> {
      const barQn = 4;
      const loopLengthQn = 0;
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('animate: the music DB rows');
      } catch (error) {
        console.warn(`[PluginHost:${this.pluginId}] animate scene-shape derivation failed:`, error);
      }
      let bpm = 0;
      try {
        const engine = await this.getEngine();
        const result = await engine.transportGetBPM();
        if (result.ok && typeof result.data === 'number' && result.data > 0) bpm = result.data;
      } catch {
        /* fades skip when bpm is unknown; next refresh self-heals */
      }
      return { barQn, loopLengthQn, bpm };
    }

    async animateDeriveOnsets(
      sceneId: string,
      spec: AnimationSpec,
      shape: AnimateSceneShape,
      _known: Map<string, SceneTrackRow>
    ): Promise<number[]> {
      const listen = spec.listen!;
      if (listen.derive === 'ghost-four-floor') return ghostGrid(shape.loopLengthQn, 1);
      if (listen.derive === 'ghost-eighths') return ghostGrid(shape.loopLengthQn, 0.5);
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('animate: the music DB rows');
      } catch (error) {
        console.warn(`[PluginHost:${this.pluginId}] animate onset derivation failed:`, error);
        return [];
      }
    }

    /**
     * Every track in the scene across all three track tables (project-scoped
     * per the house rule) — the validation + census universe. Synchronous
     * like every blob read; returns empty when the DB isn't ready.
     */
    animateSceneTrackRows(_sceneId: string): Map<string, SceneTrackRow> {
      const map = new Map<string, SceneTrackRow>();
      if (!this.projectId) return map;
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('animate: the music DB rows');
      } catch (error) {
        console.warn(`[PluginHost:${this.pluginId}] animate scene-track census failed:`, error);
      }
      return map;
    }

    async animateResolveEngineId(trackDbId: string): Promise<string | null> {
      try {
        const { resolveTrackIdToEngineId } = await import('../../ipc-handlers/track-id-cache');
        const engineId = await resolveTrackIdToEngineId(trackDbId);
        return engineId || null;
      } catch {
        return null;
      }
    }

    async animateUnfreezeTargets(
      targets: string[],
      known: Map<string, SceneTrackRow>,
      editLabel: string
    ): Promise<void> {
      const { autoUnfreezeForSoundEdit } = await import('../track-freeze-service');
      for (const trackDbId of targets) {
        const engineId = known.get(trackDbId)?.engine_track_id;
        if (!engineId) continue;
        // missing_deps refusal propagates (the edit would be inaudible);
        // everything else inside is already best-effort.
        await autoUnfreezeForSoundEdit(engineId, editLabel);
      }
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    animateAssertScene(sceneId: string): void {
      if (!sceneId) {
        throw new PluginError('NO_ACTIVE_SCENE', 'Animate needs a scene id');
      }
      if (this.activeSceneId && sceneId !== this.activeSceneId) {
        throw new PluginError(
          'VALIDATION_ERROR',
          `Animate edits target the active scene (${this.activeSceneId}), got ${sceneId}`
        );
      }
    }

    animateInfoFor(
      spec: AnimationSpec,
      known: Map<string, SceneTrackRow>,
      pushState: AnimatePushStateBlob
    ): AnimationInfo {
      const ref = (dbId: string): AnimateTrackRef => {
        const row = known.get(dbId);
        return { dbId, name: row?.display_name ?? dbId, missing: !row };
      };
      const onsetCount = pushState.pushed[spec.id]?.onsetCount;
      return {
        spec,
        targets: spec.targets.map(ref),
        sources: (spec.listen?.sources ?? []).map(ref),
        ...(onsetCount !== undefined ? { onsetCount } : {}),
      };
    }
  };
}
