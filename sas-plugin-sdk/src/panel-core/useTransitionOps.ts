/**
 * Transition-scene machinery for panel-core panels — crossfade pair + fade
 * creation, group controls, sliders, drift re-sync, and fade curve re-apply.
 * Moved VERBATIM from the synth panel (SynthGeneratorPanel.tsx 715–987,
 * 1148–1235, 1787–1847) with the family-specific pieces routed through the
 * GeneratorPanelAdapter (sound copy/persist, system prompt, note parsing,
 * track naming). Semantics are frozen by the Phase-0 behavior pin.
 *
 * Deliberately NOT rewritten onto the generic group seam (group-meta.ts) —
 * that seam is additive for new families (bass voice groups); migrating
 * crossfades onto it is a contained follow-up.
 *
 * @since SDK 2.35.0
 */

import { storeSoon, type StoreSoon } from '../store-soon';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  PluginHost,
  PluginTrackHandle,
  PluginSceneContext,
  MidiClipData,
} from '../types/plugin-sdk.types';
import {
  EQUAL_POWER_GAIN,
  asCrossfadeMeta,
  soundIdentity,
  buildCrossfadeVolumeCurves,
  type CrossfadeMeta,
  type CrossfadePairMeta,
} from '../crossfade-meta';
import { buildCrossfadeInpaintPrompt } from '../crossfade-inpaint';
import { copyTrackFxBestEffort } from './fx-copy';
import { inOneEdit } from './scene-record';
import {
  asFadeMeta,
  buildFadeVolumeCurve,
  type FadeDirection,
  type FadeGesture,
  type FadeMeta,
  type FadeEntry,
  type GroupFadeEntryOf,
} from '../fade-meta';
import type { CrossfadeSelection } from '../components/CrossfadeModal';
import type { FadeSelection } from '../components/FadeModal';
import type { GeneratorTrackState } from './track-state';
import type { GeneratorPanelAdapter, VerbatimFadeMember } from './adapter.types';
import { panelClipEndSeconds, panelMaxBeats, panelMeter } from './meter';

/** A crossfade pair resolved against live track state (both members present). */
export interface ResolvedCrossfadePair extends CrossfadePairMeta {
  origin: GeneratorTrackState;
  target: GeneratorTrackState;
}

/** A fade (transition orphan) resolved against live track state. */
export interface ResolvedFade extends FadeEntry {
  track: GeneratorTrackState;
}

/** A GROUP fade (verbatim multi-track fade) resolved against live track state. @since SDK 2.41.0 */
export type ResolvedGroupFade = GroupFadeEntryOf<ResolvedFade>;

export interface UseTransitionOpsInputs {
  host: PluginHost;
  adapter: GeneratorPanelAdapter;
  activeSceneId: string | null;
  isConnected: boolean;
  isAuthenticated: boolean;
  sceneContext: PluginSceneContext | null | undefined;
  tracks: GeneratorTrackState[];
  setTracks: React.Dispatch<React.SetStateAction<GeneratorTrackState[]>>;
  loadTracks(incremental?: boolean): Promise<void>;
  setCrossfadePairsMeta: React.Dispatch<React.SetStateAction<CrossfadePairMeta[]>>;
  setFadesMeta: React.Dispatch<React.SetStateAction<FadeEntry[]>>;
  resolvedCrossfadePairs: ResolvedCrossfadePair[];
  resolvedFades: ResolvedFade[];
}

export interface TransitionOps {
  isCreatingCrossfade: boolean;
  isCreatingFade: boolean;
  /** `runHost`: the host of a run that Stop ends (the board hands it on). */
  handleCreateCrossfade(origin: CrossfadeSelection, target: CrossfadeSelection, runHost?: PluginHost): Promise<void>;
  handleCreateFade(
    selection: FadeSelection,
    direction: FadeDirection,
    gesture: FadeGesture,
    runHost?: PluginHost,
  ): Promise<void>;
  handleCrossfadeMute(pair: ResolvedCrossfadePair): void;
  handleCrossfadeSolo(pair: ResolvedCrossfadePair): void;
  handleCrossfadeDelete(pair: ResolvedCrossfadePair): Promise<void>;
  handleCrossfadeSlider(pair: ResolvedCrossfadePair, pos: number): void;
  handleFadeDelete(fade: ResolvedFade): Promise<void>;
  handleFadeSlider(fade: ResolvedFade, pos: number): void;
  /** True while any verbatim group fade is being created. @since SDK 2.41.0 */
  isCreatingGroupFade: boolean;
  /**
   * Verbatim GROUP fade (adapter.transitionGroup families): copy every member
   * of the subject's voice group byte-exact (MIDI + sound + FX — NO LLM) into
   * the transition scene and fade them together. @since SDK 2.41.0
   */
  handleCreateVerbatimGroupFade(subject: FadeSelection, direction: FadeDirection): Promise<void>;
  handleGroupFadeSlider(group: ResolvedGroupFade, pos: number): void;
  handleGroupFadeDelete(group: ResolvedGroupFade): Promise<void>;
}

export function useTransitionOps({
  host,
  adapter,
  activeSceneId,
  isConnected,
  isAuthenticated,
  sceneContext,
  tracks,
  setTracks,
  loadTracks,
  setCrossfadePairsMeta,
  setFadesMeta,
  resolvedCrossfadePairs,
  resolvedFades,
}: UseTransitionOpsInputs): TransitionOps {
  const { identity } = adapter;

  // Engine track ids whose fade volume curve has been applied this session
  // (keyed by engine id so reopen → new ids re-applies; curve isn't engine-persisted).
  const appliedFadeAutomationRef = useRef<Set<string>>(new Set());

  // Apply the crossfade volume automation: origin fades out, target fades in
  // across the loop (equal-power, crossover at sliderPos). Falls back to a static
  // equal-power blend on hosts without setTrackVolumeAutomation.
  const applyCrossfadeAutomation = useCallback(
    async (
      originTrackId: string,
      targetTrackId: string,
      bars: number,
      bpm: number,
      sliderPos: number,
      timeSignature?: string,
      writer: PluginHost = host,
    ): Promise<void> => {
      if (writer.setTrackVolumeAutomation) {
        const curves = buildCrossfadeVolumeCurves(bars, bpm, sliderPos, undefined, timeSignature);
        await writer.setTrackVolumeAutomation(originTrackId, curves.origin);
        await writer.setTrackVolumeAutomation(targetTrackId, curves.target);
      } else {
        await writer.setTrackVolume(originTrackId, EQUAL_POWER_GAIN).catch(() => {});
        await writer.setTrackVolume(targetTrackId, EQUAL_POWER_GAIN).catch(() => {});
      }
    },
    [host],
  );

  // Apply a fade's one-sided volume curve (volume gesture ramps; build stays flat
  // at unity so the notes carry the fade). No-op on hosts without automation.
  const applyFadeAutomation = useCallback(
    async (
      trackId: string,
      direction: FadeDirection,
      bars: number,
      bpm: number,
      sliderPos: number,
      gesture: FadeGesture,
      timeSignature?: string,
      writer: PluginHost = host,
    ): Promise<void> => {
      if (!writer.setTrackVolumeAutomation) return;
      const points = buildFadeVolumeCurve(bars, bpm, direction, sliderPos, gesture, undefined, timeSignature);
      await writer.setTrackVolumeAutomation(trackId, points);
    },
    [host],
  );

  // --- FX copy (best-effort) ---------------------------------------------
  // Layer tracks are created fresh, so the instrument copy alone lands
  // bone-dry — copy the source's FX chain too. The mechanics (feature gate,
  // missing-plugin warning toast, swallow-on-error) live in the shared
  // panel-core helper, which the cross-panel port path uses as well.
  // Deliberately NOT part of the drift re-sync — that re-pushes sound
  // identity only.
  const copyTrackFx = useCallback(
    async (newTrackId: string, sourceDbId: string, writer: PluginHost): Promise<void> => {
      await copyTrackFxBestEffort(writer, newTrackId, sourceDbId);
    },
    [],
  );

  // --- Create a crossfade pair (transition scenes) ----------------------
  // Two tracks share ONE generated MIDI clip: the top wears the ORIGIN scene
  // track's preset, the bottom wears the TARGET's. One-action: generate →
  // create both → write same MIDI → copy sounds → equal-power volumes →
  // persist pairing. LIFO rollback on any failure. Throws so the designer
  // surfaces it.
  const [isCreatingCrossfade, setIsCreatingCrossfade] = useState(false);
  const handleCreateCrossfade = useCallback(
    async (origin: CrossfadeSelection, target: CrossfadeSelection, runHost: PluginHost = host): Promise<void> => {
      const scene = activeSceneId;
      const fromSceneId = sceneContext?.transitionFromSceneId ?? '';
      const toSceneId = sceneContext?.transitionToSceneId ?? '';
      if (!scene) throw new Error('No active scene.');
      if (!isConnected) throw new Error('Systems not connected.');
      if (!isAuthenticated) throw new Error('Please sign in to generate the bridge.');
      if (tracks.length + 2 > identity.maxTracks) {
        throw new Error('Not enough track slots for a crossfade.');
      }

      setIsCreatingCrossfade(true);
      const created: PluginTrackHandle[] = [];
      try {
        const role = target.role ?? origin.role ?? ''; // bridge heads toward the target

        // 1. Generate ONE bridge clip via MIDI INPAINTING: morph the ORIGIN part
        // into the TARGET part across the transition. The harmonic frame is
        // auto-prefixed by generateWithLLM; we add the two endpoint patterns +
        // the morph instruction. Read both patterns before creating the layers.
        const mc = await host.getMusicalContext();
        const [originMidi, targetMidi, originKey, targetKey] = await Promise.all([
          host.readImportableTrackMidi
            ? host.readImportableTrackMidi(origin.dbId)
            : Promise.resolve({ clips: [] }),
          host.readImportableTrackMidi
            ? host.readImportableTrackMidi(target.dbId)
            : Promise.resolve({ clips: [] }),
          host.getSceneKey ? host.getSceneKey(fromSceneId) : Promise.resolve(null),
          host.getSceneKey ? host.getSceneKey(toSceneId) : Promise.resolve(null),
        ]);
        const userPrompt = buildCrossfadeInpaintPrompt({
          role,
          bars: mc.bars,
          originName: origin.name,
          targetName: target.name,
          originKey: originKey ? `${originKey.key} ${originKey.mode}` : null,
          targetKey: targetKey ? `${targetKey.key} ${targetKey.mode}` : null,
          originNotes: originMidi.clips[0]?.notes ?? [],
          targetNotes: targetMidi.clips[0]?.notes ?? [],
        });
        const llm = await runHost.generateWithLLM({
          system: adapter.buildSystemPrompt(host.getValidRoles(), panelMeter(mc)),
          user: userPrompt,
          responseFormat: 'json',
        });
        const parsed = adapter.parseNotesResponse(llm.content);
        if (!parsed || parsed.notes.length === 0) {
          throw new Error('The bridge generator returned no notes.');
        }
        const notes = await host.postProcessMidi(parsed.notes, {
          quantize: true,
          removeOverlaps: true,
        });
        const clip: MidiClipData = {
          startTime: 0,
          endTime: panelClipEndSeconds(mc),
          tempo: mc.bpm,
          notes,
        };

        await inOneEdit(host, async (edit) => {
          // 2. Create the two layer tracks (family default instrument; sound copied below).
          const top = await edit.createTrack({
            name: `${identity.trackNamePrefix}-${Date.now()}-xf-o`,
            ...adapter.createTrackOptions(),
          });
          created.push(top);
          const bottom = await edit.createTrack({
            name: `${identity.trackNamePrefix}-${Date.now()}-xf-t`,
            ...adapter.createTrackOptions(),
          });
          created.push(bottom);
          if (role) {
            await edit.setTrackRole(top.id, role).catch(() => {});
            await edit.setTrackRole(bottom.id, role).catch(() => {});
          }

          // 3. SAME MIDI on both layers.
          await edit.writeMidiClip(top.id, clip);
          await edit.writeMidiClip(bottom.id, clip);

          // 4. Copy each source sound onto its layer (exact sound — no shuffle).
          // The adapter's copySnapshot persists the copy as the layer's durable
          // identity — an unpersisted copy reads as "no sound" forever and gets
          // re-pushed to the engine by the drift re-sync on every panel load.
          const copySound = async (newTrackId: string, sourceDbId: string): Promise<string> => {
            if (!edit.getTrackSound) return 'default';
            const snap = await edit.getTrackSound(sourceDbId);
            if (!snap || snap.kind !== adapter.sound.acceptedSnapshotKind) return 'default';
            return adapter.sound.copySnapshot(newTrackId, snap, edit);
          };
          const originLabel = await copySound(top.id, origin.dbId);
          const targetLabel = await copySound(bottom.id, target.dbId);

          // 4b. Copy each source's FX chain onto its layer (best-effort).
          await copyTrackFx(top.id, origin.dbId, edit);
          await copyTrackFx(bottom.id, target.dbId, edit);

          // 5. Crossfade volume automation (centered slider). Leave unmuted —
          // the point is to hear it.
          await applyCrossfadeAutomation(top.id, bottom.id, mc.bars, mc.bpm, 0.5, mc.timeSignature, edit);

          // 6. Persist the pairing (one key per member, shared groupId).
          const groupId = top.dbId;
          const originMeta: CrossfadeMeta = {
            groupId,
            slot: 'origin',
            partnerDbId: bottom.dbId,
            sourceTrackDbId: origin.dbId,
            sourceSceneId: fromSceneId,
            sourceName: origin.name,
            soundLabel: originLabel,
            sliderPos: 0.5,
          };
          const targetMeta: CrossfadeMeta = {
            groupId,
            slot: 'target',
            partnerDbId: top.dbId,
            sourceTrackDbId: target.dbId,
            sourceSceneId: toSceneId,
            sourceName: target.name,
            soundLabel: targetLabel,
            sliderPos: 0.5,
          };
          await edit.setSceneData(scene, `track:${top.dbId}:crossfade`, originMeta);
          await edit.setSceneData(scene, `track:${bottom.dbId}:crossfade`, targetMeta);
        }, runHost);

        await loadTracks(true);
        host.showToast('success', 'Crossfade created', `${origin.name} → ${target.name}`);
      } catch (err: unknown) {
        // LIFO rollback — delete any track we created.
        for (const h of [...created].reverse()) {
          try {
            await host.deleteTrack(h.id);
          } catch {
            /* best effort */
          }
        }
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        setIsCreatingCrossfade(false);
      }
    },
    [
      host,
      adapter,
      identity,
      activeSceneId,
      isConnected,
      isAuthenticated,
      tracks.length,
      sceneContext,
      applyCrossfadeAutomation,
      loadTracks,
    ],
  );

  // --- Create a fade (transition orphan) --------------------------------
  // A fade is a crossfade with one empty endpoint: ONE generated track that
  // either fades in (target-only) or out (origin-only) across the transition.
  const [isCreatingGroupFade, setIsCreatingGroupFade] = useState(false);
  const [isCreatingFade, setIsCreatingFade] = useState(false);
  const handleCreateFade = useCallback(
    async (
      selection: FadeSelection,
      direction: FadeDirection,
      gesture: FadeGesture,
      runHost: PluginHost = host,
    ): Promise<void> => {
      const scene = activeSceneId;
      const fromSceneId = sceneContext?.transitionFromSceneId ?? '';
      const toSceneId = sceneContext?.transitionToSceneId ?? '';
      if (!scene) throw new Error('No active scene.');
      if (!isConnected) throw new Error('Systems not connected.');
      if (!isAuthenticated) throw new Error('Please sign in to generate the fade.');
      if (tracks.length + 1 > identity.maxTracks) {
        throw new Error('Not enough track slots for a fade.');
      }

      setIsCreatingFade(true);
      const created: PluginTrackHandle[] = [];
      try {
        const role = selection.role ?? '';
        // The source lives in the FROM scene for a fade-out, the TO scene for a fade-in.
        const sourceSceneId = direction === 'out' ? fromSceneId : toSceneId;

        // 1. Generate the part via inpainting with ONE empty endpoint.
        const mc = await host.getMusicalContext();
        const [srcMidi, srcKey] = await Promise.all([
          host.readImportableTrackMidi
            ? host.readImportableTrackMidi(selection.dbId)
            : Promise.resolve({ clips: [] }),
          host.getSceneKey ? host.getSceneKey(sourceSceneId) : Promise.resolve(null),
        ]);
        const srcNotes = srcMidi.clips[0]?.notes ?? [];
        const keyStr = srcKey ? `${srcKey.key} ${srcKey.mode}` : null;
        const userPrompt = buildCrossfadeInpaintPrompt({
          role,
          bars: mc.bars,
          originName: direction === 'out' ? selection.name : 'silence',
          targetName: direction === 'in' ? selection.name : 'silence',
          originKey: direction === 'out' ? keyStr : null,
          targetKey: direction === 'in' ? keyStr : null,
          originNotes: direction === 'out' ? srcNotes : [],
          targetNotes: direction === 'in' ? srcNotes : [],
        });
        const llm = await runHost.generateWithLLM({
          system: adapter.buildSystemPrompt(host.getValidRoles(), panelMeter(mc)),
          user: userPrompt,
          responseFormat: 'json',
        });
        const parsed = adapter.parseNotesResponse(llm.content);
        if (!parsed || parsed.notes.length === 0) {
          throw new Error('The fade generator returned no notes.');
        }
        const notes = await host.postProcessMidi(parsed.notes, {
          quantize: true,
          removeOverlaps: true,
        });
        const clip: MidiClipData = {
          startTime: 0,
          endTime: panelClipEndSeconds(mc),
          tempo: mc.bpm,
          notes,
        };

        await inOneEdit(host, async (edit) => {
          // 2. Create ONE track (family default instrument; sound copied below).
          const track = await edit.createTrack({
            name: `${identity.trackNamePrefix}-${Date.now()}-fade-${direction}`,
            ...adapter.createTrackOptions(),
          });
          created.push(track);
          if (role) await edit.setTrackRole(track.id, role).catch(() => {});

          // 3. MIDI.
          await edit.writeMidiClip(track.id, clip);

          // 4. Copy the source sound (exact sound — no shuffle). copySnapshot
          // persists it as the layer's durable identity for the drift re-sync.
          let soundLabel = 'default';
          if (edit.getTrackSound) {
            const snap = await edit.getTrackSound(selection.dbId);
            if (snap && snap.kind === adapter.sound.acceptedSnapshotKind) {
              soundLabel = await adapter.sound.copySnapshot(track.id, snap, edit);
            }
          }

          // 4b. Copy the source's FX chain onto the layer (best-effort).
          await copyTrackFx(track.id, selection.dbId, edit);

          // 5. One-sided volume curve (centered slider). Mark applied so the load
          // effect doesn't redundantly re-apply.
          await applyFadeAutomation(track.id, direction, mc.bars, mc.bpm, 0.5, gesture, mc.timeSignature, edit);
          appliedFadeAutomationRef.current.add(track.id);

          // 6. Persist the fade metadata (one key for the lone track).
          const meta: FadeMeta = {
            direction,
            gesture,
            sourceTrackDbId: selection.dbId,
            sourceSceneId,
            sourceName: selection.name,
            soundLabel,
            sliderPos: 0.5,
          };
          await edit.setSceneData(scene, `track:${track.dbId}:fade`, meta);
        }, runHost);

        await loadTracks(true);
        host.showToast(
          'success',
          direction === 'in' ? 'Fade in created' : 'Fade out created',
          selection.name,
        );
      } catch (err: unknown) {
        for (const h of [...created].reverse()) {
          try {
            await host.deleteTrack(h.id);
          } catch {
            /* best effort */
          }
        }
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        setIsCreatingFade(false);
      }
    },
    [
      host,
      adapter,
      identity,
      activeSceneId,
      isConnected,
      isAuthenticated,
      tracks.length,
      sceneContext,
      applyFadeAutomation,
      loadTracks,
    ],
  );

  // --- Crossfade group controls -----------------------------------------
  // Mute/solo act on BOTH layers together (group); per-layer volume/pan reuse
  // the normal handlers (members are normal tracks). Delete removes the whole
  // pair + its scene-data keys.
  const handleCrossfadeMute = useCallback((pair: ResolvedCrossfadePair): void => {
    const ids = [pair.origin.handle.id, pair.target.handle.id];
    const next = !pair.origin.runtimeState.muted;
    const show = (on: boolean): void => setTracks(prev => prev.map(t => (ids.includes(t.handle.id) ? { ...t, runtimeState: { ...t.runtimeState, muted: on } } : t)));
    show(next);
    // Refused for one of them: both are as they were, and so is the button.
    void Promise.all(ids.map((id) => host.setTrackMute(id, next))).catch(() => {
      show(!next);
      for (const id of ids) host.setTrackMute(id, !next).catch(() => {});
    });
  }, [host, setTracks]);

  const handleCrossfadeSolo = useCallback((pair: ResolvedCrossfadePair): void => {
    const ids = [pair.origin.handle.id, pair.target.handle.id];
    const next = !pair.origin.runtimeState.solo;
    const show = (on: boolean): void => setTracks(prev => prev.map(t => (ids.includes(t.handle.id) ? { ...t, runtimeState: { ...t.runtimeState, solo: on } } : t)));
    show(next);
    // Refused for one of them: both are as they were, and so is the button.
    void Promise.all(ids.map((id) => host.setTrackSolo(id, next))).catch(() => {
      show(!next);
      for (const id of ids) host.setTrackSolo(id, !next).catch(() => {});
    });
  }, [host, setTracks]);

  const handleCrossfadeDelete = useCallback(
    async (pair: ResolvedCrossfadePair): Promise<void> => {
      const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
      try {
        for (const member of [pair.origin, pair.target]) {
          await edit.deleteTrack(member.handle.id);
          if (activeSceneId) {
            await edit.deleteSceneData(activeSceneId, `track:${member.handle.dbId}:crossfade`);
          }
        }
        setCrossfadePairsMeta((prev) => prev.filter((p) => p.groupId !== pair.groupId));
        setTracks((prev) =>
          prev.filter(
            (t) =>
              t.handle.id !== pair.origin.handle.id && t.handle.id !== pair.target.handle.id,
          ),
        );
        host.showToast('success', 'Crossfade removed');
      } catch (err: unknown) {
        host.showToast(
          'error',
          'Failed to delete crossfade',
          err instanceof Error ? err.message : String(err),
        );
      }
    },
    [host, activeSceneId, setCrossfadePairsMeta, setTracks],
  );

  // Drag the crossfade fader: optimistic UI now, debounced engine apply + persist
  // of sliderPos (recomputes the equal-power curves at the new crossover point).
  const crossfadeSliderTimers = useRef<Record<string, StoreSoon>>({});
  const handleCrossfadeSlider = useCallback(
    (pair: ResolvedCrossfadePair, pos: number): void => {
      const edit = host.asOneUndoStep?.() ?? host; // one press is one Undo step
      setCrossfadePairsMeta((prev) =>
        prev.map((p) => (p.groupId === pair.groupId ? { ...p, sliderPos: pos } : p)),
      );
      crossfadeSliderTimers.current[pair.groupId]?.drop();
      crossfadeSliderTimers.current[pair.groupId] = storeSoon(() => {
        void (async () => {
          const mc = await host.getMusicalContext();
          await applyCrossfadeAutomation(
            pair.origin.handle.id,
            pair.target.handle.id,
            mc.bars,
            mc.bpm,
            pos,
            mc.timeSignature,
            edit,
          ).catch(() => {});
          if (activeSceneId) {
            const sceneData = (await host.getAllSceneData(activeSceneId)) as Record<
              string,
              unknown
            >;
            for (const dbId of [pair.originDbId, pair.targetDbId]) {
              const meta = asCrossfadeMeta(sceneData[`track:${dbId}:crossfade`]);
              if (meta) {
                edit
                  .setSceneData(activeSceneId, `track:${dbId}:crossfade`, { ...meta, sliderPos: pos })
                  .catch(() => {});
              }
            }
          }
        })();
      }, 200);
    },
    [host, activeSceneId, applyCrossfadeAutomation, setCrossfadePairsMeta],
  );

  // --- Fade controls ----------------------------------------------------
  const handleFadeDelete = useCallback(
    async (fade: ResolvedFade): Promise<void> => {
      const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
      try {
        await edit.deleteTrack(fade.track.handle.id);
        if (activeSceneId) {
          await edit.deleteSceneData(activeSceneId, `track:${fade.dbId}:fade`);
        }
        setFadesMeta((prev) => prev.filter((f) => f.dbId !== fade.dbId));
        setTracks((prev) => prev.filter((t) => t.handle.id !== fade.track.handle.id));
        host.showToast('success', 'Fade removed');
      } catch (err: unknown) {
        host.showToast(
          'error',
          'Failed to delete fade',
          err instanceof Error ? err.message : String(err),
        );
      }
    },
    [host, activeSceneId, setFadesMeta, setTracks],
  );

  // Drag the fade slider: optimistic UI now, debounced engine apply + persist of
  // sliderPos (recomputes the one-sided curve at the new fade position).
  const fadeSliderTimers = useRef<Record<string, StoreSoon>>({});
  const handleFadeSlider = useCallback(
    (fade: ResolvedFade, pos: number): void => {
      const edit = host.asOneUndoStep?.() ?? host; // one press is one Undo step
      setFadesMeta((prev) =>
        prev.map((f) => (f.dbId === fade.dbId ? { ...f, meta: { ...f.meta, sliderPos: pos } } : f)),
      );
      fadeSliderTimers.current[fade.dbId]?.drop();
      fadeSliderTimers.current[fade.dbId] = storeSoon(() => {
        void (async () => {
          const mc = await host.getMusicalContext();
          await applyFadeAutomation(
            fade.track.handle.id,
            fade.meta.direction,
            mc.bars,
            mc.bpm,
            pos,
            fade.meta.gesture,
            mc.timeSignature,
            edit,
          ).catch(() => {});
          if (activeSceneId) {
            const sceneData = (await host.getAllSceneData(activeSceneId)) as Record<
              string,
              unknown
            >;
            const meta = asFadeMeta(sceneData[`track:${fade.dbId}:fade`]);
            if (meta) {
              edit
                .setSceneData(activeSceneId, `track:${fade.dbId}:fade`, { ...meta, sliderPos: pos })
                .catch(() => {});
            }
          }
        })();
      }, 200);
    },
    [host, activeSceneId, applyFadeAutomation, setFadesMeta],
  );

  // --- Verbatim GROUP fade (adapter.transitionGroup families) ------------
  // NO LLM: every member of the source voice group is copied byte-exact
  // (MIDI clamped to the transition span + exact sound + FX chain) and the
  // whole group rides ONE fade curve. Gesture is hard-pinned 'volume' —
  // verbatim MIDI carries no compositional build, so a 'build' gesture would
  // not fade at all. No isAuthenticated gate (nothing to generate).
  const handleCreateVerbatimGroupFade = useCallback(
    async (subject: FadeSelection, direction: FadeDirection): Promise<void> => {
      const groupAdapter = adapter.transitionGroup;
      if (!groupAdapter) throw new Error('This panel does not support group fades.');
      const scene = activeSceneId;
      const fromSceneId = sceneContext?.transitionFromSceneId ?? '';
      const toSceneId = sceneContext?.transitionToSceneId ?? '';
      if (!scene) throw new Error('No active scene.');
      if (!isConnected) throw new Error('Systems not connected.');

      // The source group lives in the FROM scene for a fade-out, TO for a fade-in.
      const sourceSceneId = direction === 'out' ? fromSceneId : toSceneId;
      const members = await groupAdapter.expandSubject(sourceSceneId, subject.dbId);
      if (members.length === 0) {
        throw new Error('Nothing to fade — the source group has no members.');
      }
      if (tracks.length + members.length > identity.maxTracks) {
        throw new Error(`Not enough track slots for this fade (needs ${members.length}).`);
      }

      setIsCreatingGroupFade(true);
      const created: Array<{
        handle: PluginTrackHandle;
        member: VerbatimFadeMember;
        soundLabel: string;
      }> = [];
      try {
        const mc = await host.getMusicalContext();
        const sliderPos = groupAdapter.defaultSliderPos?.(direction) ?? 0.5;
        const gesture: FadeGesture = 'volume';
        const clipEnd = panelClipEndSeconds(mc);
        const maxBeats = panelMaxBeats(mc);

        await inOneEdit(host, async (edit) => {
          for (const member of members) {
            // 1. Fresh family track per member.
            const handle = await edit.createTrack({
              name: `${identity.trackNamePrefix}-${Date.now()}-fade-${direction}-v${member.memberIndex}`,
              ...adapter.createTrackOptions(),
            });
            created.push({ handle, member, soundLabel: 'default' });
            const role = member.role ?? subject.role ?? '';
            if (role) await edit.setTrackRole(handle.id, role).catch(() => {});

            // 2. VERBATIM MIDI, value-copied and clamped to the transition span
            // (a shorter source plays once then silence — masked by the fade).
            const srcMidi = edit.readImportableTrackMidi
              ? await edit.readImportableTrackMidi(member.dbId)
              : { clips: [] };
            const srcNotes = srcMidi.clips[0]?.notes ?? [];
            const notes = srcNotes
              .filter((n) => n.startBeat < maxBeats)
              .map((n) => ({
                ...n,
                durationBeats: Math.min(n.durationBeats, maxBeats - n.startBeat),
              }));
            if (notes.length > 0) {
              const clip: MidiClipData = { startTime: 0, endTime: clipEnd, tempo: mc.bpm, notes };
              await edit.writeMidiClip(handle.id, clip);
            }

            // 3. EXACT sound (persisted as durable identity for the drift re-sync).
            if (edit.getTrackSound) {
              const snap = await edit.getTrackSound(member.dbId);
              if (snap && snap.kind === adapter.sound.acceptedSnapshotKind) {
                created[created.length - 1].soundLabel = await adapter.sound.copySnapshot(
                  handle.id,
                  snap,
                  edit,
                );
              }
            }

            // 4. FX chain (best-effort, Feature-A copy).
            await copyTrackFx(handle.id, member.dbId, edit);

            // 5. Shared one-sided curve; mark applied so the load effect skips it.
            await applyFadeAutomation(handle.id, direction, mc.bars, mc.bpm, sliderPos, gesture, mc.timeSignature, edit);
            appliedFadeAutomationRef.current.add(handle.id);
          }

          // 6. Persist metas: one FadeMeta per member sharing groupId (= first
          // copy's dbId), plus the family's own group metas so the Tracks view
          // renders the copies as a proper voice group.
          const groupId = created[0].handle.dbId;
          for (const { handle, member, soundLabel } of created) {
            const meta: FadeMeta = {
              direction,
              gesture,
              sourceTrackDbId: member.dbId,
              sourceSceneId,
              sourceName: member.name,
              soundLabel,
              sliderPos,
              groupId,
              memberIndex: member.memberIndex,
              memberLabel: member.memberLabel,
            };
            await edit.setSceneData(scene, `track:${handle.dbId}:fade`, meta);
          }
          await groupAdapter.writeGroupMetas(
            scene,
            created.map(({ handle, member }) => ({ newDbId: handle.dbId, member })),
            groupId,
            edit,
          );
        }, host.inThisScene?.() ?? host);

        await loadTracks(true);
        host.showToast(
          'success',
          direction === 'in' ? 'Fade in created' : 'Fade out created',
          subject.name,
        );
      } catch (err: unknown) {
        // LIFO rollback — tracks + any metas already written.
        for (const { handle } of [...created].reverse()) {
          try {
            await host.deleteTrack(handle.id);
          } catch {
            /* best effort */
          }
          await host.deleteSceneData(scene, `track:${handle.dbId}:fade`).catch(() => {});
          for (const suffix of groupAdapter.cleanupKeySuffixes) {
            await host.deleteSceneData(scene, `track:${handle.dbId}:${suffix}`).catch(() => {});
          }
        }
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        setIsCreatingGroupFade(false);
      }
    },
    [
      host,
      adapter,
      identity,
      activeSceneId,
      isConnected,
      tracks.length,
      sceneContext,
      applyFadeAutomation,
      copyTrackFx,
      loadTracks,
    ],
  );

  // Drag the group fade slider: optimistic patch of ALL members, one debounce
  // per group, then re-apply the shared curve per member + persist sliderPos.
  const groupFadeSliderTimers = useRef<Record<string, StoreSoon>>({});
  const handleGroupFadeSlider = useCallback(
    (group: ResolvedGroupFade, pos: number): void => {
      const edit = host.asOneUndoStep?.() ?? host; // one press is one Undo step
      setFadesMeta((prev) =>
        prev.map((f) =>
          f.meta.groupId === group.groupId ? { ...f, meta: { ...f.meta, sliderPos: pos } } : f,
        ),
      );
      groupFadeSliderTimers.current[group.groupId]?.drop();
      groupFadeSliderTimers.current[group.groupId] = storeSoon(() => {
        void (async () => {
          const mc = await host.getMusicalContext();
          const sceneData = activeSceneId
            ? ((await host.getAllSceneData(activeSceneId)) as Record<string, unknown>)
            : null;
          for (const member of group.members) {
            await applyFadeAutomation(
              member.track.handle.id,
              group.direction,
              mc.bars,
              mc.bpm,
              pos,
              group.gesture,
              mc.timeSignature,
              edit,
            ).catch(() => {});
            if (activeSceneId && sceneData) {
              const meta = asFadeMeta(sceneData[`track:${member.dbId}:fade`]);
              if (meta) {
                edit
                  .setSceneData(activeSceneId, `track:${member.dbId}:fade`, {
                    ...meta,
                    sliderPos: pos,
                  })
                  .catch(() => {});
              }
            }
          }
        })();
      }, 200);
    },
    [host, activeSceneId, applyFadeAutomation, setFadesMeta],
  );

  const handleGroupFadeDelete = useCallback(
    async (group: ResolvedGroupFade): Promise<void> => {
      const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
      const suffixes = ['fade', ...(adapter.transitionGroup?.cleanupKeySuffixes ?? [])];
      try {
        for (const member of group.members) {
          await edit.deleteTrack(member.track.handle.id);
          if (activeSceneId) {
            for (const suffix of suffixes) {
              await edit
                .deleteSceneData(activeSceneId, `track:${member.dbId}:${suffix}`)
                .catch(() => {});
            }
          }
        }
        setFadesMeta((prev) => prev.filter((f) => f.meta.groupId !== group.groupId));
        const gone = new Set(group.members.map((m) => m.track.handle.id));
        setTracks((prev) => prev.filter((t) => !gone.has(t.handle.id)));
        host.showToast('success', 'Fade removed');
      } catch (err: unknown) {
        host.showToast(
          'error',
          'Failed to delete fade',
          err instanceof Error ? err.message : String(err),
        );
      }
    },
    [host, adapter, activeSceneId, setFadesMeta, setTracks],
  );

  // Auto re-sync drifted source sounds. A crossfade/fade COPIES each source's
  // sound onto its layer at creation; if the user later changes the source
  // track's sound, the transition is stale. Re-read source + layer sounds and,
  // if the source's state-aware identity differs, re-copy it onto the layer
  // AND persist it so the check converges. Runs once per layer↔source
  // membership, not per render — the resolved memos get fresh array identities
  // on EVERY tracks change (volume tick, mute, …).
  const lastResyncKeyRef = useRef('');
  useEffect(() => {
    if (
      !host.getTrackSound ||
      (resolvedCrossfadePairs.length === 0 && resolvedFades.length === 0)
    ) {
      return;
    }
    const resyncKey = [
      ...resolvedCrossfadePairs.map(
        (p) =>
          `${p.origin.handle.dbId}<${p.originSourceDbId}|${p.target.handle.dbId}<${p.targetSourceDbId}`,
      ),
      ...resolvedFades.map((f) => `${f.track.handle.dbId}<${f.meta.sourceTrackDbId}`),
    ].join(',');
    if (resyncKey === lastResyncKeyRef.current) return;
    lastResyncKeyRef.current = resyncKey;
    let cancelled = false;
    const reapplyIfDrifted = async (
      layerTrackId: string,
      layerDbId: string,
      sourceDbId: string,
    ): Promise<void> => {
      if (!host.getTrackSound || cancelled) return;
      const [sourceSnap, layerSnap] = await Promise.all([
        host.getTrackSound(sourceDbId),
        host.getTrackSound(layerDbId),
      ]);
      if (cancelled || !sourceSnap || sourceSnap.kind !== adapter.sound.acceptedSnapshotKind) {
        return;
      }
      if (soundIdentity(sourceSnap) === soundIdentity(layerSnap)) return;
      try {
        await adapter.sound.copySnapshot(layerTrackId, sourceSnap);
      } catch {
        /* best effort — retried on next membership change/reopen */
      }
    };
    void (async () => {
      for (const pair of resolvedCrossfadePairs) {
        await reapplyIfDrifted(pair.origin.handle.id, pair.origin.handle.dbId, pair.originSourceDbId);
        await reapplyIfDrifted(pair.target.handle.id, pair.target.handle.dbId, pair.targetSourceDbId);
      }
      for (const fade of resolvedFades) {
        await reapplyIfDrifted(fade.track.handle.id, fade.track.handle.dbId, fade.meta.sourceTrackDbId);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [resolvedCrossfadePairs, resolvedFades, host, adapter]);

  // Re-apply each fade's one-sided volume curve on load (it is NOT engine-
  // persisted; recompute from the persisted sliderPos + gesture). Keyed by engine
  // track id so it fires once per resolve — including after reopen (new ids).
  useEffect(() => {
    if (!host.setTrackVolumeAutomation || resolvedFades.length === 0) return;
    void (async () => {
      const mc = await host.getMusicalContext();
      for (const fade of resolvedFades) {
        const id = fade.track.handle.id;
        if (appliedFadeAutomationRef.current.has(id)) continue;
        appliedFadeAutomationRef.current.add(id);
        await applyFadeAutomation(
          id,
          fade.meta.direction,
          mc.bars,
          mc.bpm,
          fade.meta.sliderPos,
          fade.meta.gesture,
          mc.timeSignature,
        ).catch(() => {});
      }
    })();
  }, [resolvedFades, host, applyFadeAutomation]);

  return {
    isCreatingCrossfade,
    isCreatingFade,
    handleCreateCrossfade,
    handleCreateFade,
    handleCrossfadeMute,
    handleCrossfadeSolo,
    handleCrossfadeDelete,
    handleCrossfadeSlider,
    handleFadeDelete,
    handleFadeSlider,
    isCreatingGroupFade,
    handleCreateVerbatimGroupFade,
    handleGroupFadeSlider,
    handleGroupFadeDelete,
  };
}
