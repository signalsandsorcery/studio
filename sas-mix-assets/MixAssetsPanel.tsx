/**
 * MixAssetsPanel — the Mix Assets panel.
 *
 * TWO FAMILIES, one divider between them:
 *
 * MIDI (top) — Hits / Risers / Shots as ordinary instrument tracks (the built-in synth
 * by default; the user swaps in a rompler / any synth via the 🎹 drawer)
 * carrying one DETERMINISTIC root note — no LLM anywhere:
 *
 *   midi hit   → the root (doubling the scene's first bass note when one
 *                exists, else key/chord root in the bass octave), a quarter
 *                note on the scene downbeat
 *   midi riser → the root held across the LAST BAR of the loop
 *   midi shot  → the root, quarter note at a user-chosen beat offset
 *
 * The 🎲 on a MIDI row rotates the synth preset through the same
 * exclude-history model the audio rows use for samples.
 *
 * Audio samples (bottom) — the original one-shot sampler rows:
 *
 *   hit   → note on the scene downbeat (openEnded sampler rings out)
 *   riser → note positioned so the sample's natural END lands exactly on
 *           the loop boundary (start = loopEnd − sampleDuration)
 *   shot  → note at a user-chosen beat offset
 *
 * Sounds ROTATE (exclude-history pick per kind, per family) so different
 * scenes carry different variants — that variety is the arranger's placement
 * palette. The per-row Lock pins a sound against every rotation path so it
 * repeats verbatim while the user auditions FX presets on the track.
 *
 * TURNS (playback): only ONE member per kind is audible at a time — MIDI and
 * audio of the same kind together (a MIDI hit and a sample hit never stack).
 * They are a group of ALTERNATIVES of the host, which gives each its turn as
 * the scene goes round, without a write to the project.
 *
 * LONG PATTERNS: scenes of 16+ bars place hits on the downbeat AND the loop
 * midpoint (the second phrase's downbeat), for both families.
 *
 * Persistence contract (read main-side by the arranger push service):
 * one scene-scoped plugin_data key per member — `track:<dbId>:mixAsset`
 * (see src/mix-asset-meta.ts). Scene duplication copies these keys verbatim
 * with the SOURCE dbIds; the load path repairs that (pair stale metas with
 * orphaned clones per kind AND family, keep locked sounds, rotate unlocked
 * ones — samples for audio rows, synth presets for MIDI rows).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MusicalContext,
  PluginHost,
  PluginTrackHandle,
  PluginUIProps,
} from '@signalsandsorcery/plugin-sdk';
import {
  inTurn,
  PanelMasterStrip,
  panelClipEndSeconds,
  panelMaxBeats,
  tryParseTimeSignature,
  useAnySolo,
  usePanelBus,
} from '@signalsandsorcery/plugin-sdk';
import {
  KIND_LABELS,
  MIX_ASSET_GROUP_SPEC,
  MIX_ASSET_KINDS,
  MIX_ASSET_MEDIUMS,
  MIX_ASSET_META_KEY,
  kindFromTrackName,
  mediumOf,
  planDuplicationRepair,
  trackPrefixFor,
  type MixAssetKind,
  type MixAssetMedium,
  type MixAssetMeta,
} from './src/mix-asset-meta';
import { parseTrackGroups } from '@signalsandsorcery/plugin-sdk';
import {
  buildClip,
  buildHitNotes,
  buildRiserNotes,
  buildShotNotes,
  hitStartBeats,
  maxShotOffsetBeats,
  type PlacementContext,
} from './src/placement';
import {
  buildMidiHitNotes,
  buildMidiRiserNotes,
  buildMidiShotNotes,
  rootPitchFromContext,
} from './src/midi-placement';
import { deriveRootPitch } from './src/root-pitch';
import { basename } from './src/paths';
import { asHistory, buildExcludeSet, historyKey, recordHistory } from './src/rotation';
import { createAssetResolver, type AssetResolver } from './src/asset-resolver';
import { AssetRow } from './src/ui/AssetRow';
import { styles } from './src/ui/styles';

interface MemberState {
  handle: PluginTrackHandle;
  meta: MixAssetMeta;
}

/** Scene data of a project from before the host gave alternatives their turns: whose turn it was, by kind. */
const OLD_TURNS_KEY = 'roundRobin';
const DURATION_CACHE_KEY = 'durationCache';
const DURATION_CACHE_CAP = 200;
/** Riser pick attempts before settling for a too-long sample. */
const RISER_PICK_ATTEMPTS = 5;

/** Semantic bias for the MIDI rows' preset rotation, per kind. */
const MIDI_PRESET_DESCRIPTION: Record<MixAssetKind, string> = {
  hit: 'impact hit one-shot stab',
  riser: 'riser build-up sweep',
  shot: 'fx one-shot zap accent',
};

const FAMILY_LABELS: Record<MixAssetMedium, string> = {
  midi: 'MIDI',
  audio: 'Audio Samples',
};

/** shufflePreset pool exhausted → wrap the deck (SDK cycle convention). */
function isPresetPoolExhausted(err: unknown): boolean {
  return /no presets available/iu.test(err instanceof Error ? err.message : String(err));
}

/** shufflePreset refused: another instrument is loaded on the track. */
function isPresetIncompatible(err: unknown): boolean {
  return /preset shuffle applies/iu.test(err instanceof Error ? err.message : String(err));
}

function metaKeyFor(dbId: string): string {
  return `track:${dbId}:${MIX_ASSET_META_KEY}`;
}

function placementContext(mc: MusicalContext): PlacementContext {
  return {
    bpm: mc.bpm,
    clipEndSeconds: panelClipEndSeconds(mc),
    maxBeats: panelMaxBeats(mc),
  };
}

/** Stable member order: family (MIDI section first), then kind, then slot. */
function memberOrder(a: MemberState, b: MemberState): number {
  const am = mediumOf(a.meta);
  const bm = mediumOf(b.meta);
  if (am !== bm) return MIX_ASSET_MEDIUMS.indexOf(am) - MIX_ASSET_MEDIUMS.indexOf(bm);
  if (a.meta.kind !== b.meta.kind) {
    return MIX_ASSET_KINDS.indexOf(a.meta.kind) - MIX_ASSET_KINDS.indexOf(b.meta.kind);
  }
  return a.meta.slotIndex - b.meta.slotIndex;
}

export function MixAssetsPanel(props: PluginUIProps): React.ReactElement {
  const { host, activeSceneId, sceneContext } = props;

  const [mc, setMc] = useState<MusicalContext | null>(null);
  const [members, setMembers] = useState<MemberState[]>([]);
  const [poolEmpty, setPoolEmpty] = useState<boolean>(false);
  const [muted, setMuted] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [previewingDbId, setPreviewingDbId] = useState<string | null>(null);
  const [fxOpenDbId, setFxOpenDbId] = useState<string | null>(null);
  const [soundOpenDbId, setSoundOpenDbId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [addMenuKind, setAddMenuKind] = useState<MixAssetKind | null>(null);
  /** The rows that wait while another sound of their kind has its turn. */
  const [waiting, setWaiting] = useState<Record<string, boolean>>({});

  const panelBus = usePanelBus(host, activeSceneId);
  const anySolo = useAnySolo(host);

  const resolver: AssetResolver = useMemo(
    () =>
      createAssetResolver(host, async () => {
        const roots: string[] = [];
        try {
          const packRoot = await host.getSamplePackRoot('sas-drum-pack');
          if (packRoot) roots.push(packRoot);
        } catch {
          /* pack not installed */
        }
        try {
          const userRoots = (await host.getUserSampleRoots?.('drums')) ?? [];
          roots.push(...userRoots);
        } catch {
          /* older host */
        }
        return roots;
      }),
    [host],
  );

  // ---------------------------------------------------------------------
  // Duration probe (host.getAudioFileInfo) with a project-scoped cache —
  // one audio-tool spawn per NEW path, ever.
  // ---------------------------------------------------------------------
  const durationCacheRef = useRef<Record<string, number> | null>(null);

  const probeDuration = useCallback(
    async (samplePath: string, to: PluginHost = host): Promise<number | null> => {
      if (typeof host.getAudioFileInfo !== 'function') return null;
      if (!durationCacheRef.current) {
        try {
          durationCacheRef.current =
            (await host.getProjectData<Record<string, number>>(DURATION_CACHE_KEY)) ?? {};
        } catch {
          durationCacheRef.current = {};
        }
      }
      const cache = durationCacheRef.current;
      const cached = cache[samplePath];
      if (typeof cached === 'number' && Number.isFinite(cached)) return cached;
      try {
        const info = await host.getAudioFileInfo(samplePath);
        cache[samplePath] = info.durationSeconds;
        const keys = Object.keys(cache);
        if (keys.length > DURATION_CACHE_CAP) delete cache[keys[0]];
        to.setProjectData(DURATION_CACHE_KEY, cache).catch(() => {});
        return info.durationSeconds;
      } catch (err) {
        console.warn('[MixAssets] duration probe failed:', err);
        return null;
      }
    },
    [host],
  );

  // ---------------------------------------------------------------------
  // Rotation history (project-scoped, per kind; MIDI presets use the
  // parallel `midi:<kind>` deck so sample and preset rotations never mix)
  // ---------------------------------------------------------------------
  const getHistory = useCallback(
    async (kindKey: string): Promise<string[]> => {
      try {
        return asHistory(await host.getProjectData(historyKey(kindKey)));
      } catch {
        return [];
      }
    },
    [host],
  );

  const pushHistory = useCallback(
    (kindKey: string, soundName: string, to: PluginHost = host): Promise<void> =>
      inTurn(host, historyKey(kindKey), async () => {
        const next = recordHistory(await getHistory(kindKey), soundName);
        await to.setProjectData(historyKey(kindKey), next).catch(() => {});
      }),
    [host, getHistory],
  );

  // ---------------------------------------------------------------------
  // Placement
  // ---------------------------------------------------------------------
  const writePlacement = useCallback(
    async (
      handle: PluginTrackHandle,
      meta: MixAssetMeta,
      context: MusicalContext,
      to: PluginHost = host,
    ): Promise<boolean> => {
      const ctx = placementContext(context);
      if (mediumOf(meta) === 'midi') {
        const pitch = meta.rootPitch ?? rootPitchFromContext(context.key, context.chordProgression);
        let midiNotes;
        if (meta.kind === 'hit') {
          midiNotes = buildMidiHitNotes(pitch, hitStartBeats(context.bars, ctx.maxBeats));
        } else if (meta.kind === 'riser') {
          const qnPerBar = tryParseTimeSignature(context.timeSignature)?.quarterNotesPerBar ?? 4;
          midiNotes = buildMidiRiserNotes(ctx, pitch, qnPerBar);
        } else {
          midiNotes = buildMidiShotNotes(ctx, pitch, meta.offsetBeats ?? 0);
        }
        await to.writeMidiClip(handle.id, buildClip(ctx, midiNotes));
        return false; // MIDI placements are never end-alignment-truncated
      }
      let truncated = false;
      let notes;
      if (meta.kind === 'hit') {
        notes = buildHitNotes(hitStartBeats(context.bars, ctx.maxBeats));
      } else if (meta.kind === 'riser') {
        const placement = buildRiserNotes(ctx, meta.sampleDurationSeconds ?? 0);
        notes = placement.notes;
        truncated = placement.truncated;
      } else {
        notes = buildShotNotes(ctx, meta.offsetBeats ?? 0);
      }
      await to.writeMidiClip(handle.id, buildClip(ctx, notes));
      return truncated;
    },
    [host],
  );

  const membersRef = useRef<MemberState[]>([]);
  membersRef.current = members;

  const updateMember = useCallback((dbId: string, some: Partial<MixAssetMeta>): void => {
    const changed = (list: MemberState[]): MemberState[] =>
      list.map((m) => (m.handle.dbId === dbId ? { ...m, meta: { ...m.meta, ...some } } : m));
    // Read again before the next render: by a shuffle of several rows, or by a second change of the same one.
    membersRef.current = changed(membersRef.current);
    setMembers(changed);
  }, []);

  /** A row's settings as they are now, not as they were when it was drawn; one that left the page keeps its last. */
  const metaNow = useCallback(
    (member: MemberState): MixAssetMeta =>
      membersRef.current.find((m) => m.handle.dbId === member.handle.dbId)?.meta ?? member.meta,
    [],
  );

  /** Changes some of a row's settings, on the page and in the scene, and leaves the others as they are now. */
  const changeMember = useCallback(
    async (sceneId: string, member: MemberState, some: Partial<MixAssetMeta>, to: PluginHost = host): Promise<void> => {
      const next = { ...metaNow(member), ...some };
      updateMember(member.handle.dbId, some);
      await to.setSceneData(sceneId, metaKeyFor(member.handle.dbId), next);
    },
    [host, metaNow, updateMember],
  );

  // ---------------------------------------------------------------------
  // Apply a sample to a member: sampler + meta + MIDI + history.
  // ---------------------------------------------------------------------
  const applySample = useCallback(
    async (
      handle: PluginTrackHandle,
      /** The row as it is now: it can be locked or moved while the sample loads. */
      now: () => MixAssetMeta,
      samplePath: string,
      context: MusicalContext,
      sceneId: string,
      to: PluginHost = host,
    ): Promise<MixAssetMeta> => {
      const duration = await probeDuration(samplePath, to);
      await to.setTrackDrumKit(handle.id, { samplePath });
      const sample: Partial<MixAssetMeta> = {
        samplePath,
        sampleName: basename(samplePath),
        sampleDurationSeconds: duration ?? undefined,
        truncated: false,
        appliedInSceneId: sceneId,
      };
      sample.truncated = await writePlacement(handle, { ...now(), ...sample }, context, to);
      const nextMeta = { ...now(), ...sample };
      updateMember(handle.dbId, sample);
      await to.setSceneData(sceneId, metaKeyFor(handle.dbId), nextMeta);
      await pushHistory(nextMeta.kind, samplePath, to);
      return nextMeta;
    },
    [host, probeDuration, writePlacement, pushHistory, updateMember],
  );

  // ---------------------------------------------------------------------
  // MIDI rows: preset rotation — the 🎲 for the MIDI family. Same
  // exclude-history cycle as samples (history ∪ scene same-kind ∪ current;
  // wipe the deck on exhaustion). Throws INCOMPATIBLE-flavored errors
  // through to the caller when a custom instrument is loaded.
  // ---------------------------------------------------------------------
  const shuffleMidiPreset = useCallback(
    async (
      handle: PluginTrackHandle,
      meta: MixAssetMeta,
      currentMembers: MemberState[],
      to: PluginHost = host,
    ): Promise<string | null> => {
      const kindKey = `midi:${meta.kind}`;
      const sceneSameKind = currentMembers
        .filter(
          (m) =>
            m.meta.kind === meta.kind &&
            mediumOf(m.meta) === 'midi' &&
            m.handle.dbId !== handle.dbId,
        )
        .map((m) => m.meta.sampleName);
      const options = { description: MIDI_PRESET_DESCRIPTION[meta.kind] };
      const history = await getHistory(kindKey);
      let result;
      try {
        result = await to.shufflePreset(
          handle.id,
          Array.from(buildExcludeSet(history, sceneSameKind, meta.sampleName)),
          options,
        );
      } catch (err: unknown) {
        if (!isPresetPoolExhausted(err)) throw err;
        // Deck exhausted — clear the kind's preset history and retry with
        // scene-local excludes only (sample-rotation precedent).
        to.setProjectData(historyKey(kindKey), []).catch(() => {});
        result = await to.shufflePreset(
          handle.id,
          Array.from(buildExcludeSet([], sceneSameKind, meta.sampleName)),
          options,
        );
      }
      await pushHistory(kindKey, result.presetName, to);
      return result.presetName;
    },
    [host, getHistory, pushHistory],
  );

  // ---------------------------------------------------------------------
  // Pick a sample for a kind (riser: prefer one that fits the scene).
  // ---------------------------------------------------------------------
  const pickSample = useCallback(
    async (
      kind: MixAssetKind,
      exclude: Set<string>,
      context: MusicalContext,
    ): Promise<string | null> => {
      const clipEnd = panelClipEndSeconds(context);
      const attempts = kind === 'riser' ? RISER_PICK_ATTEMPTS : 1;
      const tried = new Set(exclude);
      let fallback: string | null = null;
      for (let i = 0; i < attempts; i++) {
        const path = await resolver.pick(kind, { excludePaths: tried });
        if (!path) break;
        if (kind !== 'riser') return path;
        const duration = await probeDuration(path);
        if (duration === null || duration <= clipEnd) return path;
        fallback = fallback ?? path;
        tried.add(path);
      }
      return fallback;
    },
    [resolver, probeDuration],
  );

  /** Full rotation pick: history ∪ scene same-kind ∪ current; reset on exhaustion. */
  const pickWithRotation = useCallback(
    async (
      kind: MixAssetKind,
      currentPath: string | null,
      context: MusicalContext,
      currentMembers: MemberState[],
    ): Promise<string | null> => {
      const sceneSameKind = currentMembers
        .filter((m) => m.meta.kind === kind)
        .map((m) => m.meta.samplePath);
      const history = await getHistory(kind);
      let picked = await pickSample(
        kind,
        buildExcludeSet(history, sceneSameKind, currentPath),
        context,
      );
      if (!picked) {
        // Pool exhausted — clear the kind's history and retry with
        // scene-local excludes only (drum-panel precedent).
        host.setProjectData(historyKey(kind), []).catch(() => {});
        picked = await pickSample(kind, buildExcludeSet([], sceneSameKind, currentPath), context);
      }
      // Fewer samples than rows: one that another row has is better than silence.
      if (!picked) picked = await pickSample(kind, buildExcludeSet([], [], currentPath), context);
      return picked;
    },
    [getHistory, pickSample, host],
  );

  // ---------------------------------------------------------------------
  // One sound of a kind at a time: the rows of a kind, MIDI and audio together, are ALTERNATIVES of each other. The
  // host gives each its turn as the scene goes round, without a write to the project, and the Arranger and the exports
  // know all of them.
  // ---------------------------------------------------------------------

  /**
   * A project from before the host did this: the panel itself muted the rows that waited. Their turns are the host's
   * now, and those mutes go. One Undo step, when the scene is opened and not again: an Undo of it stays undone.
   */
  const handOverTurns = useCallback(
    async (sceneId: string, list: readonly MemberState[]): Promise<void> => {
      if (!host.groupTrackAlternatives) return;
      const edit = host.asOneUndoStep?.() ?? host;
      for (const kind of MIX_ASSET_KINDS) {
        const ids = list.filter((m) => m.meta.kind === kind).map((m) => m.handle.id);
        if (ids.length < 2) continue;
        await edit.groupTrackAlternatives!(ids);
        for (const id of ids) await edit.setTrackMute(id, false);
      }
      await edit.deleteSceneData(sceneId, OLD_TURNS_KEY);
    },
    [host],
  );

  // ---------------------------------------------------------------------
  // Load: tracks + scene data → repair duplication → re-arm samplers.
  // ---------------------------------------------------------------------

  /** Each row's own mute, and whether another of its kind has the turn. */
  const readTurns = useCallback(
    async (list: readonly MemberState[]): Promise<void> => {
      const states = await Promise.all(list.map((m) => host.getTrackInfo(m.handle.id).catch(() => null)));
      const of = (what: 'muted' | 'waiting'): Record<string, boolean> =>
        Object.fromEntries(list.map((m, i) => [m.handle.dbId, states[i]?.[what] === true]));
      setMuted(of('muted'));
      setWaiting(of('waiting'));
    },
    [host],
  );

  const reload = useCallback(async (opened = false): Promise<void> => {
    if (!activeSceneId) {
      setMembers([]);
      setMc(null);
      return;
    }
    try {
      const context = await host.getMusicalContext();
      setMc(context);

      try {
        await host.adoptSceneTracks();
      } catch {
        /* nothing to adopt */
      }
      const handles = await host.getPluginTracks();
      const byDbId = new Map(handles.map((h) => [h.dbId, h]));
      let sceneData = await host.getAllSceneData(activeSceneId);
      let groups = parseTrackGroups(sceneData, MIX_ASSET_GROUP_SPEC);
      let flat = groups.flatMap((g) => g.members);

      // --- Scene-duplication repair ---------------------------------
      const staleMetas = flat.filter((m) => !byDbId.has(m.dbId));
      const metaDbIds = new Set(flat.map((m) => m.dbId));
      const orphanTracks = handles.filter(
        (h) => !metaDbIds.has(h.dbId) && kindFromTrackName(h.name) !== null,
      );
      if (staleMetas.length > 0 || orphanTracks.length > 0) {
        const plan = planDuplicationRepair(
          staleMetas.map((m) => ({ dbId: m.dbId, meta: m.meta })),
          orphanTracks.map((h) => ({ dbId: h.dbId, name: h.name })),
        );
        for (const pairing of plan.pairings) {
          const handle = byDbId.get(pairing.orphanDbId);
          if (!handle) continue;
          let nextMeta: MixAssetMeta = { ...pairing.meta, appliedInSceneId: activeSceneId };
          const liveMembers = flat
            .filter((m) => byDbId.has(m.dbId))
            .map((m) => ({ handle: byDbId.get(m.dbId)!, meta: m.meta }));
          if (pairing.rotate && mediumOf(nextMeta) === 'audio' && nextMeta.samplePath) {
            // Unlocked clone → rotate to a fresh variant (this is where
            // duplicated scenes pick up palette variety).
            const picked = await pickWithRotation(
              nextMeta.kind,
              nextMeta.samplePath,
              context,
              liveMembers,
            );
            if (picked) {
              const copied = nextMeta;
              nextMeta = await applySample(handle, () => copied, picked, context, activeSceneId);
            } else {
              await host.setSceneData(activeSceneId, metaKeyFor(handle.dbId), nextMeta);
            }
          } else if (pairing.rotate && mediumOf(nextMeta) === 'midi') {
            // Unlocked MIDI clone → rotate to a fresh preset; a custom
            // instrument or empty pool keeps the cloned sound (the clip's
            // notes were duplicated correctly — no rewrite needed).
            try {
              const presetName = await shuffleMidiPreset(handle, nextMeta, liveMembers);
              if (presetName) nextMeta = { ...nextMeta, sampleName: presetName };
            } catch {
              /* keep the cloned sound */
            }
            await host.setSceneData(activeSceneId, metaKeyFor(handle.dbId), nextMeta);
          } else {
            // Locked (or sound-less) clone → keep the copied sound verbatim.
            await host.setSceneData(activeSceneId, metaKeyFor(handle.dbId), nextMeta);
          }
          await host.deleteSceneData(activeSceneId, metaKeyFor(pairing.staleDbId));
        }
        for (const staleDbId of plan.unpairedStaleDbIds) {
          await host.deleteSceneData(activeSceneId, metaKeyFor(staleDbId));
        }
        let slotBase = flat.reduce((max, m) => Math.max(max, m.meta.slotIndex), -1) + 1;
        for (const orphan of plan.unpairedOrphans) {
          const blank: MixAssetMeta = {
            version: 1,
            kind: orphan.kind,
            ...(orphan.medium === 'midi' ? { medium: 'midi' as const } : {}),
            slotIndex: slotBase++,
            samplePath: null,
            sampleName: null,
            locked: false,
            source: 'library',
            appliedInSceneId: activeSceneId,
          };
          await host.setSceneData(activeSceneId, metaKeyFor(orphan.dbId), blank);
        }
        sceneData = await host.getAllSceneData(activeSceneId);
        groups = parseTrackGroups(sceneData, MIX_ASSET_GROUP_SPEC);
        flat = groups.flatMap((g) => g.members);
      }

      const next: MemberState[] = [];
      for (const m of flat) {
        const handle = byDbId.get(m.dbId);
        if (!handle) continue;
        next.push({ handle, meta: m.meta });
        // Re-arm the sampler from the persisted sample (restore semantics:
        // never counts as a sound edit, never un-freezes).
        if (m.meta.samplePath) {
          host
            .setTrackDrumKit(handle.id, { samplePath: m.meta.samplePath, restore: true })
            .catch((err: unknown) => console.warn('[MixAssets] sampler re-arm failed:', err));
        }
      }
      next.sort(memberOrder);
      setMembers(next);
      setLoadError(null);

      if (opened && sceneData[OLD_TURNS_KEY] !== undefined) {
        await handOverTurns(activeSceneId, next).catch((err: unknown) =>
          console.warn('[MixAssets] the turns stay as they were:', err));
      }
      await readTurns(next);

      const sizes = await resolver.getPoolSizes();
      setPoolEmpty(sizes.hit + sizes.riser + sizes.shot === 0);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn('[MixAssetsPanel] reload failed:', err);
      setLoadError(message);
    }
  }, [host, activeSceneId, resolver, pickWithRotation, applySample, shuffleMidiPreset, handOverTurns, readTurns]);

  useEffect(() => {
    setMembers([]);
    setMuted({});
    setFxOpenDbId(null);
    setSoundOpenDbId(null);
    setAddMenuKind(null);
    setWaiting({});
    void reload(true);
  }, [reload]);

  // Agent parity: re-read after agent mutations touching this scene.
  useEffect(() => {
    if (typeof host.onAfterAgentMutation !== 'function') return;
    const unsubscribe = host.onAfterAgentMutation(() => void reload());
    return unsubscribe;
  }, [host, reload]);

  // A mute from elsewhere, and whose turn it is.
  useEffect(() => host.onTrackStateChange((trackId, state) => {
    const dbId = membersRef.current.find((m) => m.handle.id === trackId)?.handle.dbId;
    if (!dbId) return;
    setMuted((prev) => ({ ...prev, [dbId]: state.muted }));
    setWaiting((prev) => ({ ...prev, [dbId]: state.waiting === true }));
  }), [host]);

  // The musician changed the scene's tempo, length or meter: read it again, and the effect below moves the notes.
  const geometry = sceneContext
    ? `${sceneContext.bpm}|${sceneContext.bars}|${sceneContext.timeSignature ?? ''}`
    : null;
  useEffect(() => {
    if (!activeSceneId || geometry === null) return;
    let current = true;
    host
      .getMusicalContext()
      .then((next) => {
        // The first read is the load's: it knows the rows the notes belong to.
        if (current) setMc((prev) => (prev ? next : prev));
      })
      .catch((err: unknown) => console.warn('[MixAssets] scene context read failed:', err));
    return () => {
      current = false;
    };
  }, [host, activeSceneId, geometry]);

  // Riser placement depends on bpm/bars/meter — rewrite when they change.
  const placementKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!mc || !activeSceneId) return;
    const key = `${activeSceneId}|${mc.bpm}|${mc.bars}|${mc.timeSignature}`;
    if (placementKeyRef.current === key) return;
    const isFirstForScene = !placementKeyRef.current?.startsWith(`${activeSceneId}|`);
    placementKeyRef.current = key;
    if (isFirstForScene) return; // initial load — clips already correct
    void (async () => {
      for (const m of membersRef.current) {
        // MIDI placements always rewrite (the riser's last bar moves with
        // the meter); audio rows only when they actually carry a sample.
        if (mediumOf(m.meta) === 'audio' && !m.meta.samplePath) continue;
        try {
          const truncated = await writePlacement(m.handle, m.meta, mc);
          if (truncated !== Boolean(m.meta.truncated)) {
            await changeMember(activeSceneId, m, { truncated });
          }
        } catch (err) {
          console.warn('[MixAssets] re-placement failed:', err);
        }
      }
    })();
  }, [mc, activeSceneId, writePlacement, changeMember]);

  // ---------------------------------------------------------------------
  // Row actions
  // ---------------------------------------------------------------------
  const withBusy = useCallback(
    async (dbId: string, fn: () => Promise<void>): Promise<void> => {
      setBusy((prev) => ({ ...prev, [dbId]: true }));
      try {
        await fn();
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        host.showToast('error', 'Mix Assets', message);
      } finally {
        setBusy((prev) => {
          const { [dbId]: _done, ...rest } = prev;
          return rest;
        });
      }
    },
    [host],
  );

  const handleShuffle = useCallback(
    async (member: MemberState): Promise<void> => {
      if (!mc || !activeSceneId || member.meta.locked) return;
      if (mediumOf(member.meta) === 'midi') {
        await withBusy(member.handle.dbId, async () => {
          try {
            const presetName = await shuffleMidiPreset(
              member.handle,
              member.meta,
              membersRef.current,
            );
            if (!presetName) return;
            await changeMember(activeSceneId, member, { sampleName: presetName, appliedInSceneId: activeSceneId });
          } catch (err: unknown) {
            if (isPresetIncompatible(err)) {
              host.showToast(
                'warning',
                'Mix Assets',
                'This row has a custom instrument — its patches are changed in the instrument\'s own editor (🎹), not by shuffle.',
              );
              return;
            }
            throw err;
          }
        });
        return;
      }
      // One row of a kind after the other: two that choose in the same moment would take the same sample.
      await withBusy(member.handle.dbId, () => inTurn(host, `shuffle:${member.meta.kind}`, async () => {
        const picked = await pickWithRotation(
          member.meta.kind,
          metaNow(member).samplePath,
          mc,
          membersRef.current,
        );
        if (!picked) {
          host.showToast(
            'warning',
            'Mix Assets',
            (await resolver.getPoolSizes())[member.meta.kind] > 0
              ? 'This is the only sample there is for this kind — import more to shuffle.'
              : 'No samples available for this kind — download the drum pack or import a sample folder.',
          );
          return;
        }
        // In the row's turn: a beat typed meanwhile is written after this, or known to it.
        await inTurn(host, `row:${member.handle.dbId}`, () =>
          applySample(member.handle, () => metaNow(member), picked, mc, activeSceneId, host.asOneUndoStep?.() ?? host));
      }));
    },
    [mc, activeSceneId, withBusy, pickWithRotation, shuffleMidiPreset, applySample, changeMember, metaNow, host, resolver],
  );

  const handleLockToggle = useCallback(
    (member: MemberState): void => {
      if (!activeSceneId) return;
      changeMember(activeSceneId, member, { locked: !metaNow(member).locked })
        .catch((err: unknown) => console.warn('[MixAssets] lock persist failed:', err));
    },
    [activeSceneId, changeMember, metaNow],
  );

  const handleMuteToggle = useCallback(
    (member: MemberState): void => {
      const next = !muted[member.handle.dbId];
      setMuted((prev) => ({ ...prev, [member.handle.dbId]: next }));
      host.setTrackMute(member.handle.id, next).catch((err: unknown) => {
        console.warn('[MixAssets] mute failed:', err);
        setMuted((prev) => ({ ...prev, [member.handle.dbId]: !next }));
      });
    },
    [host, muted],
  );

  const handlePreviewToggle = useCallback(
    (member: MemberState): void => {
      if (!member.meta.samplePath) return;
      if (previewingDbId === member.handle.dbId) {
        setPreviewingDbId(null);
        void host.stopPreview();
      } else {
        setPreviewingDbId(member.handle.dbId);
        host.previewSample(member.meta.samplePath).catch((err: unknown) => {
          console.warn('[MixAssets] preview failed:', err);
          setPreviewingDbId(null);
        });
      }
    },
    [host, previewingDbId],
  );

  const handleDelete = useCallback(
    (member: MemberState): void => {
      if (!activeSceneId) return;
      void (async () => {
        const ok = await host.confirmAction(
          'Delete asset track',
          `Delete "${member.handle.name}"? The track and its sound assignment are removed from this scene.`,
        );
        if (!ok) return;
        await withBusy(member.handle.dbId, async () => {
          const edit = host.asOneUndoStep?.() ?? host; // one deletion is one Undo step
          await edit.deleteTrack(member.handle.id);
          await edit.deleteSceneData(activeSceneId, metaKeyFor(member.handle.dbId));
          setMembers((prev) => prev.filter((m) => m.handle.dbId !== member.handle.dbId));
        });
      })();
    },
    [host, activeSceneId, withBusy],
  );

  /** MIDI rows: a new instrument was loaded — remember its display name. */
  const handleInstrumentChanged = useCallback(
    (member: MemberState, name: string): void => {
      if (!activeSceneId) return;
      changeMember(activeSceneId, member, { sampleName: name })
        .catch((err: unknown) => console.warn('[MixAssets] instrument persist failed:', err));
    },
    [activeSceneId, changeMember],
  );

  const handleOffsetChange = useCallback(
    (member: MemberState, beats: number): void => {
      if (!mc || !activeSceneId) return;
      const clamped = Math.min(
        Math.max(Number.isFinite(beats) ? beats : 0, 0),
        maxShotOffsetBeats(placementContext(mc)),
      );
      const before = metaNow(member).offsetBeats;
      updateMember(member.handle.dbId, { offsetBeats: clamped });
      void withBusy(member.handle.dbId, () =>
        inTurn(host, `row:${member.handle.dbId}`, async () => {
          const wanted = metaNow(member);
          const edit = host.asOneUndoStep?.() ?? host; // the note and the beat the row shows are one Undo step
          try {
            await writePlacement(member.handle, wanted, mc, edit);
          } catch (err: unknown) {
            // It still plays where it was, unless another beat was typed meanwhile.
            if (metaNow(member).offsetBeats === clamped) updateMember(member.handle.dbId, { offsetBeats: before });
            throw err;
          }
          await changeMember(activeSceneId, member, {}, edit);
        }));
    },
    [mc, activeSceneId, updateMember, changeMember, metaNow, withBusy, writePlacement, host],
  );

  // ---------------------------------------------------------------------
  // Add flows
  // ---------------------------------------------------------------------
  /** A new track that could not be finished would be silent, and listed only when the scene is opened again. */
  const takeOut = useCallback(
    async (handle: PluginTrackHandle, sceneId: string, edit: PluginHost): Promise<void> => {
      await edit.deleteTrack(handle.id).catch(() => undefined);
      await edit.deleteSceneData(sceneId, metaKeyFor(handle.dbId)).catch(() => undefined);
    },
    [],
  );

  /** A new row takes turns with those of its kind that are there. */
  const takesTurns = useCallback(
    async (handle: PluginTrackHandle, kind: MixAssetKind, edit: PluginHost): Promise<void> => {
      const others = membersRef.current
        .filter((m) => m.meta.kind === kind && m.handle.dbId !== handle.dbId)
        .map((m) => m.handle.id);
      if (others.length > 0) await edit.groupTrackAlternatives?.([...others, handle.id]);
    },
    [],
  );

  const addAsset = useCallback(
    (kind: MixAssetKind, source: 'library' | 'import'): void => {
      setAddMenuKind(null);
      if (!mc || !activeSceneId) return;
      void (async () => {
        let made: PluginTrackHandle | null = null;
        const edit = host.asOneUndoStep?.() ?? host; // one new row is one Undo step
        try {
          let importedPath: string | null = null;
          if (source === 'import') {
            const chosen = await host.showOpenDialog({
              title: 'Import a one-shot sample',
              filters: [{ name: 'Audio', extensions: ['wav', 'aif', 'aiff', 'flac'] }],
            });
            if (!chosen || chosen.length === 0) return;
            const src = chosen[0];
            importedPath = await host.importFile(src, `${Date.now()}-${basename(src)}`);
          }

          // Two quick presses: the second row is made when the first is there, with a number and an Undo step of its own.
          await inTurn(host, 'add', async () => {
            const current = membersRef.current;
            const kindCount = current.filter(
              (m) => m.meta.kind === kind && mediumOf(m.meta) === 'audio',
            ).length;
            const slotIndex = current.reduce((max, m) => Math.max(max, m.meta.slotIndex), -1) + 1;
            const handle = await edit.createTrack({
              name: `${trackPrefixFor(kind, 'audio')} ${kindCount + 1}`,
              role: 'fx',
            });
            made = handle;

            let meta: MixAssetMeta = {
              version: 1,
              kind,
              slotIndex,
              samplePath: null,
              sampleName: null,
              locked: false,
              source,
              ...(kind === 'shot' ? { offsetBeats: 0 } : {}),
              appliedInSceneId: activeSceneId,
            };
            await edit.setSceneData(activeSceneId, metaKeyFor(handle.dbId), meta);

            const samplePath =
              importedPath ?? (await pickWithRotation(kind, null, mc, current));
            if (samplePath) {
              const blank = meta;
              meta = await applySample(handle, () => blank, samplePath, mc, activeSceneId, edit);
            } else if (source === 'library') {
              host.showToast(
                'warning',
                'Mix Assets',
                'No samples available for this kind yet — download the drum pack or import one.',
              );
            }
            await takesTurns(handle, kind, edit);
            const withNew = (list: readonly MemberState[]): MemberState[] =>
              [...list.filter((m) => m.handle.dbId !== handle.dbId), { handle, meta }].sort(memberOrder);
            membersRef.current = withNew(membersRef.current);
            setMembers(withNew);
            await readTurns(membersRef.current);
          });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          host.showToast('error', 'Mix Assets', message);
          if (made) await takeOut(made, activeSceneId, edit);
        }
      })();
    },
    [mc, activeSceneId, host, pickWithRotation, applySample, takesTurns, readTurns, takeOut],
  );

  /**
   * Add a MIDI asset: an ordinary instrument track (the built-in synth by default —
   * the user swaps in their preferred rompler/synth via 🎹) with ONE
   * deterministic root note. No LLM: the pitch doubles the scene's first
   * bass note, falling back to the key/chord root in the bass octave.
   */
  const addMidiAsset = useCallback(
    (kind: MixAssetKind): void => {
      if (!mc || !activeSceneId) return;
      void (async () => {
        let made: PluginTrackHandle | null = null;
        const edit = host.asOneUndoStep?.() ?? host; // one new row is one Undo step
        try {
          // Two quick presses: the second row is made when the first is there, with a number and an Undo step of its own.
          await inTurn(host, 'add', async () => {
            const current = membersRef.current;
            const kindCount = current.filter(
              (m) => m.meta.kind === kind && mediumOf(m.meta) === 'midi',
            ).length;
            const slotIndex = current.reduce((max, m) => Math.max(max, m.meta.slotIndex), -1) + 1;
            const handle = await edit.createTrack({
              name: `${trackPrefixFor(kind, 'midi')} ${kindCount + 1}`,
              role: 'fx',
              loadSynth: true, // the host's built-in synth
            });
            made = handle;
            // setTrackRole (unlike createTrack's role option) also stamps the
            // layer family — 'fx' keeps these neutral in transitions, matching
            // the audio rows.
            await edit.setTrackRole(handle.id, 'fx').catch(() => {});

            const rootPitch = await deriveRootPitch(host, mc);
            let meta: MixAssetMeta = {
              version: 1,
              kind,
              medium: 'midi',
              slotIndex,
              samplePath: null,
              sampleName: null,
              locked: false,
              source: 'library',
              rootPitch,
              ...(kind === 'shot' ? { offsetBeats: 0 } : {}),
              appliedInSceneId: activeSceneId,
            };
            await edit.setSceneData(activeSceneId, metaKeyFor(handle.dbId), meta);
            await writePlacement(handle, meta, mc, edit);

            // Parity with the audio add: land on a rotated preset, not the
            // naked default patch. Failure is fine — the default patch it is.
            try {
              const presetName = await shuffleMidiPreset(handle, meta, current, edit);
              if (presetName) {
                meta = { ...meta, sampleName: presetName };
                await edit.setSceneData(activeSceneId, metaKeyFor(handle.dbId), meta);
              }
            } catch {
              /* keep the default patch */
            }

            await takesTurns(handle, kind, edit);
            const withNew = (list: readonly MemberState[]): MemberState[] =>
              [...list.filter((m) => m.handle.dbId !== handle.dbId), { handle, meta }].sort(memberOrder);
            membersRef.current = withNew(membersRef.current);
            setMembers(withNew);
            await readTurns(membersRef.current);
          });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          host.showToast('error', 'Mix Assets', message);
          if (made) await takeOut(made, activeSceneId, edit);
        }
      })();
    },
    [mc, activeSceneId, host, writePlacement, shuffleMidiPreset, takesTurns, readTurns, takeOut],
  );

  const handleShuffleAll = useCallback(
    async (kind: MixAssetKind, medium: MixAssetMedium): Promise<void> => {
      const rows = membersRef.current
        .filter((m) => m.meta.kind === kind && mediumOf(m.meta) === medium)
        .map((m) => m.handle.dbId);
      // One after the other: at the same time, two rows could pick the same sound.
      for (const dbId of rows) {
        const member = membersRef.current.find((m) => m.handle.dbId === dbId);
        if (member) await handleShuffle(member);
      }
    },
    [handleShuffle],
  );

  // ---------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------
  if (!activeSceneId) {
    return (
      <div style={styles.panel} data-testid="mix-assets-panel">
        <div style={styles.emptyState}>Select a scene to add mix assets.</div>
      </div>
    );
  }

  const maxOffset = mc ? maxShotOffsetBeats(placementContext(mc)) : 0;

  const renderKindSection = (kind: MixAssetKind, medium: MixAssetMedium): React.ReactElement => {
    const kindMembers = members.filter(
      (m) => m.meta.kind === kind && mediumOf(m.meta) === medium,
    );
    const sectionTestId =
      medium === 'midi' ? `mix-assets-section-midi-${kind}` : `mix-assets-section-${kind}`;
    const singular = KIND_LABELS[kind].toLowerCase().replace(/s$/u, '');
    return (
      <div key={`${medium}-${kind}`} style={styles.section} data-testid={sectionTestId}>
        <div style={styles.sectionHeader}>
          <span style={styles.sectionTitle}>{KIND_LABELS[kind]}</span>
          <span style={styles.sectionCount}>{kindMembers.length}</span>
          <span style={styles.sectionSpacer} />
          {kindMembers.some((m) => !m.meta.locked) && (
            <button
              type="button"
              style={styles.iconButton}
              title={`Shuffle every unlocked ${KIND_LABELS[kind].toLowerCase()} row`}
              onClick={() => void handleShuffleAll(kind, medium)}
            >
              🎲 all
            </button>
          )}
        </div>

        {kindMembers.map((member) => (
          <AssetRow
            key={member.handle.dbId}
            host={host}
            trackId={member.handle.id}
            trackName={member.handle.name}
            meta={member.meta}
            active={!muted[member.handle.dbId] && !waiting[member.handle.dbId]}
            muted={Boolean(muted[member.handle.dbId])}
            busy={Boolean(busy[member.handle.dbId])}
            previewing={previewingDbId === member.handle.dbId}
            fxOpen={fxOpenDbId === member.handle.dbId}
            soundOpen={soundOpenDbId === member.handle.dbId}
            maxOffsetBeats={maxOffset}
            onPreviewToggle={() => handlePreviewToggle(member)}
            onShuffle={() => void handleShuffle(member)}
            onLockToggle={() => handleLockToggle(member)}
            onMuteToggle={() => handleMuteToggle(member)}
            onFxToggle={() =>
              setFxOpenDbId((prev) => (prev === member.handle.dbId ? null : member.handle.dbId))
            }
            onDelete={() => handleDelete(member)}
            onOffsetChange={
              kind === 'shot' ? (beats) => handleOffsetChange(member, beats) : undefined
            }
            onSoundToggle={
              medium === 'midi'
                ? () =>
                    setSoundOpenDbId((prev) =>
                      prev === member.handle.dbId ? null : member.handle.dbId,
                    )
                : undefined
            }
            onInstrumentChanged={
              medium === 'midi' ? (name) => handleInstrumentChanged(member, name) : undefined
            }
          />
        ))}

        {medium === 'midi' ? (
          <button
            type="button"
            style={styles.addButton}
            data-testid={`mix-assets-add-midi-${kind}`}
            onClick={() => addMidiAsset(kind)}
          >
            + Add MIDI {singular}
          </button>
        ) : addMenuKind === kind ? (
          <div style={styles.addMenu}>
            <button
              type="button"
              style={styles.addMenuItem}
              onClick={() => addAsset(kind, 'library')}
            >
              From library
            </button>
            <button
              type="button"
              style={styles.addMenuItem}
              onClick={() => addAsset(kind, 'import')}
            >
              Import audio…
            </button>
            <button
              type="button"
              style={{ ...styles.addMenuItem, opacity: 0.6, flex: 0 }}
              onClick={() => setAddMenuKind(null)}
            >
              ✕
            </button>
          </div>
        ) : (
          <button
            type="button"
            style={styles.addButton}
            data-testid={`mix-assets-add-${kind}`}
            onClick={() => setAddMenuKind(kind)}
          >
            + Add {singular}
          </button>
        )}
      </div>
    );
  };

  return (
    <div style={styles.panel} data-testid="mix-assets-panel">
      {loadError && <div style={styles.errorBar}>{loadError}</div>}

      <div style={styles.familyHeader} data-testid="mix-assets-family-midi">
        {FAMILY_LABELS.midi}
      </div>
      {MIX_ASSET_KINDS.map((kind) => renderKindSection(kind, 'midi'))}

      <hr style={styles.familyDivider} data-testid="mix-assets-family-divider" />

      <div style={styles.familyHeader} data-testid="mix-assets-family-audio">
        {FAMILY_LABELS.audio}
      </div>
      {poolEmpty && (
        <div style={styles.cta}>
          No one-shot library found. Download the drum sample pack (its impact / riser / sweep /
          zap folders feed this panel) or import your own samples per track.
        </div>
      )}
      {MIX_ASSET_KINDS.map((kind) => renderKindSection(kind, 'audio'))}

      {panelBus.supported && panelBus.bus && (
        <PanelMasterStrip
          bus={panelBus.bus}
          levels={panelBus.levels}
          availableFx={panelBus.availableFx}
          fxLoading={panelBus.fxLoading}
          soloedOut={anySolo && !panelBus.bus.soloed}
          fxPickerOpen={panelBus.fxPickerOpen}
          onToggleFxPicker={panelBus.setFxPickerOpen}
          onRefreshFx={panelBus.refreshFx}
          onVolumeChange={panelBus.onVolumeChange}
          onMuteToggle={panelBus.onMuteToggle}
          onSoloToggle={panelBus.onSoloToggle}
          onAddFx={panelBus.onAddFx}
          onRemoveFx={panelBus.onRemoveFx}
          onToggleFxEnabled={panelBus.onToggleFxEnabled}
          onShowFxEditor={panelBus.onShowFxEditor}
          onMoveFx={panelBus.fxReorderSupported ? panelBus.onMoveFx : undefined}
        />
      )}
    </div>
  );
}
