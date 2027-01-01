/**
 * S-485 (L5 slice S3, doc 12 §2.3): where the entity resolver's candidates come from.
 *
 * `findTrackBySelector`, `findSceneBySelector` and `findFxBySelector` (prerequisites.ts) load their candidates from a
 * `ResolverSource`, then resolve them with the pure `EntityResolver` exactly as before. There are two sources, chosen
 * per project kind:
 *   - `legacyResolverSource` (a legacy project, and every call with the engine flag off): the engine's lists joined
 *     with the DB, byte for byte the code that used to sit inline in the helpers.
 *   - `coreResolverSource` (a core project): the core document (`CoreDocumentStore`). Tracks carry `name` and `role`,
 *     scenes their `name`, and the FX rack comes from the track's `chain`. No engine call, no DB read.
 *
 * Each source hands back the SAME inputs the helpers always took (the engine-list shapes plus the DB enrichment), so
 * the scoring, the clarification envelopes and the not-found envelopes are one code path for both kinds
 * (resolver-source-parity.test.ts: one fixture, both sources, same resolutions).
 */

import { currentCoreRoutedTool } from '../../services/core-routed-call';
import { CORE_ROUTED_TOOLS, CORE_SERVED_PLUGIN_SKILLS } from '../tool-core-classification';
import { isCoreEngineSessionTool, isCoreSharedRoute } from './core-shared-route';
import { getSharedEngine } from '../../../audio-engine/engine-client';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { coreScenes, coreTracks, findCoreTrack, type CoreDocument, type CoreSlot } from '../../services/core-document';
import { coreChordProgression } from '../../services/core-dto-adapter';
import { isCoreProjectOpen, isCoreProjectOpening } from '../../services/core-project-state';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { coreTrackRole } from '../../services/core-meta';

/** An engine track as the track list reports it (bridge-interface.ts `TrackInfo`, the fields the resolver reads). */
export interface SourceTrack {
  id: string;
  name: string;
  role?: string | null;
  muted?: boolean;
  solo?: boolean;
  /** the legacy engine's fader position (0–1, `getSliderPos()`), as the engine reports it. */
  volume?: number;
  updatedAt?: number;
  sasTrackId?: string;
}

/** A scene's enrichment (the core document's; the legacy source has none: S-591C). */
export interface SourceSceneMeta {
  id: string;
  displayName: string;
  engineSceneId: string | null;
  genre?: string | null;
  key?: string | null;
  mode?: string | null;
  barsPerChord?: number | null;
  chordCount?: number | null;
  lengthBars?: number | null;
}

export interface SourcePlugin {
  pluginId: string;
  name: string;
  index: number;
  enabled: boolean;
}

export type SourceFailure = { ok: false; error: string };

export type TrackInputs =
  | {
      ok: true;
      tracks: SourceTrack[];
      dbByEngineId: Map<string, { role: string | null; display_name: string }>;
      /** A selector that names a track by another id (its DB uuid, its sasTrackId) → the engine id, else null. */
      alias(selector: string): string | null;
    }
  | SourceFailure;

export type SceneInputs = { ok: true; scenes: Array<{ id: string; name: string }>; dbScenes: SourceSceneMeta[] } | SourceFailure;

export type FxInputs = { ok: true; plugins: SourcePlugin[] } | SourceFailure;

export interface ResolverSource {
  readonly kind: 'legacy' | 'core';
  loadTracks(): Promise<TrackInputs>;
  loadScenes(): Promise<SceneInputs>;
  loadFx(trackId: string): Promise<FxInputs>;
}

// ---------------------------------------------------------------------------------------------------------------
// Legacy: engine + DB (moved here unchanged from prerequisites.ts)
// ---------------------------------------------------------------------------------------------------------------

/**
 * A selector naming a track by its stable app id (`sasTrackId`) resolves to that track's engine id. S-591C (D-879): the
 * music-DB alias (a DB row id → its `engine_track_id`) is gone: it was read only for a bound legacy project, and none
 * is ever bound once the DB is retired (D-672), so it never ran.
 */
function trackSelectorEngineAlias(selector: string, tracks: ReadonlyArray<{ id: string; sasTrackId?: string }>): string | null {
  const s = selector.trim();
  if (!s || tracks.some((t: { id: string }) => t.id === s)) return null;
  const stamped = tracks.find((t: { sasTrackId?: string }) => t.sasTrackId === s);
  return stamped ? stamped.id : null;
}

export const legacyResolverSource: ResolverSource = {
  kind: 'legacy',

  async loadTracks(): Promise<TrackInputs> {
    const engine = await getSharedEngine();
    const listResult = await engine.getTrackList();
    if (!listResult.ok || !listResult.data) return { ok: false, error: listResult.error || 'Unknown engine error' };
    const tracks: SourceTrack[] = listResult.data;

    // Engine TrackInfo has NO `role` field (a DB-only attribute). S-591C (D-879): the legacy source joined the engine's
    // list with the music DB's rows of the bound legacy project for role + display_name; none is ever bound once the DB
    // is retired (D-672), so the join never ran and the enrichment is empty.
    const dbByEngineId = new Map<string, { role: string | null; display_name: string }>();
    return {
      ok: true,
      tracks,
      dbByEngineId,
      alias: (selector: string): string | null => trackSelectorEngineAlias(selector, tracks),
    };
  },

  async loadScenes(): Promise<SceneInputs> {
    const engine = await getSharedEngine();
    const listResult = await engine.getSceneList();
    if (!listResult.ok || !listResult.data) return { ok: false, error: listResult.error || 'Unknown engine error' };
    // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672):
    // listScenesInCurrentProject() answered [] without a read, so the engine's scenes carry no DB enrichment.
    const dbScenes: SourceSceneMeta[] = [];
    return { ok: true, scenes: listResult.data, dbScenes };
  },

  async loadFx(trackId: string): Promise<FxInputs> {
    const engine = await getSharedEngine();
    const listResult = await engine.getPluginList(trackId);
    if (!listResult.ok || !listResult.data) return { ok: false, error: listResult.error || 'Unknown engine error' };
    return { ok: true, plugins: listResult.data };
  },
};

// ---------------------------------------------------------------------------------------------------------------
// Core: the document
// ---------------------------------------------------------------------------------------------------------------

/** the legacy engine's fader position for a level in dB (the legacy engine `decibelsToVolumeFaderPosition`; the inverse of
 * volume-conversion.ts `engineFaderPositionToDb`). */
export function faderPositionForDb(db: number): number {
  return db > -100 ? Math.exp((db - 6) / 20) : 0;
}

/** A slot's display name: what the C++ engine's `plugin.list` calls the same plugin. */
export type SlotNamer = (slot: CoreSlot) => string;

/** Names the C++ engine exposes for Core's legacy built-ins. */
const BUILTIN_NAMES: Record<string, string> = {
  reverb: 'Reverb',
  delay: 'Delay',
  chorus: 'Chorus',
  phaser: 'Phaser',
  compressor: 'Compressor/Limiter',
  eq4: '4-Band Equaliser',
};

/**
 * The default namer. An external plugin is named by `scanName` when the caller has a scan list (the app keeps no
 * scan cache it can read synchronously; S5/B4 brings `plugin.scan` on the core), else from its identifier; a
 * built-in by its legacy-engine name; the core's own slots by their type.
 */
export function defaultSlotName(slot: CoreSlot, scanName?: (identifier: string) => string | null): string {
  const f = slot.fields;
  if (slot.type === 'external') {
    const identifier = typeof f.identifier === 'string' ? f.identifier : '';
    const scanned = identifier && scanName ? scanName(identifier) : null;
    if (scanned) return scanned;
    // The plugin identifier string is "<format>-<name>-<file hash>-<uid>" (the name may hold '-'): the name part.
    const parts = identifier.split('-');
    if (parts.length >= 4) return parts.slice(1, -2).join('-');
    return identifier || 'Plugin';
  }
  if (slot.type === 'builtin') {
    const b = typeof f.builtin === 'string' ? f.builtin : '';
    return BUILTIN_NAMES[b] ?? b ?? 'Plugin';
  }
  if (slot.type === 'sampler') return 'Sampler';
  if (slot.type === 'ducker') return 'Ducker';
  if (slot.type === 'motion') return 'Motion';
  return slot.type;
}

/** The resolver's inputs from a document (pure; the parity test calls it directly). */
export function coreTrackInputs(doc: CoreDocument): TrackInputs {
  const places = coreTracks(doc.project);
  const tracks: SourceTrack[] = places.map(({ track: t }) => ({
    id: t.id,
    name: t.name,
    muted: t.muted,
    solo: t.soloed,
    volume: faderPositionForDb(t.levelDb),
    sasTrackId: t.id,
  }));
  const dbByEngineId = new Map(places.map(({ track: t }) => [t.id, { role: coreTrackRole(t), display_name: t.name }] as const));
  // Ids are identity on a core project: there is no other id to alias.
  return { ok: true, tracks, dbByEngineId, alias: (): string | null => null };
}

export function coreSceneInputs(doc: CoreDocument): SceneInputs {
  const places = coreScenes(doc.project);
  return {
    ok: true,
    // The legacy engine list names a scene by its uuid (scene-service.ts), and the DB row carries the user's name.
    scenes: places.map(({ scene }) => ({ id: scene.id, name: scene.id })),
    dbScenes: places.map(({ scene }) => {
      const { progression } = coreChordProgression(scene);
      return {
        id: scene.id,
        displayName: scene.name,
        engineSceneId: scene.id,
        genre: null,
        key: scene.key?.tonic ?? null,
        mode: scene.key?.mode ?? null,
        barsPerChord: progression.chords.length > 0 ? progression.barsPerChord : null,
        chordCount: progression.chords.length > 0 ? progression.chords.length : null,
        lengthBars: scene.lengthBars,
      };
    }),
  };
}

/**
 * S-631: the name the app recorded for a slot it loaded (`meta['app.plugins'][slotId].name`, core-plugin-hosting.ts),
 * which is the scan's name ("SAS Lab Knobs"). The document's External holds only the class id, so without it an
 * External the app loaded resolved under its identifier and an fx selector by its name missed it.
 */
function recordedSlotName(meta: Record<string, unknown>, slotId: string): string | null {
  const all = meta['app.plugins'];
  if (typeof all !== 'object' || all === null) return null;
  const r = (all as Record<string, unknown>)[slotId];
  if (typeof r !== 'object' || r === null) return null;
  const n = (r as { name?: unknown }).name;
  return typeof n === 'string' && n.length > 0 ? n : null;
}

export function coreFxInputs(doc: CoreDocument, trackId: string, name: SlotNamer = (s: CoreSlot): string => defaultSlotName(s)): FxInputs {
  const place = findCoreTrack(doc.project, trackId);
  if (!place) return { ok: false, error: `Track ${trackId} is not in the project document` };
  return {
    ok: true,
    plugins: place.track.chain.map((slot, index) => ({ pluginId: slot.id, name: recordedSlotName(place.track.meta, slot.id) ?? name(slot), index, enabled: slot.enabled })),
  };
}

const NOT_LOADED = 'The project document is not loaded yet.';

export const coreResolverSource: ResolverSource = {
  kind: 'core',
  loadTracks(): Promise<TrackInputs> {
    const a = activeCoreDocument();
    return Promise.resolve(a ? coreTrackInputs(a.doc) : { ok: false, error: NOT_LOADED });
  },
  loadScenes(): Promise<SceneInputs> {
    const a = activeCoreDocument();
    return Promise.resolve(a ? coreSceneInputs(a.doc) : { ok: false, error: NOT_LOADED });
  },
  loadFx(trackId: string): Promise<FxInputs> {
    const a = activeCoreDocument();
    return Promise.resolve(a ? coreFxInputs(a.doc, trackId) : { ok: false, error: NOT_LOADED });
  },
};

/** The source for the open project's kind. The flag off never opens a core project, so it is always legacy then. */
export function activeResolverSource(): ResolverSource {
  return isCoreProjectOpen() ? coreResolverSource : legacyResolverSource;
}

// ---------------------------------------------------------------------------------------------------------------
// The project gate on core projects (red team S5)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The actions that may run on a core project in S3: reads that are served from the document. Every other action
 * that asks for the bound project is refused up front on a core project until S4 routes its writes (doc 12 §4:
 * `unsupported_in_core_project`), so no legacy handler can write the music DB for a core project.
 */
export const CORE_READ_ACTIONS: ReadonlySet<string> = new Set<string>([
  'sas_inspect_project',
  // They read the open document and write into Live's own folder, as the button does.
  'ableton_export_scene',
  'ableton_export_project',
]);
// The selector resolvers (`find*BySelector`) answer only these actions on a core project too (coreResolverRefusal).

/**
 * S-483 r3 (S2 re-read S-A): while a core project is being OPENED (the outgoing project released, the new one not yet
 * adopted), no resolver or bound-project lookup may answer from the legacy DB, which still holds the outgoing project.
 * Every action gets this retryable refusal until the open lands or rolls back.
 */
export function coreOpeningResult(action: string): OperationResult {
  // `no_project_bound` (retryable): for the few seconds of an open no project is bound; not a new category, which
  // would move the shared tool-result types.
  const remediation = mkRemediation('no_project_bound', {
    reason: 'A project is still opening; retry in a moment.',
    retryable: true,
  });
  return {
    success: false,
    action,
    message: 'A project is still opening; retry in a moment.',
    error: 'PROJECT_STILL_LOADING',
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}

function openingRefusal(action: string): { ok: false; errorResult: OperationResult } | null {
  return isCoreProjectOpening() && !isCoreProjectOpen() ? { ok: false, errorResult: coreOpeningResult(action) } : null;
}

/** The refusal of an action that does not run on core projects yet (doc 12 §4). */
export function coreUnsupportedResult(action: string): OperationResult {
  const remediation = mkRemediation('engine_feature_unavailable', {
    reason: `'${action}' is not available on projects made with the new engine yet.`,
    retryable: false,
  });
  return {
    success: false,
    action,
    message: `'${action}' is not available on projects made with the new engine yet.`,
    error: 'unsupported_in_core_project',
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}

/**
 * `requireProject` on a core project: the project from the document for a core read action, the refusal for any
 * other action; null when no core project is open (the legacy check runs).
 */
export function coreBoundProjectFor(
  action: string
): { ok: true; project: { id: string; name: string; activeSceneId: string | null } } | { ok: false; errorResult: OperationResult } | null {
  const opening = openingRefusal(action);
  if (opening) return opening;
  if (!isCoreProjectOpen()) return null;
  // S-636: a shared handler running as its core handler binds the project from the document (core-shared-route.ts).
  // S-651: an engine-session tool (the clip launcher's flags) binds it too: its body touches no project truth.
  if (!CORE_READ_ACTIONS.has(action) && !isCoreSharedRoute(action) && !isCoreEngineSessionTool(action)) {
    return { ok: false, errorResult: coreUnsupportedResult(action) };
  }
  const a = activeCoreDocument();
  if (!a) {
    return {
      ok: false,
      errorResult: { success: false, action, message: NOT_LOADED, error: NOT_LOADED, suggestion: 'Retry in a moment; if it persists, reopen the project.' },
    };
  }
  return { ok: true, project: { id: a.state.id, name: a.doc.project.name, activeSceneId: a.doc.session.decks['loop-a'].activeSceneId } };
}

/**
 * Round 3 S-A: the selector resolvers' own gate. On a core project only a core read path may resolve against the
 * document; any other caller (a tool that resolves and then writes through the legacy engine calls, with or without
 * `requireProject`) gets the refusal before anything is read. Null when no core project is open or the action reads.
 */
export function coreResolverRefusal(action: string): { ok: false; errorResult: OperationResult } | null {
  const opening = openingRefusal(action);
  if (opening) return opening;
  if (!isCoreProjectOpen() || CORE_READ_ACTIONS.has(action)) return null;
  // S-487 (S4), deliberate: a CORE handler resolves against the document and writes intents only, never the legacy
  // engine or DB. It passes only while the registry runs it (runCoreRouted) AND its tool is core-routed in the ledger
  // (tool-core-classification.ts); a legacy handler, an IPC or panel caller, or any other action is still refused.
  if (isCoreRoutedHandlerRunning()) return null;
  return { ok: false, errorResult: coreUnsupportedResult(action) };
}

/**
 * S-487: whether a core-routed tool's core handler is running now (the mark plus the ledger, both). S-639 B6: a served
 * panel skill on its core skill host (services/core-skill-host.ts) carries the mark too: it resolves against the
 * document and writes only through the panel door.
 */
function isCoreRoutedHandlerRunning(): boolean {
  const tool = currentCoreRoutedTool();
  return tool !== undefined && (CORE_ROUTED_TOOLS.includes(tool) || CORE_SERVED_PLUGIN_SKILLS.has(tool));
}
