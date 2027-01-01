/**
 * GeneratorPanelAdapter — the family-specific contract a generator panel
 * supplies to the shared panel-core (useGeneratorPanelCore + GeneratorPanelShell).
 *
 * The core owns everything the three historical panel monoliths duplicated:
 * track load/reconcile, event subscriptions, prompt persistence, mixer/FX ops,
 * drawer + piano-roll wiring, shuffle cycling, transition crossfade/fade
 * machinery, and the render skeleton. The adapter supplies what genuinely
 * differs per family: sound serialization, the 🎲 resolver, the generation
 * pipeline body, create-track options, prompts/parsers, identity strings,
 * feature flags, and (optionally) custom multi-track group rendering.
 *
 * Adapter instances MUST be referentially stable across renders — build them
 * in a `useMemo(() => createXAdapter(host), [host])`. An unstable adapter
 * re-creates the core's loadTracks callback every render (the historical
 * useSoundHistory render-loop failure mode).
 *
 * @since SDK 2.35.0
 */

import type { ReactNode } from 'react';
import type {
  PluginHost,
  PluginTrackHandle,
  PluginMidiNote,
  CreateTrackOptions,
  TrackSoundSnapshot,
  SceneFamilyTrack,
} from '../types/plugin-sdk.types';
import type { UseSoundHistoryResult } from '../hooks/useSoundHistory';
import type { TrackRowDragProps } from '../hooks/useTrackReorder';
import type { TrackLevelsHandle } from '../hooks/useTrackLevels';
import type { SDKTrackRowProps } from '../components/TrackRow';
import type { DrawerTab } from '../components/TrackDrawer';
import type { GeneratorTrackState } from './track-state';
import type { GenerationStep } from './generation-progress';
import type { GroupParseSpec, ResolvedTrackGroup, TrackGroupMeta } from './group-meta';
import type { LLMNoteResponse } from './panel-helpers';

// ============================================================================
// Identity + features
// ============================================================================

/**
 * Family identity strings + numeric knobs. All panel test-ids derive from
 * `familyKey` (`add-<key>-track-button`, `<key>-section`, `<key>-view-toggle`,
 * `no-scene-placeholder-<key>`, `no-contract-placeholder-<key>`,
 * `<key>-import`, `<key>-sound-import`, `<key>-transition-designer`) — the
 * synth panel's historical ids are exactly this derivation with key 'synth'.
 */
export interface PanelIdentity {
  /** Test-id + focus-selector stem, e.g. 'synth'. */
  familyKey: string;
  /** Human label for the TransitionDesigner header, e.g. 'Synths'. */
  familyLabel: string;
  /** New-track name prefix, e.g. 'synth' → `synth-<ts>`. */
  trackNamePrefix: string;
  /** Console log tag, e.g. 'SynthGeneratorPanel'. */
  logTag: string;
  /** Normal row accent, e.g. '#A78BFA'. */
  accentColor: string;
  /** Crossfade/fade row accent, e.g. '#9333EA'. */
  transitionAccentColor: string;
  /** Bulk placeholder left-border accent, e.g. '#3B82F6'. */
  placeholderAccentColor: string;
  /** Per-plugin per-scene track budget (host enforces 16 too). */
  maxTracks: number;
  /** Progress-bar pacing for one generation. */
  estimatedGenerationMs: number;
  /** Header button label; default 'Add Track'. */
  addTrackLabel?: string;
  /** Header button label; default 'Import Track'. */
  importTrackLabel?: string;
  /** Export dialog default filename; default 'midi-tracks'. */
  exportDefaultName?: string;
  /**
   * Plugin id treated as the family's built-in default instrument in the Pick
   * tab (select it ⇒ close drawer instead of entering the editor stage).
   * Default 'Surge XT'.
   */
  defaultInstrumentPluginId?: string;
}

/** Which core surfaces this family mounts. */
export interface PanelFeatureFlags {
  /**
   * Generation derives its prompt entirely from track state (e.g. the track's
   * role), so there is no prompt to type. Waives the empty-prompt gate, which
   * otherwise silently no-ops the button for promptless rows.
   *
   * This says nothing about whether the model is called — set
   * `localGeneration` for that. @since 2.59.0
   */
  promptlessGeneration?: boolean;
  /**
   * Generation needs no network: no `generateWithLLM`, no gateway. Waives the
   * sign-in gate. Leave unset for anything that calls the model, or an
   * unauthenticated user gets an unexplained failure rather than a prompt to
   * sign in. @since 2.62.0
   */
  localGeneration?: boolean;
  /** Pick tab + instrument descriptors + editor stage (synth: true). */
  instrumentPicker: boolean;
  /** COMPOSING bar + bulk placeholder hybrid phase (synth: true). */
  bulkComposePlaceholders: boolean;
  /** "Export Tracks" ZIP button (synth: true). */
  exportMidi: boolean;
  /** Transition scene designer + crossfade/fade rows (synth: true). */
  transitionDesigner: boolean;
  /** ImportTrackModal + port-track flow + sound-import drawer action (synth: true). */
  importTracks: boolean;
  /**
   * Sidechain (kick→bass ducking) cluster on the bus strip — the panel's
   * summed output dips on every kick in the scene. Opt-in per family (bass
   * ships it first); the shell additionally gates on host support, so the
   * flag is inert on pre-2.52 hosts. @since 2.52.0
   */
  busSidechain?: boolean;
  /**
   * Motion (tempo-locked filter wobble) cluster on the bus strip — a
   * per-sample filter LFO/sweep on the panel's summed output (dubstep
   * wobble, gate chops, build sweeps). Opt-in per family (bass ships it
   * first); the shell additionally gates on host support, so the flag is
   * inert on pre-2.54 hosts. @since 2.54.0
   */
  busMotion?: boolean;
  /**
   * Opt into ALT-TRACK groups: the drawer's "Alternatives" section (pick
   * another of this panel's tracks) plus the stacked bracket row that renders
   * a group's members together. Grouped tracks are interchangeable variants
   * of one part — round-robined one-per-loop by the host and staggered across
   * the arrangement by the arranger.
   *
   * Unlike `groupExtensions` families, membership is first-class HOST state
   * (track columns), so the panel supplies no parser or renderer — the shell
   * owns both. The shell also gates on host support, leaving the flag inert
   * on pre-2.66 hosts. @since 2.66.0
   */
  altTracks?: boolean;
}

// ============================================================================
// Sound + shuffle adapters
// ============================================================================

/** How this family captures / applies / copies a track's SOUND. */
export interface PanelSoundAdapter {
  /**
   * Re-apply an opaque sound-history descriptor (useSoundHistory's applySound).
   * Synth: `{state, stateType}` through set(Raw)PluginState's dual path.
   */
  applySound(trackId: string, descriptor: unknown): Promise<void>;
  /** Restore a stored history entry with the family's compatibility checks. */
  restoreHistorySound?(trackId: string, descriptor: unknown): Promise<void>;
  /**
   * Snapshot the track's current sound as a history descriptor, or null when
   * the track has no instrument. The CORE records it into soundHistory.
   */
  captureSoundDescriptor(trackId: string): Promise<{ descriptor: unknown } | null>;
  /**
   * Apply a host.getTrackSound snapshot to a track AND persist it as the
   * track's durable identity (persistTrackPresetState or family equivalent —
   * REQUIRED or the transition drift-resync never converges). Returns the
   * applied label. Used by crossfade/fade copy + drift-resync.
   */
  copySnapshot(trackId: string, snap: TrackSoundSnapshot, writer?: PluginHost): Promise<string>;
  /**
   * Convert a host.getTrackSound snapshot into this family's sound-history
   * descriptor (synth: `{state, stateType}`). Used by the drawer's sound
   * import so the imported sound lands in history with the right shape.
   */
  descriptorFromSnapshot(snap: TrackSoundSnapshot): unknown;
  /** Snapshot kind accepted by the drawer's "Import <noun>" (synth: 'preset'). */
  acceptedSnapshotKind: 'preset' | 'sample' | 'instrument';
  /** Sound-history cap (synth: 12 — Surge blobs are large). */
  historyMax: number;
  /** Drawer action label, e.g. 'Import Preset'. */
  importSoundLabel: string;
  /** Noun for import toasts: 'No <noun> to import' / '<Noun> imported'. */
  importNoun: string;
  /** History label for the lazily-seeded pre-shuffle sound, e.g. 'Previous preset'. */
  previousSoundLabel: string;
  /**
   * Linked-sound groups (@since SDK 2.48.0): the sibling tracks a sound
   * change on `track` should also apply to, or null/[] when the track is not
   * in a linked group (or the group's link toggle is OFF). Return ALL linked
   * members — the core filters: the source track is always dropped, and
   * preset-level broadcasts (shuffle / history-restore / sound-import) skip
   * siblings whose instrument differs from the source's (a Surge blob must
   * not land on Kontakt). Pick-tab instrument swaps broadcast to every
   * sibling unfiltered — that is what converges a mixed group.
   */
  broadcastTargets?(
    track: GeneratorTrackState,
    services: GenerationServices,
  ): Promise<Array<{ engineId: string; dbId: string; label?: string }> | null>;
  /**
   * Persist a descriptor as the track's DURABLE sound identity WITHOUT
   * re-applying it (the descriptor-space half of copySnapshot). The linked
   * broadcast calls it per target — and on the source after restore/import,
   * which apply live-only — so getTrackSound / transitions / agent tools
   * read the truth. Best-effort; families without a durable store omit it.
   * @since SDK 2.48.0
   */
  persistDescriptor?(trackId: string, descriptor: unknown, label: string): Promise<void>;
  /**
   * Did the track's instrument actually load the sound just applied? The
   * linked broadcast awaits it per target and re-applies a 'not_applied' part
   * once (see `runLinkedBroadcast`'s `verifyTarget`). 'unknown' = can't tell
   * (old host, timeout) → treated as applied. @since SDK 3.22.0
   */
  awaitSoundApplied?(
    trackId: string,
    opts?: { timeoutMs?: number },
  ): Promise<'verified' | 'not_applied' | 'unknown'>;
}

/** The 🎲: pick + apply one new sound, honoring the exclusion cycle. */
export interface PanelShuffleAdapter {
  /**
   * Pick + apply a sound not in `excludeNames`. Throw when the pool is
   * exhausted (`isExhaustedError` must recognize it) — the core wipes the
   * track's history and retries once with an empty exclusion list.
   */
  shuffle(track: GeneratorTrackState, excludeNames: string[]): Promise<{ appliedName: string }>;
  /**
   * Pick + apply an acoustic cousin of the track's pinned anchor preset not in `excludeNames`.
   * Presence lights up the desktop `[ Shuffle | ≈ ]` cap and the drawer's `≈ Try Similar` action.
   */
  shuffleSimilar?(track: GeneratorTrackState, excludeNames: string[]): Promise<{ appliedName: string }>;
  /** Distinguish "pool exhausted" (expected; cycle resets) from real failures. */
  isExhaustedError(err: unknown): boolean;
}

// ============================================================================
// Generation strategy
// ============================================================================

/**
 * Capabilities the core hands to the generation strategy (and group
 * renderers). Built fresh per call — do not cache across renders.
 */
export interface GenerationServices {
  host: PluginHost;
  activeSceneId: string | null;
  /** Live track list snapshot at call time. */
  tracks: GeneratorTrackState[];
  /** Patch one track's state (object merge or functional update). */
  updateTrack(
    trackId: string,
    patch: Partial<GeneratorTrackState> | ((t: GeneratorTrackState) => GeneratorTrackState),
  ): void;
  /** Escape hatch for multi-track updates (reconcile flows). */
  setTracks: React.Dispatch<React.SetStateAction<GeneratorTrackState[]>>;
  reloadTracks(incremental?: boolean): Promise<void>;
  soundHistory: UseSoundHistoryResult;
  /** Engine id → stable DB UUID (falls back to the input when unknown). */
  engineToDbId(trackId: string): string;
  /** The ONLY scene-data key builder (always dbId-based). */
  trackDataKey(dbId: string, suffix: string): string;
  /** Latch a track as piano-roll-loaded (post-generation seeding). */
  markEditLoaded(trackId: string): void;
  /** Create a family track (adapter options, and the next free name, such as "Arp 2"). */
  createFamilyTrack(): Promise<PluginTrackHandle>;
  /** Resolved groups for a registered group extension. */
  resolvedGroups<M>(metaKey: string): ResolvedTrackGroup<M, GeneratorTrackState>[];
  /**
   * The family sound adapter. Always present when built by the core's
   * makeServices; optional only for pre-2.48 hand-built test services.
   * @since SDK 2.48.0
   */
  sound?: PanelSoundAdapter;
  /**
   * Report the current step of THIS generation turn — drives the prompted
   * row's progress overlay (dynamic label + optional honest bar floor). Bound
   * by the core to the generating track and spliced in per turn; absent in
   * hand-built test services and in services built for non-generation
   * consumers (group renderers, broadcasts). Strategies must call it as
   * `services.reportStep?.(...)`. @since SDK 3.11.0
   */
  reportStep?(step: GenerationStep): void;
}

/**
 * One prompt-driven generation turn. The core owns the wrapper: prompt/auth
 * gates, `isGenerating: true`, and the catch (error patch + 'Generation
 * failed' toast). The strategy owns the body — synth: LLM → clip on THIS
 * track → mute → role persist → shufflePreset → success patch; bass: LLM line
 * → validate/split → reconcile member tracks → per-voice clips + presets →
 * metas → reload.
 */
export interface PanelGenerationStrategy {
  generate(track: GeneratorTrackState, services: GenerationServices): Promise<void>;
}

// ============================================================================
// Group extensions (generic multi-track rows)
// ============================================================================

/** Core per-track handlers, same instances the normal rows use. */
export interface CoreTrackHandlers {
  promptChange(trackId: string, prompt: string): void;
  generate(trackId: string): void;
  /** @since SDK 3.25.0 */
  stopGenerating(trackId: string): void;
  shuffle(trackId: string): void;
  shuffleSimilar?(trackId: string): void;
  /**
   * One-shot linked sync (@since SDK 2.48.0): broadcast the track's CURRENT
   * sound to its linked siblings — the affordance for patch changes made
   * inside a plugin's own editor (no change event to hook).
   */
  syncSoundToGroup(trackId: string): void;
  copy(trackId: string): void;
  delete(trackId: string): void;
  muteToggle(trackId: string): void;
  soloToggle(trackId: string): void;
  volumeChange(trackId: string, volume: number): void;
  panChange(trackId: string, pan: number): void;
  tabChange(trackId: string, tab: DrawerTab): void;
  toggleDrawer(trackId: string): void;
  toggleFxDrawer(trackId: string): void;
  closeDrawer?(trackId: string): void;
  notesChange(trackId: string, notes: PluginMidiNote[]): void;
  progressChange(trackId: string, pct: number): void;
}

/** Render-time context handed to a group extension's renderGroup. */
export interface GroupRenderContext {
  services: GenerationServices;
  anySolo: boolean;
  supportsMeters: boolean;
  levels?: TrackLevelsHandle;
  handlers: CoreTrackHandlers;
  /**
   * Build the shell's default TrackRow for a member with per-row overrides —
   * group renderers stack these instead of reimplementing the ~50-prop plumbing.
   */
  renderDefaultTrackRow(
    track: GeneratorTrackState,
    overrides?: Partial<SDKTrackRowProps>,
    drag?: TrackRowDragProps,
  ): ReactNode;
  /** Optimistic group mute (crossfade group-control pattern). */
  setGroupMute(trackIds: string[], muted: boolean): void;
  /** Optimistic group solo. */
  setGroupSolo(trackIds: string[], solo: boolean): void;
  /**
   * Delete all member tracks + their `track:<dbId>:<suffix>` scene-data keys
   * (per cleanupKeySuffixes) + prune local state. Best-effort per member.
   * `edit`: the host of the Undo step this is a part of (`inOneEdit`); without it the deletion is a step of its own.
   */
  deleteGroup(
    members: Array<{ engineId: string; dbId: string }>,
    cleanupKeySuffixes: string[],
    edit?: PluginHost,
  ): Promise<void>;
  /**
   * Whether this group is visually collapsed (@since SDK 2.48.0). The shell
   * owns the state and persists it per group in scene-data
   * (`track:<groupId>:groupUi`); renderGroup wraps its member rows in
   * `{!ctx.collapsed && …}` and renders a GroupCollapseChevron in its header.
   */
  collapsed?: boolean;
  /** Toggle this group's collapsed state (persisted). @since SDK 2.48.0 */
  onToggleCollapse?: () => void;
}

/**
 * A family-registered multi-track group row (the crossfade seam,
 * parameterized). Members of complete groups render through `renderGroup`
 * and are excluded from the normal row list; incomplete groups degrade to
 * normal rows per `isComplete`.
 */
export interface PanelGroupExtension<M = unknown> extends GroupParseSpec<M> {
  /**
   * Completeness policy (default: every parsed member's track is live).
   * Bass voice-groups: the anchor member (voiceIndex 0) must be live.
   */
  isComplete?(
    group: ResolvedTrackGroup<M, GeneratorTrackState>,
    parsed: TrackGroupMeta<M>,
  ): boolean;
  renderGroup(
    group: ResolvedTrackGroup<M, GeneratorTrackState>,
    ctx: GroupRenderContext,
  ): ReactNode;
}

// ============================================================================
// Transition group adapter (verbatim group fades)
// ============================================================================

/**
 * One member of a verbatim group fade — a SOURCE track (from/to scene) whose
 * MIDI + sound + FX are copied byte-exact into the transition scene.
 * @since SDK 2.41.0
 */
export interface VerbatimFadeMember {
  /** Source track DB row id. */
  dbId: string;
  /** Source track display name (per-member fade caption). */
  name: string;
  role?: string;
  /** Stable order within the group (bass: voiceIndex; anchor = 0). */
  memberIndex: number;
  /** Short per-member label, e.g. the bass partition ('low', 'offbeats'). */
  memberLabel?: string;
  /** Opaque family meta round-tripped into `writeGroupMetas` (bass: BassVoiceMeta). */
  familyMeta?: unknown;
}

/**
 * Group-shaped transition behavior for families whose "track" is a VOICE
 * GROUP of N tracks (bass basslines). Registering this switches the panel's
 * Transition Designer to FADE-ONLY (`fadeOnly: true` is the only supported
 * mode — a 1:1 MIDI crossfade is undefined between groups of different voice
 * counts) with one board cell per GROUP, and `onCreateFade` routes to the
 * core's `handleCreateVerbatimGroupFade`: every member is copied VERBATIM
 * (MIDI clamped to the transition span + exact sound + FX chain — NO LLM) and
 * the whole group fades together under one slider. @since SDK 2.41.0
 */
export interface PanelTransitionGroupAdapter {
  /** v1: group families are fade-only; crossfade rows never render. */
  fadeOnly: true;
  /**
   * Collapse a scene's family tracks into designer SUBJECTS: one entry per
   * group (carrying the ANCHOR's dbId so exclude/row keys work unchanged)
   * plus loose tracks passed through. Called per column after
   * `listSceneFamilyTracks`.
   */
  mapColumnSubjects(sceneId: string, tracks: SceneFamilyTrack[]): Promise<SceneFamilyTrack[]>;
  /**
   * Expand a subject (anchor dbId) back into its ordered members. A loose
   * track returns a single member with memberIndex 0.
   */
  expandSubject(sceneId: string, subjectDbId: string): Promise<VerbatimFadeMember[]>;
  /**
   * Persist the family's own group metas for the COPIED tracks in the
   * transition scene (bass: `track:<newDbId>:bassVoice` rows sharing
   * groupId = newAnchorDbId) so the Tracks view renders them as a proper
   * family group.
   */
  writeGroupMetas(
    transitionSceneId: string,
    copies: Array<{ newDbId: string; member: VerbatimFadeMember }>,
    newAnchorDbId: string,
    /** What to write with: the copies, their fades and these are one Undo step. */
    writer: PluginHost,
  ): Promise<void>;
  /** Scene-data key suffixes to delete per member on rollback/delete (bass: ['bassVoice']). */
  cleanupKeySuffixes: string[];
  /**
   * Default fade midpoint per direction. Bass staggers them (out→0.35,
   * in→0.65) so the outgoing and incoming groups avoid low-end overlap.
   * Default 0.5.
   */
  defaultSliderPos?(direction: 'in' | 'out'): number;
  /** Progress-bar pacing for one group fade (LLM-free; default the designer's fade estimate). */
  fadeEstimateMs?: number;
  /** Group-fade row header label, e.g. `Bassline (3 voices)`. Default `Group (N tracks)`. */
  groupRowLabel?(memberCount: number): string;
}

// ============================================================================
// The adapter
// ============================================================================

/**
 * The track a cross-panel port was pulled from, handed to
 * `applyPortedTrackSound` so a family can decide whether the source's SOUND
 * travels with the MIDI. @since SDK 2.68.0
 */
export interface PortedTrackSource {
  /** Source track's DB row id — the selector for `host.getTrackSound`. */
  trackDbId: string;
  /** Source track's display name (toasts / history labels). */
  trackName: string;
}

/** What `onTrackCreated` gets to work with (Add Track is scene-gated, so the scene is non-null). */
export interface TrackCreatedContext {
  /** Scene the track was created in. */
  activeSceneId: string;
  /** The ONE scene-data key builder (always dbId-based). */
  trackDataKey: (dbId: string, suffix: string) => string;
  /**
   * How the track was born (@since SDK 2.68.0):
   *
   *   'add'    — the header's Add Track button (an EMPTY track).
   *   'import' — a faithful cross-scene copy of one of this family's own
   *              tracks (`host.importTrack`): MIDI, preset, FX and the source's
   *              per-track scene-data all came across, keyed to the new dbId.
   *   'port'   — a cross-panel re-sound: MIDI + role copied from ANOTHER
   *              panel's track in this scene, sounded on a fresh family
   *              instrument (`applyPortedTrackSound`).
   *
   * Group families use it to stamp only the newborns that arrive carrying
   * content: bass anchors imports/ports as a voice-group of one, while Add
   * stays a plain row until the first generation. Pre-2.68 implementations
   * that ignore it keep behaving identically for all three.
   */
  origin: 'add' | 'import' | 'port';
  /** The host to write with: what is written with it is one Undo step with the track itself. */
  host: PluginHost;
}

export interface GeneratorPanelAdapter<M = unknown> {
  identity: PanelIdentity;
  features: PanelFeatureFlags;
  /** Options for host.createTrack (name is core-built). Synth: `{loadSynth:true}`, the host's built-in synth. */
  createTrackOptions(): Omit<CreateTrackOptions, 'name'>;
  /**
   * Port-flow sound step after the MIDI copy (cross-panel Import Track).
   * Synth: `host.shufflePreset(handle.id)` non-fatal.
   *
   * `source` (@since SDK 2.68.0) names the track the part came from, so a
   * family that CAN inherit the source's sound may read it via
   * `host.getTrackSound(source.trackDbId)` instead of picking a fresh one —
   * the bass panel does this when the source is Surge-state (its own tracks
   * host Surge XT, so the patch transfers). The core stays policy-free: it
   * hands over the selector and the family decides. Nothing carries across
   * unless an implementation asks for it.
   *
   * `edit` is the host to write with: the sound is then one Undo step with the track itself.
   */
  applyPortedTrackSound(
    handle: PluginTrackHandle,
    role?: string,
    source?: PortedTrackSource,
    edit?: PluginHost,
  ): Promise<void>;
  /**
   * Optional hook run right after a track is born — Add Track, cross-scene
   * Import Track, or a cross-panel port; `ctx.origin` says which (@since SDK
   * 2.68.0). Lets a family stamp per-track scene-data on the newborn — e.g.
   * the arp panel anchors every new track as a voice-group of ONE so the group
   * header's intent controls (voice count / rate / split) exist BEFORE the
   * first generation instead of appearing only after it (which wasted a
   * throwaway generation on defaults). The core reloads tracks after the hook
   * so stamped group metas resolve immediately. Failures are non-fatal — the
   * track lands as a plain row.
   * @since SDK 2.43.0
   */
  onTrackCreated?(handle: PluginTrackHandle, ctx: TrackCreatedContext): Promise<void>;
  /**
   * System prompt for the family's LLM calls (incl. core-owned crossfade/fade
   * generation). `timeSignature` (@since SDK 2.50.0) is the scene meter
   * ("N/D"); the core passes it so meter-aware families can append their
   * non-4/4 guidance (see `buildPluginMeterGuidance`). Implementations may
   * ignore it — omitting the parameter keeps the prompt 4/4-shaped.
   */
  buildSystemPrompt(validRoles: readonly string[], timeSignature?: string): string;
  /** Parse the family's LLM note responses (crossfade/fade flows). */
  parseNotesResponse(content: string): LLMNoteResponse | null;
  sound: PanelSoundAdapter;
  shuffle: PanelShuffleAdapter;
  generation: PanelGenerationStrategy;
  /** Custom multi-track group rows (bass voice groups). */
  groupExtensions?: PanelGroupExtension<M>[];
  /**
   * Group-shaped transition behavior (fade-only designer + verbatim group
   * fades). Registering this is what lights up `features.transitionDesigner`
   * for group families. @since SDK 2.41.0
   */
  transitionGroup?: PanelTransitionGroupAdapter;
  /** Patch the default TrackRow props per row (drum's sampleName fallback). */
  mapTrackRowProps?(track: GeneratorTrackState, props: SDKTrackRowProps): SDKTrackRowProps;
}

/** Panel-local render extension points around the shell's row list. */
export interface GeneratorPanelSlots {
  beforeRows?: ReactNode;
  afterRows?: ReactNode;
  /** Extra modals (rendered in the normal phase only). */
  modals?: ReactNode;
}
