/**
 * Typed domain events emitted by mutating tools.
 *
 * Tool handlers return `events: DomainEvent[]` in their OperationResult.
 * The ToolRegistry relays these to the renderer (IPC) and external agents (SSE).
 *
 * Design rationale: replaces the blunt "mutations:tool-executed → full reload"
 * model with granular per-mutation events so the UI can patch local state
 * instead of reloading everything. See Section 22 of docs-ai-planning/ai-orchestration-design.md.
 */

import type { Actor } from './actor';

/**
 * Where the mutation that produced this event came from. Used by the
 * UIOrchestrator (renderer) to gate auto-navigation: only non-`'user'`
 * provenance triggers UI side-effects, since user-driven actions already
 * control the UI directly.
 *
 * Stamped centrally by `ToolRegistry.execute()` based on the execution
 * context (HTTP header for `'agent'`/`'cli'`, IPC handler for `'user'`,
 * internal triggers for `'system'`). Tool handlers do NOT need to set it.
 */
export type Provenance = 'user' | 'agent' | 'cli' | 'system';

/** Common envelope for every domain event */
interface BaseDomainEvent<TType extends string, TPayload> {
  type: TType;
  /** Milliseconds since epoch when the event was emitted */
  timestamp: number;
  /** Optional job id this event was emitted from */
  jobId?: string;
  /**
   * Provenance of the mutation that produced this event. Optional in the
   * event-construction layer (`makeDomainEvent`); `ToolRegistry.execute()`
   * stamps a value before emitting to the bus, so subscribers see it set.
   * Treat unset as `'system'` defensively.
   */
  provenance?: Provenance;
  /**
   * S-387: position of this event in the process's one event stream (monotonic per app boot; the SSE frame id is
   * `<streamId>:<seq>`). Stamped by `DomainEventBus.emit()`; never set it by hand.
   */
  seq?: number;
  /** S-387: the intent (one top-level `ToolRegistry.execute()`) that produced this event; absent outside an intent. */
  intentId?: string;
  /** S-387: who acted. Stamped by the registry (or derived from `provenance` by the bus); `legacyProvenance(actor)` = provenance. */
  actor?: Actor;
  payload: TPayload;
}

// ── Scene events ──────────────────────────────────────────────────────────

export type SceneCreatedEvent = BaseDomainEvent<
  'scene:created',
  { sceneId: string; name: string; bpm?: number }
>;

export type SceneActivatedEvent = BaseDomainEvent<
  'scene:activated',
  { sceneId: string }
>;

export type SceneDeletedEvent = BaseDomainEvent<
  'scene:deleted',
  { sceneId: string }
>;

export type SceneRenamedEvent = BaseDomainEvent<
  'scene:renamed',
  { sceneId: string; oldName: string; newName: string }
>;

export type SceneQueuedEvent = BaseDomainEvent<
  'scene:queued',
  { sceneId: string }
>;

export type SceneMuteChangedEvent = BaseDomainEvent<
  'scene:mute-changed',
  { sceneId: string; muted: boolean }
>;

/**
 * S-374 (D-166): a scene's LEVEL changed (dB, −60..+6; 0 = unity) — one gain for the whole scene,
 * heard everywhere it plays. `sceneId` is the DB scene id (loop_sections.id).
 */
export type SceneLevelChangedEvent = BaseDomainEvent<
  'scene:level-changed',
  {
    sceneId: string;
    /** The level the scene plays at (in the arrangement: its level + any legacy scene gain). */
    levelDb: number;
    /** D-167: the part of `levelDb` that is a legacy S-270 scene gain, heard in the arrangement only. */
    legacyGainDb?: number;
  }
>;

export type SceneBarsChangedEvent = BaseDomainEvent<
  'scene:bars-changed',
  /** `chordsCleared`: the scene had chords and the new length cleared them (undo brings them back). */
  { sceneId: string; bars: number; chordsCleared?: boolean }
>;

export type SceneTimeSignatureChangedEvent = BaseDomainEvent<
  'scene:time-signature-changed',
  { sceneId: string; timeSignature: string }
>;

/**
 * A scene's EPHEMERAL sub-loop window (loop markers) changed. TRANSIENT
 * playback state (in-memory in scene-loop-range-service, resets on relaunch)
 * — never dirties the document and has zero effect on renders/freeze/bounce.
 * `startBar`/`endBar` are 0-based with an exclusive end; both null = cleared
 * (full-scene loop). Emitted by scene:setLoopRange / scene_set_loop_range
 * and by the clamp inside scene:setBars.
 */
export type SceneLoopRangeChangedEvent = BaseDomainEvent<
  'scene:loop-range-changed',
  { sceneId: string; startBar: number | null; endBar: number | null }
>;

/**
 * S-533: the engine core's plugin host changed state (`event.pluginHostChanged`, relayed by
 * services/core-plugin-host.ts): its snapshot and the words the app shows for it (null words: nothing to show).
 * Engine state, never document content.
 */
export type PluginHostChangedEvent = BaseDomainEvent<
  'plugin-host:changed',
  {
    available: boolean;
    state: 'none' | 'starting' | 'up' | 'backoff' | 'down' | 'unknown';
    reason: string | null;
    pid: number | null;
    attempts: number;
    restartHelps: boolean;
    lostChanges: Array<{ slotId: string; plugin: string; track: string | null; count: number }>;
    severity: 'error' | 'warning' | 'info' | null;
    title: string | null;
    message: string | null;
  }
>;

export type SceneMusicalContextChangedEvent = BaseDomainEvent<
  'scene:musical-context-changed',
  { sceneId: string; key?: string; chords?: string[]; genre?: string }
>;

export type TrackSceneChangedEvent = BaseDomainEvent<
  'track:scene-changed',
  { trackId: string; fromSceneId?: string; toSceneId: string }
>;

// ── Track events ──────────────────────────────────────────────────────────

export type TrackKind = 'synth' | 'audio' | 'sample';

export type TrackCreatedEvent = BaseDomainEvent<
  'track:created',
  {
    sceneId: string;
    trackId: string;
    engineTrackId?: string;
    role?: string;
    displayName: string;
    kind: TrackKind;
  }
>;

export type TrackDeletedEvent = BaseDomainEvent<
  'track:deleted',
  { trackId: string; sceneId?: string }
>;

export type TrackMidiWrittenEvent = BaseDomainEvent<
  'track:midi-written',
  { trackId: string; clipId?: string; noteCount: number }
>;

export type FxCategory =
  | 'eq'
  | 'compressor'
  | 'chorus'
  | 'phaser'
  | 'delay'
  | 'reverb';

export type TrackFxChangedEvent = BaseDomainEvent<
  'track:fx-changed',
  {
    trackId: string;
    category: FxCategory;
    enabled: boolean;
    preset?: number;
    dryWet?: number;
  }
>;

export type TrackVolumeChangedEvent = BaseDomainEvent<
  'track:volume-changed',
  { trackId: string; volume: number }
>;

export type TrackPanChangedEvent = BaseDomainEvent<
  'track:pan-changed',
  { trackId: string; pan: number }
>;

export type TrackMuteChangedEvent = BaseDomainEvent<
  'track:mute-changed',
  { trackId: string; muted: boolean }
>;

export type TrackSoloChangedEvent = BaseDomainEvent<
  'track:solo-changed',
  { trackId: string; soloed: boolean }
>;

export type TrackRenamedEvent = BaseDomainEvent<
  'track:renamed',
  { trackId: string; displayName: string }
>;

/**
 * A track's musical role changed post-creation (re-keys preset categories,
 * generation prompts, and the transition classifier's layer family).
 * `trackId` is the engine track id. Emitted by dsl_track_set_role.
 */
export type TrackRoleChangedEvent = BaseDomainEvent<
  'track:role-changed',
  { trackId: string; role: string; layerFamily: string | null }
>;

/**
 * An alt-track group's MEMBERSHIP changed (Migration 080): tracks grouped as
 * round-robin alternatives or a member removed. Document state — the
 * alt_group columns persist to the DB and .sasproj. `memberDbIds` are track
 * DB UUIDs. Emitted by track_alternatives.
 */
export type TrackAltGroupChangedEvent = BaseDomainEvent<
  'track:alt-group-changed',
  {
    groupId: string;
    memberDbIds: string[];
    change: 'grouped' | 'ungrouped';
  }
>;

/**
 * An alt-track group's rotation was pinned/unpinned. TRANSIENT playback
 * state (in-memory in alt-track-playback-service, resets on relaunch) —
 * never dirties the document. Emitted by track_alternatives.
 */
export type TrackAltGroupPinChangedEvent = BaseDomainEvent<
  'track:alt-group-pin-changed',
  { groupId: string; pinned: boolean }
>;

/**
 * The workstation's plugin-panel (accordion) order changed. Cosmetic,
 * app-level UI preference (plugin_panel_order table) — NOT document state.
 * `order` is plugin ids top-to-bottom. Emitted by panel_reorder.
 */
export type PanelOrderChangedEvent = BaseDomainEvent<
  'panel:order-changed',
  { order: string[] }
>;

/**
 * An audio-clip track's playable audio changed shape or position — a trim
 * was committed (new processed WAV re-seated at 0) or the alignment offset
 * moved the clip. `trackId` is the engine track id. Emitted by
 * track_audio_trim / track_audio_offset.
 */
export type TrackAudioClipChangedEvent = BaseDomainEvent<
  'track:audio-clip-changed',
  { trackId: string; kind: 'trim' | 'offset' }
>;

/**
 * A user-facing undo/redo entry was applied (the Cmd-Z stack — NOT agent
 * checkpoints, which emit through their own history flow). Emitted by
 * user_undo / user_redo so an agent-driven "undo that" refreshes the UI
 * and dirties the document like the keyboard path does.
 */
export type UndoAppliedEvent = BaseDomainEvent<
  'undo:applied',
  { direction: 'undo' | 'redo'; label?: string }
>;

/** Edits that an open had set aside were brought back, in one step. Emitted by project_set_aside_restore. */
export type ProjectEditsRestoredEvent = BaseDomainEvent<
  'project:edits-restored',
  { edits: number }
>;

/**
 * A track was routed to a different audio output device (dual-deck / DJ
 * routing). `trackId` is the engine track id. Emitted by track_set_output.
 */
export type TrackOutputChangedEvent = BaseDomainEvent<
  'track:output-changed',
  { trackId: string; deviceId: string }
>;

export type TrackInstrumentChangedEvent = BaseDomainEvent<
  'track:instrument-changed',
  { trackId: string; instrumentName: string }
>;

export type TrackFxChainLoadedEvent = BaseDomainEvent<
  'track:fx-chain-loaded',
  { trackId: string; chainPath: string }
>;

export type TrackMidiGeneratedEvent = BaseDomainEvent<
  'track:midi-generated',
  { trackId: string; clipId?: string; noteCount: number }
>;

export type PresetLoadedEvent = BaseDomainEvent<
  'preset:loaded',
  { trackId: string; presetName: string }
>;

/** A track froze: its fader-neutral stem now feeds the fader (chain disabled). */
export type TrackFrozenEvent = BaseDomainEvent<
  'track:frozen',
  { trackId: string; rendered: boolean }
>;

/** A track unfroze: sound chain re-enabled, stem removed (freeze row kept). */
export type TrackUnfrozenEvent = BaseDomainEvent<
  'track:unfrozen',
  { trackId: string }
>;

/** A panel mix bus changed (mixer values, FX chain, or engage/disengage). */
export type PanelBusUpdatedEvent = BaseDomainEvent<
  'bus:updated',
  { panel: string; sceneId: string; op: string }
>;

// ── Transport events ──────────────────────────────────────────────────────

export type BpmChangedEvent = BaseDomainEvent<
  'bpm:changed',
  { bpm: number }
>;

export type DeckState =
  | 'idle'
  | 'preparing'
  | 'starting'
  | 'playing'
  | 'stopping'
  | 'error';

export type DeckStateChangedEvent = BaseDomainEvent<
  'deck:state-changed',
  { deckId: string; state: DeckState }
>;

export type TransportPlayEvent = BaseDomainEvent<
  'transport:play',
  { deckId?: string }
>;

export type TransportStopEvent = BaseDomainEvent<
  'transport:stop',
  { deckId?: string }
>;

export type DeckSceneLoadedEvent = BaseDomainEvent<
  'deck:scene-loaded',
  { deckId: string; sceneId: string; clonedSceneId?: string }
>;

export type DeckPlayEvent = BaseDomainEvent<
  'deck:play',
  { deckId: string; sceneId?: string; transitionId?: string; /** The page's own button: it shows this scene already. */ fromPage?: true }
>;

export type DeckStopEvent = BaseDomainEvent<
  'deck:stop',
  { deckId: string }
>;

// ── Sample / Project events ───────────────────────────────────────────────

export type SampleImportedEvent = BaseDomainEvent<
  'sample:imported',
  { sampleIds: string[] }
>;

export type SampleTrackCreatedEvent = BaseDomainEvent<
  'sample-track:created',
  { trackId: string; sampleId: string }
>;

export type ProjectCreatedEvent = BaseDomainEvent<
  'project:created',
  { projectId: string; name: string }
>;

export type ProjectSwitchedEvent = BaseDomainEvent<
  'project:switched',
  { projectId: string; dirtyStateHandled?: true }
>;

export type ProjectDeletedEvent = BaseDomainEvent<
  'project:deleted',
  { projectId: string }
>;

export type ProjectSavedEvent = BaseDomainEvent<
  'project:saved',
  {
    projectId: string;
    /** The core already checked the edit generation at write completion. */
    dirtyStateHandled?: true;
  }
>;

export type ProjectExportedEvent = BaseDomainEvent<
  'project:exported',
  { projectId: string; outputPath: string }
>;

/** S-704 (D-499 headless): `project_close` closed the open core project (`unsaved`: its commit did not land). */
export type ProjectClosedEvent = BaseDomainEvent<
  'project:closed',
  { projectId: string; unsaved: boolean }
>;

/**
 * S-485 (L5 S3, doc 12 §2.3, which calls it `core:documentChanged`; event types here are kebab-case): the open
 * core project's document changed (an intent applied by any actor, a session
 * change, a side file, or a resync). Emitted by the core document store after each refresh; the renderer reloads its
 * project view on it, and the HTTP SSE stream relays it (so agent, MCP and CLI edits show up).
 */
export type CoreDocumentChangedEvent = BaseDomainEvent<
  'core:document-changed',
  {
    projectId: string;
    seq: number;
    fromSeq: number;
    scope: string[];
    actor: string | null;
    actors: string[];
    reason: 'intent' | 'session' | 'resync' | 'side' | 'availability';
    /** S-602 (S-599 D33 A2): an undo or a redo is folded into this change (derived values re-derive at once). */
    stackMove?: true;
  }
>;

/** The single output pair every deck plays on, 1-based (see audio-routing.types). */
export type AudioRoutingAppliedEvent = BaseDomainEvent<
  'audio-routing:applied',
  { outputPair: { left: number; right: number } }
>;

/**
 * The engine's hardware output device changed (or a follow-system-default
 * snap was requested). `switched: false` means the engine was already on
 * the requested device. Emitted by audio_use_system_default_device.
 */
export type AudioDeviceChangedEvent = BaseDomainEvent<
  'audio-device:changed',
  { deviceName?: string; switched: boolean }
>;

export type PluginEnabledEvent = BaseDomainEvent<
  'plugin:enabled',
  { pluginId: string; /** The panel's name as people see it. */ name?: string }
>;

export type PluginDisabledEvent = BaseDomainEvent<
  'plugin:disabled',
  { pluginId: string; /** The panel's name as people see it. */ name?: string }
>;

export type PluginDataChangedEvent = BaseDomainEvent<
  'plugin:data-changed',
  { pluginId: string; scope: 'project' | 'scene' | 'global'; scopeId?: string; key: string }
>;

/** An external GeneratorPlugin was installed from a repo URL (plugin_install). */
export type PluginInstalledEvent = BaseDomainEvent<
  'plugin:installed',
  { pluginId: string }
>;

/** An external GeneratorPlugin was uninstalled (plugin_remove). */
export type PluginRemovedEvent = BaseDomainEvent<
  'plugin:removed',
  { pluginId: string }
>;

/**
 * Emitted by composite/workflow tools (compose_scene, play_scene,
 * etc.) when they finish, AFTER all child events have been emitted. The
 * UIOrchestrator uses this to suppress per-child toasts and show a single
 * summary toast / final navigation.
 */
export type WorkflowCompletedEvent = BaseDomainEvent<
  'workflow:completed',
  {
    workflow: string;
    success: boolean;
    childEventCount: number;
    summary?: string;
  }
>;

/**
 * Emitted on load when a track's backing file is missing on disk (moved or
 * deleted externally). Surfaces the broken track without auto-deleting it
 * (per the "never auto-delete orphaned tracks" rule) so the UI/agent can flag
 * it and offer a re-link instead of failing silently.
 */
export type TrackFileMissingEvent = BaseDomainEvent<
  'track:file-missing',
  { trackId: string; trackName: string; filePath: string; kind: 'audio' | 'sample' }
>;

// ── Recording / input events ──────────────────────────────────────────────

export type RecordingStartedEvent = BaseDomainEvent<
  'recording:started',
  { deviceName?: string }
>;

export type RecordingStoppedEvent = BaseDomainEvent<
  'recording:stopped',
  { filePath?: string; durationMs?: number }
>;

export type InputGainChangedEvent = BaseDomainEvent<
  'input:gain-changed',
  { gainDb: number }
>;

export type InputMonitoringChangedEvent = BaseDomainEvent<
  'input:monitoring-changed',
  { monitoring: boolean }
>;

// ── Settings / export / library events ────────────────────────────────────

export type SettingsChangedEvent = BaseDomainEvent<
  'settings:changed',
  { key: string }
>;

export type AbletonExportCompletedEvent = BaseDomainEvent<
  'ableton:export-completed',
  { scope: 'scene' | 'project' | 'arrangement'; bundlePath: string }
>;

/** Staged Ableton handoff bundles were deleted (ableton_clear_exports). */
export type AbletonExportsClearedEvent = BaseDomainEvent<
  'ableton:exports-cleared',
  { removed: number }
>;

/**
 * A Lyria audio texture finished generating and was saved to disk
 * (audio_texture_generate — emitted at async-job completion).
 */
export type AudioTextureGeneratedEvent = BaseDomainEvent<
  'audio-texture:generated',
  { sceneId?: string; rawFilePath?: string; processedFilePath?: string }
>;

export type LibrarySyncedEvent = BaseDomainEvent<
  'library:synced',
  { added: number; removed: number }
>;

export type PackInstalledEvent = BaseDomainEvent<
  'pack:installed',
  { packId: string; version?: string }
>;

export type PackDownloadStateEvent = BaseDomainEvent<
  'pack:download-state',
  { packId: string; state: 'started' | 'cancelled' }
>;

/**
 * A sample pack was removed from resolution: a user-imported pack deleted
 * (user_sample_remove) or a stock/factory pack disabled by renaming its
 * install dir aside (user_sample_disable_factory).
 */
export type PackRemovedEvent = BaseDomainEvent<
  'pack:removed',
  { packId: string }
>;

// ── Deck queue / render-cache events (D-674: the performance-stack events and deck:gain-changed are retired) ──

export type DeckQueueChangedEvent = BaseDomainEvent<
  'deck:queue-changed',
  { deckId: string; queued?: { type: 'scene' | 'transition'; refId: string } | null }
>;

/** A deck's loop length (bars) changed. Emitted by deck_set_loop_bars. */
export type DeckLoopBarsChangedEvent = BaseDomainEvent<
  'deck:loop-bars-changed',
  { deckId: string; bars: number }
>;

/**
 * Clip-launcher mode toggled (native legacy-engine LaunchHandle timing vs the
 * custom DeckClock path). Emitted by clip_launcher_set_enabled.
 */
export type ClipLauncherEnabledChangedEvent = BaseDomainEvent<
  'clip-launcher:enabled-changed',
  { enabled: boolean }
>;

export type RenderCacheUpdatedEvent = BaseDomainEvent<
  'render:cache-updated',
  { sourceType: 'scene' | 'transition'; sourceId: string; renderPath?: string }
>;

export type RenderCacheStaleEvent = BaseDomainEvent<
  'render:cache-stale',
  { sourceType: 'scene' | 'transition'; sourceId: string }
>;

export type RenderCachePrunedEvent = BaseDomainEvent<
  'render:cache-pruned',
  { projectId: string; deletedCount: number }
>;

// ── Sample-track events ───────────────────────────────────────────────────

export type SampleTrackUpdatedEvent = BaseDomainEvent<
  'sample-track:updated',
  { trackId: string }
>;

export type SampleTrackDeletedEvent = BaseDomainEvent<
  'sample-track:deleted',
  { trackId: string }
>;

// ── The local arrangement (S-061) ──────────────────────────────────────────

/** An arrangement document changed (an edit, undo / redo, create / rename / delete). */
export type ArrangementEditedEvent = BaseDomainEvent<
  'arrangement:edited',
  { projectId: string; arrangementId: string; label: string | null }
>;

/** Arrangement selection / transport: select (build), start (arrange mode), play, stop, seek, loop. */
export type ArrangementTransportEvent = BaseDomainEvent<
  'arrangement:transport',
  {
    projectId: string;
    arrangementId: string | null;
    action: 'select' | 'start' | 'play' | 'stop' | 'seek' | 'loop';
    positionSeconds?: number;
  }
>;

/** The arrangement cloud sync (S-065): enabled / disabled, a manual sync, a share link changed. */
export type ArrangementSyncedEvent = BaseDomainEvent<
  'arrangement:synced',
  { projectId: string | null; action: 'enabled' | 'disabled' | 'sync' | 'share' | 'notes'; arrangementId?: string }
>;

/** The session's arrangement clipboard was filled (S-097: arrangement_copy; the editor's ⌘C / ⌘X). */
export type ArrangementClipboardEvent = BaseDomainEvent<
  'arrangement:clipboard',
  { projectId: string; arrangementId: string; kind: 'region' | 'sections'; label: string }
>;

// ── Song lyrics (S-406, SDK 3.24.0) ─────────────────────────────────────────

/**
 * The bound arrangement's song lyric document changed: a section's words / locks / hints / role / repeat / take
 * (`instanceIds`, mirrors included), the song description, or the arrangement moved its placements (`cause:
 * 'arrangement'`: a section added, or its words moved to spare). `byPluginId` names the writing plugin; absent for
 * the host's own writers (the Lyrics tab, the agent, the lifecycle). Subscribers re-read the document.
 */
export type LyricsChangedEvent = BaseDomainEvent<
  'lyrics:changed',
  {
    projectId: string;
    arrangementId: string;
    instanceIds?: string[];
    description?: boolean;
    byPluginId?: string;
    cause: 'write' | 'arrangement';
  }
>;

// ── The goal ledger (S-388) ────────────────────────────────────────────────

/** A goal was created (status `active`, or `proposed` for an inferred / not-yet-activated goal). */
export type GoalCreatedEvent = BaseDomainEvent<
  'goal:created',
  { projectId: string; goalId: string; title: string; status: string; origin: string; parentGoalId: string | null }
>;

/** A goal's title, outcome, scope claims or blockers changed (`fields` names which). */
export type GoalUpdatedEvent = BaseDomainEvent<
  'goal:updated',
  { projectId: string; goalId: string; fields: string[]; headSeq: number }
>;

/** A goal's status changed (activate / park / abandon / a blocker), or it was re-selected (`from` = `to`). */
export type GoalStatusChangedEvent = BaseDomainEvent<
  'goal:status-changed',
  { projectId: string; goalId: string; from: string | null; to: string; reason: string | null; headSeq: number }
>;

/** A typed decision was recorded on a goal. */
export type GoalDecisionRecordedEvent = BaseDomainEvent<
  'goal:decision-recorded',
  { projectId: string; goalId: string; seq: number; choice: string }
>;

/** goal_rebuild replayed the ledger (`changedGoalIds` = heads that differed from the log and were rewritten). */
export type GoalRebuiltEvent = BaseDomainEvent<
  'goal:rebuilt',
  { projectId: string; goalCount: number; changedGoalIds: string[] }
>;

/** A memory was written. `conflict` = it contradicted a `user_said` memory, which stands (no silent merge). */
export type MemoryWrittenEvent = BaseDomainEvent<
  'memory:written',
  {
    projectId: string;
    memoryId: string;
    scope: string;
    goalId: string | null;
    kind: string;
    supersededId: string | null;
    conflict: boolean;
  }
>;

/** A memory was retired (kept for history, out of every briefing and default query). */
export type MemoryRetiredEvent = BaseDomainEvent<
  'memory:retired',
  { projectId: string; memoryId: string }
>;

// ── Runs and consent (chat-to-DAW M0, S-392) ───────────────────────────────

/** A run opened: a recorded span of the intent log bound to (at most) one goal. */
export type RunStartedEvent = BaseDomainEvent<
  'run:started',
  { runId: string; goalId: string | null; label: string | null; projectId: string | null }
>;

/** A run closed. */
export type RunEndedEvent = BaseDomainEvent<
  'run:ended',
  { runId: string; goalId: string | null; status: string; projectId: string | null }
>;

/** A consent decision was consumed or made (per participant per class; also an intent in the intent log). */
export type ConsentDecidedEvent = BaseDomainEvent<
  'consent:decided',
  {
    consentClass: string;
    decision: 'granted' | 'denied';
    resolution: string;
    tool: string;
    participantId: string;
    runId: string | null;
  }
>;

// ── Tagged union ──────────────────────────────────────────────────────────

export type DomainEvent =
  | SceneCreatedEvent
  | SceneActivatedEvent
  | SceneDeletedEvent
  | SceneRenamedEvent
  | SceneQueuedEvent
  | SceneMuteChangedEvent
  | SceneLevelChangedEvent
  | SceneBarsChangedEvent
  | SceneTimeSignatureChangedEvent
  | SceneLoopRangeChangedEvent
  | PluginHostChangedEvent
  | SceneMusicalContextChangedEvent
  | TrackSceneChangedEvent
  | TrackCreatedEvent
  | TrackDeletedEvent
  | TrackMidiWrittenEvent
  | TrackMidiGeneratedEvent
  | TrackFxChangedEvent
  | TrackFxChainLoadedEvent
  | TrackInstrumentChangedEvent
  | TrackRenamedEvent
  | TrackRoleChangedEvent
  | TrackAltGroupChangedEvent
  | TrackAltGroupPinChangedEvent
  | PanelOrderChangedEvent
  | TrackAudioClipChangedEvent
  | UndoAppliedEvent
  | TrackOutputChangedEvent
  | TrackVolumeChangedEvent
  | TrackPanChangedEvent
  | TrackMuteChangedEvent
  | TrackSoloChangedEvent
  | PresetLoadedEvent
  | TrackFrozenEvent
  | TrackUnfrozenEvent
  | PanelBusUpdatedEvent
  | BpmChangedEvent
  | TransportPlayEvent
  | TransportStopEvent
  | DeckStateChangedEvent
  | DeckSceneLoadedEvent
  | DeckPlayEvent
  | DeckStopEvent
  | SampleImportedEvent
  | SampleTrackCreatedEvent
  | ProjectCreatedEvent
  | ProjectSwitchedEvent
  | ProjectDeletedEvent
  | ProjectSavedEvent
  | ProjectExportedEvent
  | ProjectEditsRestoredEvent
  | ProjectClosedEvent
  | CoreDocumentChangedEvent
  | AudioRoutingAppliedEvent
  | AudioDeviceChangedEvent
  | PluginEnabledEvent
  | PluginDisabledEvent
  | PluginDataChangedEvent
  | PluginInstalledEvent
  | PluginRemovedEvent
  | WorkflowCompletedEvent
  | RunStartedEvent
  | RunEndedEvent
  | ConsentDecidedEvent
  | TrackFileMissingEvent
  | RecordingStartedEvent
  | RecordingStoppedEvent
  | InputGainChangedEvent
  | InputMonitoringChangedEvent
  | SettingsChangedEvent
  | AbletonExportCompletedEvent
  | AbletonExportsClearedEvent
  | AudioTextureGeneratedEvent
  | LibrarySyncedEvent
  | PackInstalledEvent
  | PackDownloadStateEvent
  | PackRemovedEvent
  | DeckQueueChangedEvent
  | DeckLoopBarsChangedEvent
  | ClipLauncherEnabledChangedEvent
  | RenderCacheUpdatedEvent
  | RenderCacheStaleEvent
  | RenderCachePrunedEvent
  | SampleTrackUpdatedEvent
  | SampleTrackDeletedEvent
  | ArrangementEditedEvent
  | ArrangementTransportEvent
  | ArrangementSyncedEvent
  | ArrangementClipboardEvent
  | LyricsChangedEvent
  | GoalCreatedEvent
  | GoalUpdatedEvent
  | GoalStatusChangedEvent
  | GoalDecisionRecordedEvent
  | GoalRebuiltEvent
  | MemoryWrittenEvent
  | MemoryRetiredEvent;

export type DomainEventType = DomainEvent['type'];

/** Payload type for a given event type */
export type DomainEventPayload<T extends DomainEventType> = Extract<
  DomainEvent,
  { type: T }
>['payload'];

// ── Factory helpers ───────────────────────────────────────────────────────

/**
 * Build a domain event with the current timestamp.
 *
 * Prefer this over constructing event objects by hand — it keeps the
 * timestamp consistent and enforces the payload type for the given event type.
 */
export function makeDomainEvent<T extends DomainEventType>(
  type: T,
  payload: DomainEventPayload<T>,
  options?: { jobId?: string; timestamp?: number; provenance?: Provenance; actor?: Actor }
): Extract<DomainEvent, { type: T }> {
  return {
    type,
    timestamp: options?.timestamp ?? Date.now(),
    jobId: options?.jobId,
    provenance: options?.provenance,
    ...(options?.actor ? { actor: options.actor } : {}),
    payload,
  } as Extract<DomainEvent, { type: T }>;
}

// ── Type guards ───────────────────────────────────────────────────────────

export function isDomainEvent(value: unknown): value is DomainEvent {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.type === 'string' &&
    typeof v.timestamp === 'number' &&
    typeof v.payload === 'object' &&
    v.payload !== null
  );
}

export function isDomainEventOfType<T extends DomainEventType>(
  event: DomainEvent,
  type: T
): event is Extract<DomainEvent, { type: T }> {
  return event.type === type;
}

// ── Job progress event ────────────────────────────────────────────────────

/**
 * Payload broadcast as `jobProgress` over SSE and IPC.
 *
 * Long-running tools emit these during execution; the `events` field carries
 * any domain events that have been committed up to this point in the workflow.
 */
export interface JobProgressEvent {
  jobId: string;
  action: string;
  /** 0-100 */
  percentage: number;
  /** Optional step id within a workflow */
  step?: string;
  /** Human-readable progress message */
  message?: string;
  /** Domain events committed since the last progress update */
  events?: DomainEvent[];
  /** Optional partial results for composite tools */
  partialResults?: Record<string, unknown>;
}
