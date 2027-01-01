/**
 * PluginHost-surface coverage ledger — the panel-capability sibling of
 * `tool-coverage-ledger.ts`.
 *
 * WHY THIS EXISTS: the IPC ledger guards renderer→main channels, but panel
 * features increasingly ship as PluginHost methods (piano-roll editing,
 * the Transition Designer, drum-kit selection…) that never touch a new IPC
 * channel — so they used to skip agent parity silently. Every method on the
 * `PluginHost` interface (src/shared/types/plugin-sdk.types.ts) must be
 * classified here: either the capability is reachable through a registered
 * ToolRegistry tool (`HOST_METHOD_TOOL_MAP`), or it is deliberately not a
 * chat-agent capability (`EXCLUDED_HOST_METHODS`, with a reason).
 *
 * `status: 'planned'` marks a genuine capability gap with the agreed future
 * tool name. The enforcement test (plugin-host-coverage.test.ts) FAILS the
 * moment that tool name ships, forcing the entry to flip to covered in the
 * same change — identical discipline to the IPC ledger.
 *
 * Exclusion reasons:
 * - 'panel-ui'          — interactive/visual affordance (ear- or eye-driven);
 *                         meaningless without a human at the panel.
 * - 'dialog-shell'      — opens OS dialogs / wizards; the agent takes explicit
 *                         paths or dedicated tools instead.
 * - 'plugin-runtime'    — plugin-infrastructure plumbing (scoped KV, secrets,
 *                         LLM gateway, ownership bookkeeping, low-level state
 *                         blobs). The agent has its own higher-level verbs.
 * - 'event-subscription'— `onXxx` listener registration; agents poll/inspect.
 * - 'renderer-poll'     — high-frequency UI reads (meters, waveform bytes);
 *                         agent equivalents are one-shot inspect/db reads.
 * - 'agent-surface'     — the agent-loop machinery itself (listAppTools & co).
 * - 'superseded'        — dead or stubbed method kept for SDK compat; the real
 *                         capability lives elsewhere (see note).
 */

export type HostExclusionReason =
  | 'panel-ui'
  | 'dialog-shell'
  | 'plugin-runtime'
  | 'event-subscription'
  | 'renderer-poll'
  | 'agent-surface'
  | 'superseded';

export interface HostMethodToolMapping {
  /** Registered tool name(s) that expose this capability to agents. */
  tools: string[];
  kind: 'mutating' | 'read';
  /** Tool does not exist yet — the agreed name of the future twin. */
  status?: 'planned';
  note?: string;
}

export interface HostMethodExclusion {
  reason: HostExclusionReason;
  note?: string;
}

export const HOST_METHOD_TOOL_MAP: Record<string, HostMethodToolMapping> = {
  // ── Scene / project reads ────────────────────────────────────────────────
  getActiveSceneId: { tools: ['project_get_status'], kind: 'read' },
  getProjectId: { tools: ['project_get_status'], kind: 'read' },
  getSceneList: { tools: ['scene_get_all'], kind: 'read' },
  // S-395 (SDK 3.23.0): the song order a panel writes for; the agent reads the same timeline (same startBars).
  getArrangementOutline: { tools: ['arrangement_get'], kind: 'read' },
  // S-406 (SDK 3.24.0): the song lyric document — the plugin writes through the SAME tools (intents carry the plugin).
  getSongLyrics: { tools: ['lyrics_get'], kind: 'read' },
  setSectionLyrics: { tools: ['lyrics_set_section'], kind: 'mutating' },
  setSongDescription: { tools: ['lyrics_set_description'], kind: 'mutating' },
  getSceneName: { tools: ['scene_get_all'], kind: 'read' },
  getSceneKey: { tools: ['get_musical_context'], kind: 'read' },
  getMusicalContext: { tools: ['get_musical_context'], kind: 'read' },
  getTransportState: { tools: ['sas_deck_snapshot'], kind: 'read' },

  // ── Panel mix bus (docs/panel-bus.md §13 — bus-tools.ts twins) ───────────
  getPanelBusState: {
    tools: ['dsl_bus_inspect'],
    kind: 'read',
    note: 'engaged/volume/mute/solo + FX chain per panel; entries carry engine indexes',
  },
  setPanelBusVolume: { tools: ['dsl_bus_volume'], kind: 'mutating' },
  setPanelBusMute: { tools: ['dsl_bus_volume'], kind: 'mutating', note: 'rides dsl_bus_volume params' },
  setPanelBusSolo: { tools: ['dsl_bus_volume'], kind: 'mutating', note: 'rides dsl_bus_volume params' },
  loadPanelBusFx: { tools: ['dsl_bus_set_fx'], kind: 'mutating', note: 'add action, FX resolved by display name' },
  removePanelBusFx: { tools: ['dsl_bus_set_fx'], kind: 'mutating', note: 'remove action' },
  setPanelBusFxEnabled: { tools: ['dsl_bus_set_fx'], kind: 'mutating', note: 'enable/bypass actions' },
  movePanelBusFx: { tools: ['dsl_bus_set_fx'], kind: 'mutating', note: 'move action — chip drag-to-reorder twin (splice semantics)' },
  disengagePanelBus: { tools: ['dsl_bus_set_fx'], kind: 'mutating', note: 'clear action — tracks reparent back to the scene' },
  getPanelBusSidechain: {
    tools: ['dsl_bus_sidechain', 'dsl_bus_inspect'],
    kind: 'read',
    note: 'sidechain (kick→bass ducking) state — also surfaced in dsl_bus_inspect output',
  },
  setPanelBusSidechain: {
    tools: ['dsl_bus_sidechain'],
    kind: 'mutating',
    note: 'amount + preset knobs; onsets derive from kick MIDI host-side',
  },
  getPanelBusMotion: {
    tools: ['dsl_bus_motion', 'dsl_bus_inspect'],
    kind: 'read',
    note: 'motion (tempo-locked filter wobble/sweep) state — also surfaced in dsl_bus_inspect output',
  },
  setPanelBusMotion: {
    tools: ['dsl_bus_motion'],
    kind: 'mutating',
    note: 'merge-semantics update; scene shape (barQn/loopLengthQn) derives host-side on every push',
  },

  // ── Animate (cross-track animation surface — animate-tools.ts twins) ─────
  getAnimateState: {
    tools: ['dsl_animate_list'],
    kind: 'read',
    note: 'per-scene animations + resolved target/source census',
  },
  setAnimation: {
    tools: ['dsl_animate_add', 'dsl_animate_update'],
    kind: 'mutating',
    note: 'full-spec upsert; capability-gated (crossTrackAutomation) — the sanctioned ownership-model exception',
  },
  removeAnimation: {
    tools: ['dsl_animate_remove'],
    kind: 'mutating',
    note: 'clears every engine slot the animation had pushed',
  },

  // ── Track freeze (track-freeze-service.ts — track_freeze/_unfreeze twins) ─
  getTrackFreezeState: {
    tools: ['track_freeze'],
    kind: 'read',
    note: 'agents read state from the freeze/unfreeze tool envelopes (frozen/stale/missingDeps ride changes); no standalone read tool by design',
  },
  freezeTrack: {
    tools: ['track_freeze'],
    kind: 'mutating',
    note: 'same service call — fader-neutral stem substitution',
  },
  unfreezeTrack: {
    tools: ['track_unfreeze'],
    kind: 'mutating',
    note: 'same service call — chain + bypass-flag restore, stem kept',
  },

  // ── Track external FX (track-external-fx-service.ts — fx_rack_* twins) ───
  getTrackExternalFx: {
    tools: ['fx_list_plugins'],
    kind: 'read',
    note: 'external inserts only (instrument + built-ins filtered out); fx_list_plugins is the full-rack superset',
  },
  loadTrackExternalFx: {
    tools: ['fx_add_plugin'],
    kind: 'mutating',
    note: 'builtIn=false branch; the tool refreshes the same durable blob the host path writes',
  },
  removeTrackExternalFx: {
    tools: ['fx_remove_plugin', 'dsl_fx_remove'],
    kind: 'mutating',
    note: 'id-based and selector-based twins; both refresh the durable blob',
  },
  setTrackExternalFxEnabled: {
    tools: ['fx_set_bypass', 'dsl_fx_set_bypass'],
    kind: 'mutating',
    note: 'id-based and selector-based twins; both refresh the durable blob',
  },
  moveTrackExternalFx: {
    tools: ['fx_move_plugin'],
    kind: 'mutating',
    note: 'id-based full-rack superset twin (same splice semantics); both refresh the durable blob',
  },
  copyTrackFxFrom: {
    tools: ['transition_add_crossfade', 'transition_add_fade'],
    kind: 'mutating',
    note: 'panel transition layers copy source FX explicitly; the agent twins get the same capability structurally via engine.copyTrackToScene + externalFx blob replay',
  },

  // ── Track CRUD + mixer ───────────────────────────────────────────────────
  createTrack: { tools: ['dsl_track_create'], kind: 'mutating' },
  deleteTrack: { tools: ['dsl_track_delete'], kind: 'mutating' },
  duplicateTrack: {
    tools: ['import_track_from_scene'],
    kind: 'mutating',
    note: 'same-scene import IS track duplication (copy MIDI + sound)',
  },
  getPluginTracks: { tools: ['dsl_list_tracks'], kind: 'read' },
  getTrackInfo: { tools: ['sas_inspect_track'], kind: 'read' },
  getTrackInstrument: { tools: ['sas_inspect_track'], kind: 'read' },
  setTrackMute: { tools: ['dsl_track_mute'], kind: 'mutating' },
  setTrackSolo: { tools: ['dsl_track_solo'], kind: 'mutating' },
  setTrackVolume: { tools: ['dsl_track_volume'], kind: 'mutating' },
  setTrackPan: { tools: ['dsl_track_pan'], kind: 'mutating' },
  setTrackName: { tools: ['dsl_track_rename'], kind: 'mutating' },
  isAnySoloActive: { tools: ['dsl_list_tracks'], kind: 'read' },
  setTrackRole: {
    tools: ['dsl_track_set_role'],
    kind: 'mutating',
    note: 'post-creation role change; same role+layer_family re-stamp rule as the host method (familyFromProvenanceAndRole)',
  },

  // ── MIDI ─────────────────────────────────────────────────────────────────
  readMidiNotes: {
    tools: ['midi_read_notes'],
    kind: 'read',
    note: 'piano-roll parity shipped in Phase 2: live engine-state note read',
  },
  writeMidiClip: {
    tools: ['midi_write_notes'],
    kind: 'mutating',
    note: 'piano-roll parity shipped in Phase 2: full-replace write through the shared midi-clip-write-service',
  },
  clearMidi: {
    tools: ['midi_write_notes'],
    kind: 'mutating',
    note: 'shipped in Phase 2: midi_write_notes with notes=[] clears',
  },
  readImportableTrackMidi: {
    tools: ['import_track_from_scene'],
    kind: 'read',
    note: 'cross-scene MIDI rides the import flow; ad-hoc reads via project_document_read',
  },
  // S-411 (SDK 3.24.0): the drum-loop groove a MIDI read can't see. Read-only (no intent, no write gate).
  readTrackOnsets: {
    tools: ['export_track_audio', 'sas_analyze_audio'],
    kind: 'read',
    note: 'as-heard bounce + onset analysis; the agent composes the same two',
  },

  // ── Sound / preset ───────────────────────────────────────────────────────
  shufflePreset: { tools: ['dsl_shuffle_preset'], kind: 'mutating' },
  getTrackSound: {
    tools: ['dsl_sound_history'],
    kind: 'read',
    note: 'current-sound snapshot rides the sound-history/import tools',
  },
  getPresetCategories: {
    tools: ['dsl_list_presets'],
    kind: 'read',
    note: 'preset browse parity shipped in Phase 2 (pairs with dsl_set_preset)',
  },
  setTrackDrumKit: {
    tools: ['dsl_set_drum_kit'],
    kind: 'mutating',
    note: 'shipped in Phase 2: picks a SPECIFIC drum sample by name/path via the shared drum-kit-service; shuffle skills cover the random path',
  },
  setTrackInstrument: { tools: ['rack_set_instrument'], kind: 'mutating' },
  setTrackInstrumentSampler: {
    tools: ['dsl_set_instrument_sampler'],
    kind: 'mutating',
    note: 'explicit multi-zone assignment via the shared track-sound-apply service; shuffle_instrument stays the common random path',
  },
  getAvailableInstruments: {
    tools: ['list_instruments'],
    kind: 'read',
    note: 'scan-cache instrument enumeration (deferred; tool_search reach) — pairs with rack_set_instrument',
  },

  // ── FX ───────────────────────────────────────────────────────────────────
  getTrackPlugins: { tools: ['fx_list_plugins'], kind: 'read' },
  getAvailableFx: {
    tools: ['list_effects'],
    kind: 'read',
    note: 'scan-cache effect enumeration (deferred; tool_search reach): the bus FX picker grid\'s list — pairs with fx_add_plugin',
  },
  removePlugin: { tools: ['fx_remove_plugin'], kind: 'mutating' },

  // ── Samples / loops ──────────────────────────────────────────────────────
  createSampleTrack: { tools: ['add_sample_track'], kind: 'mutating' },
  deleteSampleTrack: { tools: ['sample_track_delete'], kind: 'mutating' },
  getPluginSampleTracks: { tools: ['sample_track_list'], kind: 'read' },
  getSampleTrackInfo: { tools: ['sample_track_list'], kind: 'read' },
  getSamples: { tools: ['search_samples'], kind: 'read' },
  getSampleById: { tools: ['search_samples'], kind: 'read' },
  getSamplePackInfo: { tools: ['pack_list_available'], kind: 'read' },
  fitSampleToScene: { tools: ['fit_sample_to_scene'], kind: 'mutating' },
  importSamples: { tools: ['import_samples'], kind: 'mutating' },
  listAudioFiles: {
    tools: ['search_samples', 'fs_list_directory'],
    kind: 'read',
    note: 'library via search_samples; arbitrary folders via consent-gated fs tools',
  },
  getUserSampleRoots: {
    tools: ['user_sample_list'],
    kind: 'read',
    note: 'user-pack family shipped in Phase 5 — pack roots ride user_sample_list\'s rootPath field (IPC ledger user-samples:* entries)',
  },
  getAudioFileInfo: {
    tools: ['sas_analyze_audio'],
    kind: 'read',
    note: 'duration/SR/channels via the same sas-audio-tool analyze subcommand',
  },

  // ── Stems / recording ────────────────────────────────────────────────────
  splitStems: { tools: ['sas_split_stems'], kind: 'mutating' },
  isStemSplitterAvailable: {
    tools: ['sas_split_stems'],
    kind: 'read',
    note: 'availability surfaces in the tool remediation when missing',
  },
  prepareTrackRecording: { tools: ['recording_start'], kind: 'mutating', note: 'opens the input for the take that follows' },
  startTrackRecording: { tools: ['recording_start'], kind: 'mutating' },
  stopTrackRecording: { tools: ['recording_stop'], kind: 'mutating' },
  getRecordingInputLevel: { tools: ['recording_get_input_level'], kind: 'read' },
  clearRecordingInputClipIndicator: { tools: ['recording_clear_input_clip_indicator'], kind: 'mutating' },
  getMetronome: { tools: ['metronome_get'], kind: 'read' },
  setMetronome: { tools: ['metronome_set'], kind: 'mutating' },
  getAudioInputDevices: { tools: ['audio_list_input_devices'], kind: 'read' },
  getCurrentInputDevice: {
    tools: ['audio_list_input_devices'],
    kind: 'read',
    note: 'current device is flagged in the list payload',
  },
  getRecordingLatencyOffsetSamples: {
    tools: ['input_set_latency'],
    kind: 'read',
    note: 'latency read/write pair shipped in Phase 4 — input_set_latency (samples|probe modes; IPC ledger audioDevice:setRecordingLatencyOffset)',
  },

  // ── Cross-scene import / composition ─────────────────────────────────────
  importTrack: { tools: ['import_track_from_scene'], kind: 'mutating' },
  listImportableTracks: {
    tools: ['import_track_from_scene'],
    kind: 'read',
    note: 'candidate list rides the tool clarification/remediation envelopes',
  },
  composeScene: { tools: ['compose_scene'], kind: 'mutating' },

  // ── Transition Designer (Phase T) ────────────────────────────────────────
  listSceneFamilyTracks: {
    tools: ['transition_add_crossfade'],
    kind: 'read',
    note: 'pairing pools ARE the crossfade tool inputs + the sas_inspect_scene transition block (same loadImportCandidateRows narrowing)',
  },
  listSceneTracks: {
    tools: ['sas_inspect_scene'],
    kind: 'read',
    note: 'active-scene track enumeration for reference pickers (pinTrackDbIds); agents get the same list from sas_inspect_scene and reference by selector via dsl_generate_midi referenceTracks',
  },
  // S-413 (SDK 3.24.0): sas_inspect_scene lists every engine track of the scene (sample + audio included, by id and
  // name); their library labels (category, tags) and audio descriptions: project_document_read (db_query is retired, #589).
  listSceneAudioTracks: {
    tools: ['sas_inspect_scene', 'project_document_read'],
    kind: 'read',
    note: "the scene's sample + audio tracks; sas_inspect_scene lists them (engine tracks), project_document_read reads their labels",
  },
  setTrackVolumeAutomation: {
    tools: ['transition_add_crossfade', 'transition_add_fade'],
    kind: 'mutating',
    note: 'agent-level automation shipped as the crossfade/fade tools (shared curve builders), not a raw curve API',
  },
  renderSampleEffect: {
    tools: ['transition_add_fade'],
    kind: 'mutating',
    note: 'stutter/chopped loop effects ride the fade tool (effect param) via the extracted renderSampleEffectToLibrary',
  },

  // ── Audio texture / analysis / export ────────────────────────────────────
  generateAudioTexture: {
    tools: ['audio_texture_generate'],
    kind: 'mutating',
    note: 'shipped in Phase 5: async-job Lyria generation with the mixin\'s musical-context defaulting (IPC ledger audio-texture:generate)',
  },
  exportTrackAudio: {
    tools: ['export_track_audio'],
    kind: 'mutating',
    note: "single-track as-heard bounce: the tool and the host method share ONE recipe (services/track-bounce.ts) — the track's own scene, trackIds filter, the scene's bars + meter, device sample rate, no normalise / limiter, render lock; the tool runs it as an async job",
  },

  // ── Decks ────────────────────────────────────────────────────────────────
  deckPlay: { tools: ['deck_play'], kind: 'mutating' },
  deckStop: { tools: ['deck_stop'], kind: 'mutating' },

  // ── Capability files ─────────────────────────────────────────────────────
  readTextFile: { tools: ['fs_read_file'], kind: 'read' },
  scanInstrumentLibrary: {
    tools: ['search_samples', 'fs_list_directory'],
    kind: 'read',
    note: 'the instrument pack walk + manifest reads in one cached call — agents browse the library via search_samples',
  },

  // ── Tier-B flips (2026-07-26): formerly excluded, now real capabilities ──
  exportTracksAsMidiBundle: {
    tools: ['export_midi_bundle'],
    kind: 'mutating',
    note: 'explicit-path zip of per-track .mid files (host method keeps its save dialog); same SMF writer',
  },
  reorderTracks: {
    tools: ['track_reorder'],
    kind: 'mutating',
    note: 'cosmetic panel row order via the same panelTrackOrder scene-data key, merged so partial lists never scramble unmentioned rows',
  },

  // ── Alt-track groups (SDK 2.66.0; unit form 3.10.0 — shared alt-track-group-service core) ──
  groupTrackAlternatives: {
    tools: ['track_alternatives'],
    kind: 'mutating',
    note: 'same groupTracksAsAlternatives core; tool takes selectors (units param = arrays), host takes owned engine ids (inner array = unit sharing one order)',
  },
  removeTrackAlternative: {
    tools: ['track_alternatives'],
    kind: 'mutating',
    note: 'ungroup action ({unit:true} clears the whole unit); dissolves single-distinct-order remainders and lifts rotation mutes',
  },
  setAltGroupPinned: {
    tools: ['track_alternatives'],
    kind: 'mutating',
    note: 'pin/unpin actions — transient rotation hold in alt-track-playback-service',
  },
  getAltGroupPinStates: {
    tools: ['track_alternatives'],
    kind: 'read',
    note: 'status action reports groups + pin state for the scene',
  },
  previewSample: {
    tools: ['sample_preview'],
    kind: 'mutating',
    note: 'agent-triggered audition on the output — same preview player + loop-a bar quantization as the panel ▶',
  },
  stopPreview: {
    tools: ['sample_preview_stop'],
    kind: 'mutating',
    note: 'also cancels a still-armed quantized start',
  },
  showInstrumentEditor: {
    tools: ['instrument_open_editor'],
    kind: 'mutating',
    note: 'same first-non-utility-plugin pick + Surge guard opt-out; navigation-as-a-service ("open the Serum UI on bass")',
  },
  hideInstrumentEditor: {
    tools: ['instrument_close_editor'],
    kind: 'mutating',
    note: 'symmetric close; safe no-op when nothing is open',
  },
  showTrackExternalFxEditor: {
    tools: ['fx_open_editor'],
    kind: 'mutating',
    note: 'selector-driven via findFxBySelector ("the second delay on bass") → same track-external-fx-service call',
  },
  // Tier-B 3 (2026-07-26): audio-clip editing via the extracted
  // audio-clip-edit-service (the mixin methods now delegate to the same core).
  setAudioOffsetSamples: {
    tools: ['track_audio_offset'],
    kind: 'mutating',
    note: 'shared setAudioOffsetSamplesCore — sample-perfect re-seat, signed persist, clamp-to-0 playback',
  },
  getAudioOffsetSamples: {
    tools: ['track_audio_cues'],
    kind: 'read',
    note: 'offsetSamples rides the track_audio_cues state payload',
  },
  commitTrimWindow: {
    tools: ['track_audio_trim'],
    kind: 'mutating',
    note: 'shared commitTrimWindowCore — raw-file slice via sas-audio-tool, cue shift, clip re-seat at 0',
  },
  getCuePoints: {
    tools: ['track_audio_cues'],
    kind: 'read',
    note: 'trimmed-domain cues in the state payload',
  },
  getRawCuePoints: {
    tools: ['track_audio_cues'],
    kind: 'read',
    note: 'raw-domain cues in the state payload (trim inputs are raw-domain)',
  },
  getTrimWindow: {
    tools: ['track_audio_cues'],
    kind: 'read',
    note: 'committed/staged window in the state payload',
  },

  // ── App-plugin management ────────────────────────────────────────────────
  isPluginAvailable: { tools: ['plugin_list'], kind: 'read' },
};

export const EXCLUDED_HOST_METHODS: Record<string, HostMethodExclusion> = {
  // ── S-277 (SDK 3.22.0): the engine's state-apply verdict ──────────────────
  awaitStateApplied: {
    reason: 'plugin-runtime',
    note: "a panel's own verification of its state write (the \"→ All\" broadcast's verify-and-retry); a failed apply also raises a user notice — nothing an agent asks for",
  },
  tellsMutedPart: {
    reason: 'panel-ui',
    note: 'a fact about the page (Web says when a new part is muted), nothing to call',
  },
  inThisScene: { reason: 'panel-ui', note: 'keeps a running generation in the scene it began in; nothing to call' },
  oneCreationAtATime: {
    reason: 'panel-ui',
    note: 'a fact about the page (on the Web Create waits while a part is made), nothing to call',
  },
  // ── Managed FX (SDK 3.0.0, built-in FX removal) ──────────────────────────
  applyManagedFxPreset: {
    reason: 'panel-ui',
    note: 'closed internal intent set (safety-limiter) for coupled sound-design panels; agents add FX via the generic rack tools (fx_add_plugin et al)',
  },
  // ── Surge XT prerequisite gate (SDK 2.45.0, livecode "Code" panel) ───────
  getSurgeXtStatus: {
    reason: 'panel-ui',
    note: 'panel prereq gate; agents see Surge availability via engine/setup status surfaces',
  },
  installSurgeXt: {
    reason: 'dialog-shell',
    note: 'panel-driven Surge XT installer (same rationale as the setup:install-surge-xt IPC exclusion)',
  },
  onSurgeXtStatus: {
    reason: 'event-subscription',
    note: 'install progress stream for the panel gate',
  },
  // ── panel-ui: panel-bus picker/editor affordances ────────────────────────
  getPanelBusLevels: {
    reason: 'renderer-poll',
    note: 'strip stereo meter poll (~30 Hz); agent equivalent is dsl_bus_inspect state reads',
  },
  rescanAvailableFx: {
    reason: 'panel-ui',
    note: 'FX picker "Rescan" button — forces a plugin re-walk + blacklist clear so newly installed / previously-failed FX reappear; agents get a fresh scan implicitly and name FX directly',
  },
  showPanelBusFxEditor: {
    reason: 'panel-ui',
    note: 'opens the native plugin editor window — ear/eye-driven; agents set state via dsl_bus_set_fx / plugin state tools',
  },
  refreshPanelBusSidechain: {
    reason: 'plugin-runtime',
    note: 'system-facing re-derive (the refresh service); agents set the duck with dsl_bus_sidechain and it follows the kicks by itself',
  },
  refreshAnimations: {
    reason: 'plugin-runtime',
    note: 'system-facing re-push (bus-DSP refresh service rows); agents mutate via dsl_animate_* which push inline',
  },

  // ── vocal rendering (@since SDK 3.4.0) ───────────────────────────────────
  renderVocalLine: {
    reason: 'plugin-runtime',
    note:
      'render primitive, not a user-level verb: its input is a fully-resolved ' +
      'syllable→note→timing spec that only the Text2Voice panel\'s composition ' +
      'pipeline produces (phrase choice, syllable split, harmony, delivery). An ' +
      'agent-facing capability here would be a higher-level "set this text to ' +
      'music" tool, not this; revisit if Text2Voice graduates from experimental. ' +
      'Headless: the agent/API path is the text2voice ' +
      'skill plugin:@signalsandsorcery/text2voice-generator:render_vocal_line ' +
      '(plugin-skill-text2voice.ts, HANDLERS in plugin-skill-handlers.ts), which runs the ' +
      'panel\'s Sing pipeline and calls this method per voice; served on core too ' +
      '(CORE_SERVED_PLUGIN_SKILLS), not a raw tool here',
  },
  listSystemVoices: {
    reason: 'plugin-runtime',
    note: 'enumerates the OS speech-voice roster to populate a picker; environment read, no project state',
  },
  listVocalModels: {
    reason: 'plugin-runtime',
    note: 'downloadable-voice catalogue + install state for the panel manager; environment read',
  },
  installVocalModel: {
    reason: 'plugin-runtime',
    note: 'user-initiated 60-350MB download; a per-machine installation action, not a musical verb',
  },
  uninstallVocalModel: {
    reason: 'plugin-runtime',
    note: 'per-machine installation management, paired with installVocalModel',
  },

  // ── agent-surface: the agent loop's own machinery ────────────────────────
  listAppTools: { reason: 'agent-surface' },
  executeAppTool: { reason: 'agent-surface' },
  getMutationSeq: { reason: 'agent-surface' },
  // S-522 (SDK 3.26.0): the panel asks what the host serves on this project; agents read tool_search's availability.
  isSupported: { reason: 'plugin-runtime', note: 'host capability snapshot (SDK 3.26.0)' },
  getHostCapabilities: { reason: 'plugin-runtime', note: 'host capability snapshot (SDK 3.26.0)' },
  onHostCapabilitiesChanged: { reason: 'event-subscription' },
  getCliPaths: { reason: 'agent-surface' },
  isLLMAvailable: { reason: 'agent-surface' },
  listAgentSkills: { reason: 'agent-surface' },
  readAgentSkill: { reason: 'agent-surface' },

  // ── plugin-runtime: infrastructure plumbing, not user capabilities ──────
  adoptSceneTracks: { reason: 'plugin-runtime', note: 'ownership bookkeeping' },
  getSceneData: { reason: 'plugin-runtime', note: 'scoped KV; no agent read (db_query is retired, #589)' },
  setSceneData: { reason: 'plugin-runtime' },
  deleteSceneData: { reason: 'plugin-runtime' },
  getAllSceneData: { reason: 'plugin-runtime' },
  getProjectData: { reason: 'plugin-runtime' },
  setProjectData: { reason: 'plugin-runtime' },
  settings: { reason: 'plugin-runtime', note: 'per-plugin settings store' },
  getDataDirectory: { reason: 'plugin-runtime' },
  getBundledResourcePath: { reason: 'plugin-runtime' },
  getSecret: { reason: 'plugin-runtime', note: 'plugin-scoped secrets stay plugin-scoped' },
  storeSecret: { reason: 'plugin-runtime' },
  deleteSecret: { reason: 'plugin-runtime' },
  httpRequest: { reason: 'plugin-runtime', note: 'manifest-gated network; agent has no free HTTP by design' },
  downloadFile: { reason: 'plugin-runtime' },
  importFile: { reason: 'plugin-runtime' },
  // Plugin data-directory files (SDK 3.14.0): sandboxed to getDataDirectory()
  // so a panel can hand files to an external app (Synthesizer V) without a
  // back door; the agent's own fs tools already cover the same ground.
  writePluginFile: { reason: 'plugin-runtime' },
  listPluginFiles: { reason: 'plugin-runtime' },
  openExternalPath: { reason: 'plugin-runtime' },
  // External desktop automation (SDK 3.15.0): manifest-gated (externalApps)
  // macOS accessibility driving of ONE named process; no agent twin by design.
  automateExternalApp: { reason: 'plugin-runtime' },
  // Text from a link (SDK 3.23.0): manifest-gated (urlText) + consent per plugin and origin.
  fetchUrlText: {
    reason: 'plugin-runtime',
    note: 'user-linked text for panels; consent per plugin+origin; the agent has no free web fetch',
  },
  // Credential management (SDK 3.7.0): BYO third-party credentials stay
  // plugin-scoped; the agent must never read or mint provider tokens.
  credentialSetProfile: { reason: 'plugin-runtime' },
  credentialGetProfile: { reason: 'plugin-runtime' },
  credentialDeleteProfile: { reason: 'plugin-runtime' },
  credentialGetStatus: { reason: 'plugin-runtime' },
  oauth2Authorize: { reason: 'plugin-runtime', note: 'opens the system browser; user-interactive by design' },
  oauth2CompleteWithCode: { reason: 'plugin-runtime' },
  oauth2GetAccessToken: { reason: 'plugin-runtime', note: 'short-lived provider token; renderer-only, never agent-facing' },
  oauth2Disconnect: { reason: 'plugin-runtime' },
  generateWithLLM: { reason: 'plugin-runtime', note: 'LLM gateway — the chat agent IS an LLM; generation tools wrap this' },
  generateWithLLMTools: { reason: 'plugin-runtime' },
  getGenerationContext: { reason: 'plugin-runtime', note: 'prompt-prefix plumbing behind generation tools' },
  getValidRoles: { reason: 'plugin-runtime', note: 'static vocabulary; baked into tool schemas + system prompt' },
  logMetric: { reason: 'plugin-runtime' },
  startTimer: { reason: 'plugin-runtime' },
  getPluginState: { reason: 'plugin-runtime', note: 'raw state blobs; agent-level = preset/sound tools' },
  setPluginState: { reason: 'plugin-runtime' },
  getRawPluginState: { reason: 'plugin-runtime' },
  setRawPluginState: { reason: 'plugin-runtime' },
  persistTrackPresetState: { reason: 'plugin-runtime' },
  getPluginPresets: { reason: 'plugin-runtime', note: 'the panel own presets, one file each (plugin-preset-service.ts); agent-level = the dsl_saved_sound_* tools' },
  savePluginPreset: { reason: 'plugin-runtime' },
  deletePluginPreset: { reason: 'plugin-runtime' },
  renamePluginPreset: { reason: 'plugin-runtime' },
  classifyPresetCategory: { reason: 'plugin-runtime' },
  prewarmPresetDescriptions: { reason: 'plugin-runtime', note: 'embed-cache warmup for multi-voice shuffle; no observable state change' },
  loadSynthPlugin: { reason: 'plugin-runtime', note: 'low-level load; the capability is rack_set_instrument' },
  setSynthParameters: { reason: 'plugin-runtime', note: 'bulk by-name synth param write for precomputed morph snapshots; agent-level parameter edits ship as fx_set_parameter' },
  applySurgeFxpPreset: { reason: 'plugin-runtime', note: 'restores offline-measured Surge anchors by fxp path; agent-level preset changes ship as sound tools' },
  writeAudioClip: { reason: 'plugin-runtime', note: 'low-level clip write; the capability is add_sample_track' },
  postProcessMidi: { reason: 'plugin-runtime', note: 'quantize/swing transform inside generation flows' },
  processAudio: { reason: 'plugin-runtime', note: 'raw DSP chain; agent-level audio edits ship as task tools (e.g. Phase-T effects)' },
  replaceTrackAudio: { reason: 'plugin-runtime' },
  markRecordingChunkBoundary: { reason: 'plugin-runtime', note: 'chunked-recording internals; recording_start/stop are the verbs' },
  getSamplePackRoot: { reason: 'plugin-runtime' },
  getSamplePackInstalledVersion: { reason: 'plugin-runtime' },
  isSamplePackCurrent: { reason: 'plugin-runtime' },
  startSamplePackDownload: { reason: 'plugin-runtime', note: 'factory-pack install; Settings UI owns this flow' },
  getRawAudioFilePath: { reason: 'plugin-runtime' },
  setRawAudioFilePath: { reason: 'plugin-runtime' },
  getRecordingTargetInfo: { reason: 'plugin-runtime', note: 'recording_start resolves its own target' },

  // ── panel-ui: interactive, ear/eye-driven affordances ────────────────────
  auditionNote: {
    reason: 'panel-ui',
    note: 'a drawn note is heard with its track\'s sound (the engine\'s track.auditionNote): feedback for the hand that drew it',
  },
  showToast: { reason: 'panel-ui' },
  setProgress: { reason: 'panel-ui' },
  setStatusMessage: { reason: 'panel-ui' },
  reportProgress: { reason: 'panel-ui' },

  // Cue/trim SETTERS stay panel-only: hand-placing beats and dragging a trim
  // rectangle are waveform-visual gestures; the agent reads cues and commits
  // trims directly (track_audio_cues / track_audio_trim).
  setCuePoints: { reason: 'panel-ui', note: 'visual beat editing; agent path = track_audio_trim from detected cues' },
  setRawCuePoints: { reason: 'panel-ui', note: 'visual beat editing (raw domain)' },
  setTrimWindow: { reason: 'panel-ui', note: 'staged drag rectangle; the agent commits directly via track_audio_trim' },

  noteEdit: { reason: 'panel-ui', note: 'keeps typed words for a page that vanishes; an agent call is made at once' },
  asOneUndoStep: { reason: 'panel-ui', note: 'names the Undo step of a slider press; every agent call is already one step' },

  // ── dialog-shell: OS dialogs / wizards ───────────────────────────────────
  confirmAction: { reason: 'dialog-shell' },
  showOpenDialog: { reason: 'dialog-shell' },
  showSaveDialog: { reason: 'dialog-shell' },
  alsoImports: { reason: 'dialog-shell', note: 'a fact about the import window; agent path = user_sample_scan/import' },
  openSampleImportWizard: { reason: 'dialog-shell', note: 'agent path = user_sample_scan/import (Phase 5)' },

  // ── event-subscription: onXxx listener registration ──────────────────────
  onAfterAgentMutation: { reason: 'event-subscription' },
  onRevealRequest: { reason: 'event-subscription' },
  onAllDecksStopped: { reason: 'event-subscription' },
  onComposeProgress: { reason: 'event-subscription' },
  onDeckBoundary: { reason: 'event-subscription' },
  onDeckStateChanged: { reason: 'event-subscription' },
  onEngineReady: { reason: 'event-subscription' },
  onSongLyricsChanged: { reason: 'event-subscription', note: 'agents read lyrics_get; lyrics:changed is on the event stream' },
  onInputDeviceChange: { reason: 'event-subscription' },
  onMetronomeChange: { reason: 'event-subscription' },
  onPanelBusLevels: { reason: 'event-subscription' },
  onRecordingChunkFinalized: { reason: 'event-subscription' },
  onRecordingEnded: { reason: 'event-subscription' },
  onSamplePackProgress: { reason: 'event-subscription' },
  onSceneChange: { reason: 'event-subscription' },
  onTrackStateChange: { reason: 'event-subscription' },
  onTransportEvent: { reason: 'event-subscription' },

  // ── renderer-poll: high-frequency UI reads ───────────────────────────────
  getTrackLevels: { reason: 'renderer-poll', note: 'meter polling' },
  getAudioFileBytes: { reason: 'renderer-poll', note: 'waveform rendering bytes' },

  // ── superseded: stubs / dead paths ───────────────────────────────────────
  getPresetByName: {
    reason: 'superseded',
    note: 'reads the preset catalogue; a tool sets one with dsl_set_preset',
  },
  getRandomPreset: {
    reason: 'superseded',
    note: 'reads the preset catalogue; a tool shuffles with dsl_shuffle_preset',
  },
  timeStretchSample: {
    reason: 'superseded',
    note: 'retired: kept on the SDK contract, answers a named RETIRED refusal; fit_sample_to_scene / fitSampleToScene fit a sample',
  },
};
