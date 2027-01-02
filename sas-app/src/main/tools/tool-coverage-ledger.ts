/**
 * Tool-coverage ledger — the "ALL functionality is agent-reachable" invariant.
 *
 * Every `ipcMain.handle` channel in src/main (production code) must appear in
 * exactly ONE of the two maps below:
 *
 *   - `CHANNEL_TOOL_MAP` — the channel's functionality is (or will be)
 *     reachable through a registered ToolRegistry tool. A 'planned' status
 *     marks functionality slated for a tool that does not exist yet; the
 *     coverage test fails the moment a planned tool name ships so the entry
 *     gets flipped to covered. As of parity Phase 5 the planned set is
 *     EMPTY — every ledgered channel is agent-reachable today.
 *
 *   - `EXCLUDED_CHANNELS` — deliberately NOT exposed to agents, with a
 *     machine-checked reason. Per user decision the excluded universe is
 *     auth, window chrome, analytics, plus mechanical plumbing categories
 *     (renderer persistence transport, native dialogs, engine boot, etc.).
 *
 * Enforced by `src/main/__tests__/ipc-tool-coverage.test.ts` (AST walk).
 * A new `ipcMain.handle` channel fails the suite until classified here.
 *
 * Mapping philosophy: a channel is "covered" when a registered tool reaches
 * the SAME underlying capability (service/engine call) — exact parameter
 * parity is not required. Renderer-only plumbing (panel persistence, polling,
 * engine sync) is excluded rather than force-fitted to a tool.
 */

export type LedgerKind = 'mutating' | 'read';

export interface ChannelToolMapping {
  /** Registered tool name(s) that reach the same capability. */
  tools: string[];
  /** Does the channel change engine/DB/filesystem/app state? */
  kind: LedgerKind;
  /** 'planned' = tool name(s) do not exist yet; flip when the tool ships. */
  status?: 'planned';
  note?: string;
}

export type ExclusionReason =
  | 'auth'
  | 'window-chrome'
  | 'analytics'
  | 'pure-ui'
  | 'dialog-shell'
  | 'renderer-poll'
  | 'plugin-internal'
  | 'engine-lifecycle'
  | 'superseded'
  // A change the user approves per item by clicking in the app (S-037,
  // Steve's D-025): agents must never be able to trigger it.
  | 'user-approval'
  // D-674 (Steve: "performance-stack tools and Deck B are formally retired: remove tools + code with this recorded
  // decision (supersedes D-503 'Deck B: no work')"): a Deck B (performance deck) channel whose agent twin was retired
  // (RETIRED_TOOLS in tool-core-classification.ts). The renderer's Deck B UI still sends it until that UI goes.
  | 'retired';

export interface ChannelExclusion {
  reason: ExclusionReason;
  note?: string;
}

export const CHANNEL_TOOL_MAP: Record<string, ChannelToolMapping> = {
  'audioDevice:clearInputClipIndicator': { tools: ['recording_clear_input_clip_indicator'], kind: 'mutating' },
  // ── ipc-handlers/arrangement.ts (S-061 local arrangement editor) ───────
  // ── ipc-handlers/song-visuals.ts (the Video tab) ──
  'songVisuals:read': { tools: ['song_visuals_get'], kind: 'read' },
  'songVisuals:takeFilm': { tools: ['song_visuals_set_film'], kind: 'mutating' },
  'songVisuals:layAlong': { tools: ['song_visuals_update'], kind: 'mutating' },
  'songVisuals:change': { tools: ['song_visuals_update'], kind: 'mutating' },
  'songVisuals:forget': { tools: ['song_visuals_clear'], kind: 'mutating' },
  'arrangement:transitions:list': { tools: ['list_transition_pairs'], kind: 'read' },
  'arrangement:transitions:make': { tools: ['generate_transition_options'], kind: 'mutating' },
  'arrangement:transitions:choose': { tools: ['select_transition'], kind: 'mutating' },
  'arrangement:transitions:remove': { tools: ['remove_transition_option'], kind: 'mutating' },
  'arrangement:publish:context': { tools: ['list_published_songs'], kind: 'read' },
  'arrangement:publish:state': { tools: ['list_published_songs'], kind: 'read' },
  'arrangement:publish:start': { tools: ['publish_song'], kind: 'mutating' },
  'arrangement:publish:takeDown': { tools: ['take_down_song'], kind: 'mutating' },
  'arrangement:publish:updateGlyphs': { tools: ['update_song_glyphs'], kind: 'mutating' },
  'arrangement:getView': { tools: ['arrangement_get', 'arrangement_status'], kind: 'read' },
  'arrangement:applyOps': {
    tools: ['arrangement_insert_instance', 'arrangement_move_instance', 'arrangement_duplicate_instance', 'arrangement_delete_instance', 'arrangement_resize_instance', 'arrangement_set_instance', 'arrangement_move_row', 'arrangement_set_layer', 'arrangement_fade_section', 'arrangement_split', 'arrangement_join', 'arrangement_trim_clip', 'arrangement_set_clip', 'arrangement_set_pickup'],
    kind: 'mutating',
    note: 'the editor sends raw contract op batches; agents use the high-level edit tools (same workspace op log)',
  },
  'arrangement:undo': { tools: ['arrangement_undo'], kind: 'mutating' },
  'arrangement:undoRemote': { tools: ['arrangement_undo'], kind: 'mutating', note: 'arrangement_undo fromOtherDevice:true' },
  'arrangement:redo': { tools: ['arrangement_redo'], kind: 'mutating' },
  'arrangement:enterMode': { tools: ['arrangement_start'], kind: 'mutating' },
  'arrangement:leaveMode': { tools: ['arrangement_stop'], kind: 'mutating', note: 'arrangement_stop leaveArrangeMode:true' },
  'arrangement:play': { tools: ['arrangement_play'], kind: 'mutating' },
  'arrangement:stop': { tools: ['arrangement_stop'], kind: 'mutating' },
  'arrangement:seek': { tools: ['arrangement_seek'], kind: 'mutating' },
  'arrangement:setLoop': { tools: ['arrangement_loop_instance'], kind: 'mutating' },
  'arrangement:setLoopRange': { tools: ['arrangement_set_loop'], kind: 'mutating' },
  'arrangement:renderStale': { tools: ['arrangement_start'], kind: 'mutating', note: 'arrangement_start re-renders stale stems' },
  // S-270: Normalize kick levels — one runner behind the button and the tool.
  'arrangement:normalizeKickLevels': { tools: ['arrangement_normalize_kick_levels'], kind: 'mutating' },
  'arrangement:assignTakes': { tools: ['arrangement_assign_takes'], kind: 'mutating' },
  'arrangement:setSceneGain': { tools: ['arrangement_set_scene_gain'], kind: 'mutating' },
  // S-593: "Hear without" (playback only, the doc never changes); its twin is core-only (no tool on a legacy project)
  'arrangement:setSceneGainsBypassed': { tools: ['arrangement_set_hear_without'], kind: 'mutating' },
  'arrangement:clipboardGet': { tools: ['arrangement_paste'], kind: 'read', note: 'the session clipboard arrangement_paste reads' },
  'arrangement:clipboardSet': { tools: ['arrangement_copy'], kind: 'mutating', note: 'the session clipboard arrangement_copy fills' },

  // ── handlers/project-binding.ts ────────────────────────────────────────
  'project-binding:get-tracks': { tools: ['dsl_list_tracks'], kind: 'read' },
  'project-binding:save-tempo': { tools: ['dsl_set_tempo'], kind: 'mutating' },
  // NOTE: registered twice in project-binding.ts (lines ~281 and ~493) — known dupe.
  'project-binding:create-scene': { tools: ['scene_create'], kind: 'mutating' },
  // Transition-as-scene (Migration 073): create_transition_scene wraps the same
  // transition-scene-service the UI's +Transition modal drives.
  'project-binding:create-transition-scene': {
    tools: ['create_transition_scene'],
    kind: 'mutating',
  },
  'project-binding:switch-active-scene': { tools: ['scene_activate'], kind: 'mutating' },
  'project-binding:get-current-project': { tools: ['sas_inspect_project'], kind: 'read' },
  'project-binding:delete-scene': { tools: ['scene_delete'], kind: 'mutating' },
  'project-binding:duplicate-scene': { tools: ['scene_duplicate'], kind: 'mutating' },
  'freeze:scene': { tools: ['scene_freeze'], kind: 'mutating' },
  'freeze:scene-states': { tools: ['scene_freeze'], kind: 'read' },
  'anchorMix:plan': { tools: ['anchor_mix'], kind: 'read' },
  'anchorMix:apply': { tools: ['anchor_mix'], kind: 'mutating' },
  'project-binding:save-scene-chord-progression': {
    tools: ['set_musical_context'],
    kind: 'mutating',
  },
  'project-binding:save-scene-genre': { tools: ['set_musical_context'], kind: 'mutating' },

  // ── handlers/engine-load.ts ────────────────────────────────────────────
  'deck-assignment:get-active': { tools: ['deck_get_state'], kind: 'read' },
  'deck-assignment:get-all-active': { tools: ['deck_get_state'], kind: 'read' },
  'deck-assignment:load-scene-to-deck': {
    tools: ['deck_load_scene'],
    kind: 'mutating',
    note: 'Phase 4.5 — Lane B extraction of the engine-load.ts orchestration',
  },
  'render:getBySource': { tools: ['render_get_status'], kind: 'read' },
  'render:getOrCreate': {
    tools: ['render_get_status'],
    kind: 'read',
    note: 'despite the name it does NOT create — returns cache hit or null',
  },
  'render:checkStale': { tools: ['render_get_status'], kind: 'read' },
  'render:getStats': { tools: ['render_get_status'], kind: 'read' },
  'audio:exportScene': { tools: ['export_audio'], kind: 'mutating' },


  // ── handlers/packs.ts ──────────────────────────────────────────────────
  'sample-pack:get-available-packs': {
    tools: ['pack_list_available'],
    kind: 'read',
  },
  'sample-pack:is-pack-installed': { tools: ['pack_get_status'], kind: 'read' },
  'sample-pack:check-installation': {
    tools: ['pack_get_status'],
    kind: 'read',
  },
  'sample-pack:get-pack-install-info': {
    tools: ['pack_get_status'],
    kind: 'read',
  },
  'sample-pack:get-status': { tools: ['pack_get_status'], kind: 'read' },
  'sample-pack:start-download': { tools: ['pack_download'], kind: 'mutating' },
  'sample-pack:cancel-download': { tools: ['pack_cancel'], kind: 'mutating' },
  'pack:get-available': { tools: ['pack_list_available'], kind: 'read' },
  'pack:is-current': { tools: ['pack_get_status'], kind: 'read' },
  'pack:get-installed-version': { tools: ['pack_get_status'], kind: 'read' },
  'pack:get-installed-info': { tools: ['pack_get_status'], kind: 'read' },
  'pack:get-status': { tools: ['pack_get_status'], kind: 'read' },
  'pack:start-download': { tools: ['pack_download'], kind: 'mutating' },
  'pack:cancel-download': { tools: ['pack_cancel'], kind: 'mutating' },

  // ── handlers/user-samples.ts (Local Samples — import user-owned packs) ──
  // Covered in Phase 5: the user_sample_* family reuses the exact handler
  // service calls; scan + import are consent-gated (arbitrary user disk).
  'user-samples:scan': {
    tools: ['user_sample_scan'],
    kind: 'read',
    note: 'scans a user folder (consent-gated on the agent surface); no state change',
  },
  'user-samples:commit': {
    tools: ['user_sample_import'],
    kind: 'mutating',
    note: 'materializes a new pack under user-samples/ (consent-gated)',
  },
  'user-samples:list-packs': {
    tools: ['user_sample_list'],
    kind: 'read',
  },
  'user-samples:remove-pack': {
    tools: ['user_sample_remove'],
    kind: 'mutating',
  },
  'user-samples:put-back': {
    tools: ['user_sample_put_back'],
    kind: 'mutating',
  },
  'user-samples:purge-removed': {
    tools: ['user_sample_purge_removed'],
    kind: 'read',
    note: 'deletes packs that were removed before; no library and no project changes',
  },
  'user-samples:check-usage': {
    tools: ['user_sample_usage'],
    kind: 'read',
    note: 'reports tracks/projects referencing a pack before removal',
  },
  'user-samples:disable-factory-pack': {
    tools: ['user_sample_disable_factory'],
    kind: 'mutating',
    note: 'renames the stock drums/ pack dir → drums-backup so only user packs resolve',
  },
  'user-samples:enable-factory-pack': {
    tools: ['user_sample_enable_factory'],
    kind: 'mutating',
  },
  // Tier-B flip (2026-07-26): the save/open dialogs stay in the IPC handlers;
  // the explicit-path capability is the tool (same pattern as project:open).
  'user-samples:backup': {
    tools: ['user_sample_backup'],
    // kind 'read' deliberately: it only WRITES an external zip — no
    // engine/DB/app state changes, so there is no domain event for the UI
    // to react to (the emits contract keys on mutating kind).
    kind: 'read',
    note: 'zip of user-samples/ to an explicit path (dialog stays in the IPC handler); external file write only',
  },
  'user-samples:restore': {
    tools: ['user_sample_restore'],
    kind: 'mutating',
    note: 'merge-restore from an explicit zip path (dialog stays in the IPC handler)',
  },

  // ── handlers/sample-library.ts ─────────────────────────────────────────
  'sample-library:get-all': { tools: ['search_samples'], kind: 'read' },
  'sample-library:get-filtered': { tools: ['search_samples'], kind: 'read' },
  'sample-library:get-by-id': { tools: ['search_samples'], kind: 'read' },
  'sample-library:import-directory': {
    tools: ['library_import_directory'],
    kind: 'mutating',
  },
  'sample-library:sync': { tools: ['library_sync'], kind: 'mutating' },
  'sample-track:get-for-scene': { tools: ['sample_track_list'], kind: 'read' },

  // ── handlers/audio-track.ts ────────────────────────────────────────────
  'audio-track:get-by-project': { tools: ['audio_track_list'], kind: 'read' },

  // ── handlers/contract-and-bulk.ts ──────────────────────────────────────
  'contract-prompt:generate': {
    // S-573: on a new-engine project the submit (generate + the renderer's apply) is scene_generate_contract
    tools: ['compose_contract', 'scene_generate_contract'],
    kind: 'read',
    note: 'same generateContractFromPrompt service underneath',
  },

  // ── ipc-handlers/deck.ts ───────────────────────────────────────────────
  'deck:list': { tools: ['deck_get_state'], kind: 'read' },
  'deck:getState': { tools: ['deck_get_state'], kind: 'read' },
  'deck:getSceneQueue': {
    tools: ['deck_get_state', 'sas_deck_snapshot'],
    kind: 'read',
    note: 'loop-a playingSceneId / queuedSceneId (scene-queue-state)',
  },
  'deck:play': { tools: ['deck_play'], kind: 'mutating' },
  'deck:setActiveScene': {
    tools: ['deck_load_scene'],
    kind: 'mutating',
    note: 'selects deck content — deck-LOAD family (Phase 4.5), not the loop-b queue',
  },
  'deck:stop': { tools: ['deck_stop'], kind: 'mutating' },
  'deck:stopAll': { tools: ['deck_stop_all'], kind: 'mutating' },
  'deck:setLoopBars': { tools: ['deck_set_loop_bars'], kind: 'mutating' },
  'deck:setBPM': {
    tools: ['deck_set_bpm'],
    kind: 'mutating',
    note: 'per-deck BPM; global variant is the existing deck_set_global_bpm',
  },
  'deck:setGlobalBPM': { tools: ['deck_set_global_bpm'], kind: 'mutating' },
  'deck:setOutputDevice': { tools: ['audio_set_output_device'], kind: 'mutating' },
  'deck:mute': { tools: ['deck_set_mute'], kind: 'mutating' },
  'deck:unmute': { tools: ['deck_set_mute'], kind: 'mutating' },

  // ── ipc-handlers/audio-device.ts ───────────────────────────────────────
  'audioDevice:list': { tools: ['audio_list_devices'], kind: 'read' },
  'audioDevice:setBufferSize': { tools: ['audio_set_buffer_size'], kind: 'mutating' },
  'audioDevice:listInputs': { tools: ['audio_list_input_devices'], kind: 'read' },
  'audioDevice:setInput': { tools: ['audio_set_input_device'], kind: 'mutating' },
  'audioDevice:setRecordingLatencyOffset': {
    tools: ['input_set_latency'],
    kind: 'mutating',
    note: 'input_set_latency samples mode (probe mode covers audioRouting:probeMicLatency)',
  },
  'audioDevice:setInputGain': { tools: ['audio_set_input_gain'], kind: 'mutating' },
  'audioDevice:getInputLevel': {
    tools: ['recording_get_input_level'],
    kind: 'read',
  },
  'audioDevice:startInputMonitoring': {
    tools: ['input_monitoring_start'],
    kind: 'mutating',
  },
  'audioDevice:stopInputMonitoring': {
    tools: ['input_monitoring_stop'],
    kind: 'mutating',
  },
  'audioDevice:autoSetInputGain': {
    tools: ['input_set_gain'],
    kind: 'mutating',
    note: 'shared input-calibration-service body; tool is irreversible (records a mic probe)',
  },
  'audioRouting:probeMicLatency': {
    tools: ['input_set_latency'],
    kind: 'mutating',
    note: 'input_set_latency probe=true: it plays and listens, so the tool asks for approval; a click in the settings needs none',
  },

  // ── ipc-handlers/project-lifecycle.ts ──────────────────────────────────
  'binding:launchProject': {
    tools: ['project_switch'],
    kind: 'mutating',
    note: 're-launch of the open project = project_switch to the same id',
  },
  // S-573 (D-475): New project; project_create_new_engine is its explicit twin (S-880 P10b: no engine argument)
  'binding:newProject': { tools: ['create_project', 'project_create_new_engine'], kind: 'mutating' },
  'binding:listProjects': { tools: ['list_projects'], kind: 'read' },
  'binding:openProject': {
    tools: ['project_switch'],
    kind: 'mutating',
    note: 'delegates to switchToProjectById — the Phase 4.1 service extraction',
  },
  'binding:removeProject': { tools: ['project_delete'], kind: 'mutating' },
  'project:saveAs': { tools: ['project_save_as'], kind: 'mutating' },
  'project:save': { tools: ['project_save'], kind: 'mutating' },
  'project:exportFile': { tools: ['project_export'], kind: 'mutating' },
  'project:open': { tools: ['project_open'], kind: 'mutating' },

  // ── ipc-handlers/track.ts ──────────────────────────────────────────────
  'track:setMute': { tools: ['dsl_track_mute'], kind: 'mutating' },
  'track:setSolo': { tools: ['dsl_track_solo'], kind: 'mutating' },
  'track:setVolume': { tools: ['dsl_track_volume'], kind: 'mutating' },
  'track:setPan': { tools: ['dsl_track_pan'], kind: 'mutating' },

  // ── ipc-handlers/clip-launcher.ts ──────────────────────────────────────

  // ── ipc-handlers/system-misc.ts ────────────────────────────────────────
  'settings:get': { tools: ['settings_get'], kind: 'read' },
  'settings:set': { tools: ['settings_set'], kind: 'mutating' },
  'logging:enable': { tools: ['settings_set'], kind: 'mutating' },
  'logging:disable': { tools: ['settings_set'], kind: 'mutating' },
  'diagnostics:save-bundle': { tools: ['diagnostics_save_bundle'], kind: 'mutating' },
  'logging:clear': { tools: ['logs_clear'], kind: 'mutating' },
  'setup:restart-audio-engine': { tools: ['audio_engine_restart'], kind: 'mutating' },
  'pluginScan:cancel': { tools: ['plugin_scan_cancel'], kind: 'mutating' },
  'engine:getHealthMetrics': { tools: ['system_get_health'], kind: 'read' },
  // S-533: the project menu's Restart for the engine core's plugin host (never forced; the tool takes force).
  'coreProject:restartPluginHost': { tools: ['plugin_host_restart'], kind: 'mutating' },
  'system:getTransportState': { tools: ['dsl_get_tempo_info'], kind: 'read' },
  'audio:testTone': { tools: ['audio_test_tone'], kind: 'mutating' },
  'audioEngine:getStatus': { tools: ['system_get_health'], kind: 'read' },

  // ── ipc-handlers/loop-project.ts ───────────────────────────────────────
  'loop-project:update-scene-display-name': { tools: ['scene_rename'], kind: 'mutating' },
  'loop-project:select-preset-by-category': { tools: ['dsl_get_preset_categories'], kind: 'read' },
  'loop-project:shuffle-tracktion-preset': {
    tools: ['dsl_shuffle_preset'],
    kind: 'read',
    note: 'fetch-random-preset half of the 🎲 flow (J17: the renderer apply half, apply-preset-state, was dead and is removed)',
  },

  // ── ipc-handlers/scene.ts ──────────────────────────────────────────────
  'scene:getBars': { tools: ['scene_get_bars'], kind: 'read' },
  'scene:setBars': { tools: ['scene_set_bars'], kind: 'mutating' },
  'scene:getTimeSignature': {
    tools: ['scene_get_bars'],
    kind: 'read',
    note: 'scene_get_bars returns timeSignature alongside barLength (Migration 078) — no separate getter tool',
  },
  'scene:setTimeSignature': { tools: ['scene_set_time_signature'], kind: 'mutating' },
  'scene:setLoopRange': {
    tools: ['scene_set_loop_range'],
    kind: 'mutating',
    note: 'ephemeral sub-loop window (loop markers) — playback-only, never persisted',
  },
  'scene:getLoopRanges': {
    tools: ['scene_get_loop_range'],
    kind: 'read',
    note: 'batch renderer-hydration read; the tool is the single-scene twin',
  },
  // S-374: the scene level — the card's fader runs the tool itself.
  'scene:setLevel': { tools: ['scene_set_level'], kind: 'mutating' },
  'scene:getLevels': {
    tools: ['sas_inspect_scene'],
    kind: 'read',
    note: 'batch renderer-hydration read (+ engine support); sas_inspect_scene reports one scene\'s levelDb',
  },

  // ── ipc-handlers/audio-routing.ts ──────────────────────────────────────
  'audioRouting:getDeviceCapabilities': {
    tools: ['audio_get_device_capabilities'],
    kind: 'read',
  },
  'audioRouting:applyConfig': {
    tools: ['audio_apply_routing_config'],
    kind: 'mutating',
    note: 'output device + output pair (store-first); distinct from single-device audio_set_output_device',
  },
  'audioRouting:getConfig': { tools: ['audio_get_routing_config'], kind: 'read' },

  // ── ipc-handlers/master-monitor.ts ────────────────────────────────────
  // The global MONITOR-ONLY output chain (room correction / headphone
  // virtualization). Reads fold into master_monitor_inspect; every mutation
  // folds into master_monitor_set_fx (one verb + an `action` discriminator,
  // same shape as dsl_bus_set_fx).
  'masterMonitor:getStatus': { tools: ['master_monitor_inspect'], kind: 'read' },
  'masterMonitor:listFx': { tools: ['master_monitor_inspect'], kind: 'read' },
  'masterMonitor:listAvailableFx': { tools: ['list_effects', 'master_monitor_inspect'], kind: 'read' },
  'masterMonitor:rescanAvailableFx': {
    tools: ['master_monitor_inspect'],
    kind: 'read',
    note: "master_monitor_inspect --rescan; refreshes the plugin scan cache (and clears the scanner's failed-probe blacklist) but changes no engine/DB/project state",
  },
  'masterMonitor:loadFx': { tools: ['master_monitor_set_fx'], kind: 'mutating' },
  'masterMonitor:removeFx': { tools: ['master_monitor_set_fx'], kind: 'mutating' },
  'masterMonitor:moveFx': { tools: ['master_monitor_set_fx'], kind: 'mutating' },
  'masterMonitor:setFxEnabled': { tools: ['master_monitor_set_fx'], kind: 'mutating' },
  'audioRouting:useSystemDefault': {
    tools: ['audio_use_system_default_device'],
    kind: 'mutating',
    note: 'follow-system-default: snaps the engine hardware output to the macOS default output device',
  },

  // ── ipc-handlers/ableton-export.ts + app-paths.ts ──────────────────────
  'ableton:exportScene': { tools: ['ableton_export_scene'], kind: 'mutating' },
  'ableton:exportProject': {
    tools: ['ableton_export_project'],
    kind: 'mutating',
  },
  'ableton:clearExports': {
    tools: ['ableton_clear_exports'],
    kind: 'mutating',
    note: 'both surfaces run app-paths-core.clearAbletonExports over the real fs',
  },

  // ── ipc-handlers/audio-texture.ts ──────────────────────────────────────
  'audio-texture:generate': {
    tools: ['audio_texture_generate'],
    kind: 'mutating',
    note: 'async job; bpm/key/bar_count default from the active scene (host-mixin parity)',
  },

  // ── index.ts (electron-store) ──────────────────────────────────────────
  'store:get': { tools: ['settings_get'], kind: 'read' },
  'store:set': { tools: ['settings_set'], kind: 'mutating' },
  'store:delete': {
    tools: ['settings_set'],
    kind: 'mutating',
    note: 'delete = settings_set(value=null)',
  },

  // ── ipc-plugin-management.ts ───────────────────────────────────────────
  'plugin:list': { tools: ['plugin_list'], kind: 'read' },
  'plugin:get': { tools: ['plugin_list'], kind: 'read' },
  'plugin:setEnabled': { tools: ['plugin_enable', 'plugin_disable'], kind: 'mutating' },
  'plugin:remove': { tools: ['plugin_remove'], kind: 'mutating' },
  'plugin:install': { tools: ['plugin_install'], kind: 'mutating' },
  'plugin:installMissing': {
    tools: ['plugin_install'],
    kind: 'mutating',
    note: 'covered by plugin_install\'s repoUrls[] batch (same per-item aggregation)',
  },
  // Tier-B flip (2026-07-26): the old 'in-memory only + unwired' exclusion
  // note went stale when Migration 076 wired persistence (plugin_panel_order).
  'plugin:reorder': {
    tools: ['panel_reorder'],
    kind: 'mutating',
    note: 'same setSortOrder + setPersistedSortOrder pair; agent twin takes names/ids',
  },

  // ── ipc-handlers/reconcile.ts ──────────────────────────────────────────
  'reconcile:scan': { tools: ['sas_reconcile_scan'], kind: 'read' },
  'reconcile:surface': { tools: ['sas_reconcile_surface'], kind: 'mutating' },

  // ── ipc-handlers/undo.ts (Tier-B 4 flip — the APPLY verbs only) ────────
  'undo:undo': {
    tools: ['user_undo'],
    kind: 'mutating',
    note: 'same undo-service stack as Cmd/Ctrl+Z; agent checkpoints stay sas_history_*',
  },
  'undo:redo': {
    tools: ['user_redo'],
    kind: 'mutating',
    note: 'Cmd/Ctrl+Shift+Z twin',
  },
};

export const EXCLUDED_CHANNELS: Record<string, ChannelExclusion> = {
  // ── S-255 Freeze ALL's outer busy state (agents' batches run in main) ──
  'freeze:operation-begin': { reason: 'pure-ui', note: 'Freeze ALL holds Play blocked across its scenes; scene_freeze batches hold their own in main' },
  'freeze:operation-end': { reason: 'pure-ui', note: 'releases the Freeze ALL busy state (also on window close / idle timeout)' },
  'freeze:operation-state': { reason: 'renderer-poll', note: 'the Play buttons\' initial busy state; agents get it in the FREEZE_IN_PROGRESS refusal' },
  // ── S-061 arrangement editor UI plumbing ───────────────────────────────
  'arrangement:setLevelStreaming': { reason: 'pure-ui', note: 'the editor meters / playhead stream' },
  'scene:getGlyphs': { reason: 'pure-ui', note: 'the pictures on the scene cards, drawn from what the scene tools read' },
  'scene:acquireLevelStream': { reason: 'pure-ui', note: 'the scene cards\' meter stream (refcounted)' },
  'scene:releaseLevelStream': { reason: 'pure-ui', note: 'the scene cards\' meter stream (refcounted)' },
  'arrangement:getPosition': { reason: 'pure-ui', note: 'the playhead resyncs to the engine position; agents read it via arrangement_status' },
  'arrangement:acknowledgeNewLayer': { reason: 'pure-ui', note: 'clears the "new layer" badge (J4 review)' },
  'arrangement:getPeaks': { reason: 'pure-ui', note: 'the lanes\' waveform drawing data; agents read levels via arrangement_status' },
  'arrangement:exportContext': { reason: 'dialog-shell', note: 'Export dialog defaults; the export is arrangement_export (arrangement:export)' },
  'arrangement:export': {
    reason: 'dialog-shell',
    note: "the Export dialog's Export button: runs arrangement_export's handler without a second approval — the click is it; agents use arrangement_export (approval-gated)",
  },
  'arrangement:exportCancel': { reason: 'dialog-shell', note: "the Export dialog's Cancel button: arrangement_export_cancel's handler" },
  'arrangement:transitions:stop': { reason: 'pure-ui', note: 'the Stop button of the Transitions tab; an agent makes transitions in a job, which cancel_job stops' },
  'arrangement:publish:stop': { reason: 'dialog-shell', note: "the Publish dialog's Cancel button; an agent publishes in a job, which cancel_job stops" },
  'arrangement:transitions:sound': { reason: 'pure-ui', note: 'a made transition for the tab\'s Listen button; agents get it in the song file (arrangement_export)' },
  'arrangement:chooseExportFolder': { reason: 'dialog-shell', note: 'folder picker; agents pass arrangement_export path' },

  // ── auth (user decision: no agent coverage) ────────────────────────────
  'auth:clerk-login': { reason: 'auth' },
  'auth:cancel-login': { reason: 'auth' },
  'auth:copy-pending-auth-url': { reason: 'auth' },
  'auth:clerk-logout': { reason: 'auth' },
  'auth:get-token': { reason: 'auth' },
  'auth:has-token': { reason: 'auth' },
  'auth:is-token-expired': { reason: 'auth' },
  'gateway:gemini-chat-completion': { reason: 'auth', note: 'auth-gated LLM proxy transport' },
  'gateway:get-user': { reason: 'auth' },
  'gateway:get-usage': { reason: 'auth' },

  // ── window chrome (user decision) ──────────────────────────────────────
  'window:minimize': { reason: 'window-chrome' },
  'window:maximize': { reason: 'window-chrome' },
  'window:close': { reason: 'window-chrome' },
  'app:edit-native': { reason: 'window-chrome', note: "the Edit menu's standard text editing (copy/paste in a field)" },

  // ── analytics / telemetry (user decision) ──────────────────────────────
  'analytics:wizard-started': { reason: 'analytics' },
  'analytics:wizard-completed': { reason: 'analytics' },
  'analytics:wizard-step': { reason: 'analytics' },
  'analytics:signup-gate-shown': { reason: 'analytics' },
  'analytics:signup-browser-abandoned': { reason: 'analytics' },

  // ── user approval only (S-037, D-025) ──────────────────────────────────
  // The duplicate-Sampler repair: Steve clicks Fix / Mark unfrozen per track.
  // Deliberately NOT agent-reachable ("nothing is removed without a click").
  // S-527 (D-400): a core project's trash is emptied only on the user's click + confirm, never by an agent.
  'coreProject:emptyTrash': { reason: 'user-approval', note: "the project menu's Empty set-aside edits… (core projects): a confirm naming files and bytes, then project.emptyTrash" },

  // ── pure UI state ──────────────────────────────────────────────────────
  'project:cancelSaveAs': { reason: 'pure-ui', note: 'the Cancel of the window that waits for a Save As of its own; a tool call waits for its answer' },
  'toast:show': { reason: 'pure-ui' },
  // Auto-recover toggle persistence — Settings-only; no agent equivalent
  // (the agent uses sas_reconcile_scan/surface directly, not the toggle).
  'reconcile:get-auto-heal': { reason: 'pure-ui' },
  'document:get-dirty-state': { reason: 'pure-ui', note: 'unsaved-changes (●/Edited) indicator read' },
  'reconcile:set-auto-heal': { reason: 'pure-ui', note: 'auto-heal driver on/off toggle' },
  'version:dismiss-update': { reason: 'pure-ui' },
  'sample-library:get-stats': {
    reason: 'pure-ui',
    note: 'library stats panel; search_samples covers the agent-side need (db_query is retired, #589)',
  },
  'masterMonitor:getLevels': { reason: 'renderer-poll', note: 'master meter poll' },
  'masterMonitor:showFxEditor': {
    reason: 'pure-ui',
    note: 'opens the plugin native editor window; nothing for an agent to drive',
  },
  'masterMonitor:captureState': {
    reason: 'pure-ui',
    note: "persists a plugin's own editor state when the drawer closes",
  },
  'masterMonitor:applyPersisted': {
    reason: 'engine-lifecycle',
    note: 'rehydrates the chain after engine boot / device switch',
  },
  'masterMonitor:syncChannels': {
    reason: 'engine-lifecycle',
    note: 'pushes the monitoring channel pair after a routing change',
  },

  // ── undo/redo (Ctrl-Z + nav button) ────────────────────────────────────
  // The APPLY verbs are agent-covered since Tier-B 4 (user_undo/user_redo
  // drive the same undo-service stack — "undo that" now works when "that"
  // was a hand-made UI edit). The begin/commit/abort capture plumbing and
  // button-state polls stay renderer-only.
  'undo:canUndo': { reason: 'pure-ui', note: 'nav button enabled state (agent reads canUndo/canRedo off user_undo results)' },
  'undo:canRedo': { reason: 'pure-ui', note: 'nav button enabled state' },
  'undo:olderStepsGone': { reason: 'pure-ui', note: 'nav button title (agent reads the same words off user_undo)' },

  // ── native dialogs / shell ─────────────────────────────────────────────
  'dialog:select-directory': { reason: 'dialog-shell' },
  'dialog:showMessageBox': { reason: 'dialog-shell' },
  'open:external': { reason: 'dialog-shell' },
  'system:getHomeDir': { reason: 'dialog-shell', note: 'path helper for UI' },
  'app:getPaths': { reason: 'dialog-shell', note: 'Settings paths display' },
  'app:revealPath': { reason: 'dialog-shell' },
  'audio:getStoragePath': { reason: 'dialog-shell', note: 'path helper for UI' },
  'get-log-path': { reason: 'dialog-shell' },
  'open-log-folder': { reason: 'dialog-shell' },
  'logging:open-folder': { reason: 'dialog-shell' },
  'plugin:openFolder': { reason: 'dialog-shell' },
  'setup:install-surge-xt': { reason: 'dialog-shell', note: 'opens download page' },

  // ── renderer polling reads (UI-only; agent reads via inspect / project_document_read) ─
  'deck:getPhase': { reason: 'renderer-poll', note: 'high-frequency loop-position poll; deck_get_state answers the same position' },
  'deck:getBpmLockStatus': { reason: 'renderer-poll', note: 'UI gating read' },
  'audioDevice:getCurrentInput': { reason: 'renderer-poll' },
  'audioDevice:getRecordingLatencyOffset': { reason: 'renderer-poll' },
  'audioDevice:getInputGain': { reason: 'renderer-poll' },
  'binding:getState': {
    reason: 'renderer-poll',
    note: 'binding state-machine poll; load-bearing cache sync, read-only',
  },
  'clipLauncher:isEnabled': { reason: 'renderer-poll' },
  'clipLauncher:getQuantisation': { reason: 'renderer-poll' },

  // ── plugin-internal (renderer-plugin persistence / RPC transport) ──────
  'pluginHost:invoke': { reason: 'plugin-internal', note: 'plugin SDK RPC transport' },
  // S-390: the visible command layer's transport (the renderer posts its catalogue; replies to the gateway). The
  // commands themselves are agent tools (ui_*), registered from the shared catalogue.
  'ui:catalogue': { reason: 'pure-ui', note: 'renderer → CommandGateway catalogue post' },
  'ui:commandResult': { reason: 'pure-ui', note: 'renderer → CommandGateway correlated reply' },
  'pluginHost:subscribe': { reason: 'plugin-internal' },
  'pluginHost:unsubscribe': { reason: 'plugin-internal' },
  'pluginHost:stopGeneration': { reason: 'plugin-internal', note: 'a panel stops its own; an agent has cancel_job' },
  'chat-plugin:send-message': { reason: 'plugin-internal', note: 'chat plugin own transport' },
  'chat-plugin:clarification-response': { reason: 'plugin-internal' },
  'chat-plugin:stop': { reason: 'plugin-internal', note: 'stop button → AgentLoop.abort()' },
  'chat-plugin:get-history': {
    reason: 'plugin-internal',
    note: 'restart hydration — restored-conversation snapshot for the panel',
  },
  'project-binding:create-track-with-preset': {
    reason: 'plugin-internal',
    note: 'panel persistence; capability = dsl_track_create',
  },
  'project-binding:update-scene-generation-status': { reason: 'plugin-internal' },
  'project-binding:save-scene-contract-prompt': {
    reason: 'plugin-internal',
    note: 'contract panel text persistence',
  },
  'project-binding:save-scene-extraction-audit': { reason: 'plugin-internal' },
  'project-binding:save-target-scene': {
    reason: 'plugin-internal',
    note: 'deck-assignment bookkeeping',
  },
  'deck-assignment:mark-loaded': { reason: 'plugin-internal', note: 'engine-load bookkeeping' },
  'synth-track:load-to-engine': {
    reason: 'plugin-internal',
    note: 'project-open/scene-switch engine sync',
  },
  'synth-track:invalidate-engine-map': { reason: 'plugin-internal' },
  'synth-track:sync-bulk-tracks': { reason: 'plugin-internal' },
  'audio-track:load-to-engine': { reason: 'plugin-internal', note: 'engine sync' },
  'sample-track:load-to-engine': { reason: 'plugin-internal', note: 'engine sync' },
  'pack:get-sample-root': {
    reason: 'plugin-internal',
    note: 'host.getSamplePackRoot transport for sample plugins',
  },

  // ── engine / install / app lifecycle plumbing ──────────────────────────
  'setup:check-surge-xt': { reason: 'engine-lifecycle' },
  'setup:rescan-surge-xt': { reason: 'engine-lifecycle', note: '#613: the synth pool notice Rescan; headless twin synth_engine_rescan' },
  'system:openSoundSettings': {
    reason: 'dialog-shell',
    note: "E12: opens the OS's own sound settings window (a native app or URL); the engine's output device is audio_use_output_device",
  },
  'setup:tool-port-status': { reason: 'engine-lifecycle', note: 'whether this app has the MCP port; a tool that asks over it has its answer, and the log names a taken one' },
  'setup:check-presets': { reason: 'engine-lifecycle' },
  'setup:check-stem-model': { reason: 'engine-lifecycle', note: 'headless twin: --stem-model=status' },
  'setup:install-stem-model': { reason: 'engine-lifecycle', note: 'headless twin: --stem-model=install' },
  'setup:cancel-stem-model-install': { reason: 'engine-lifecycle', note: 'headless twin: interrupt the setup command' },
  'setup:check-audio-tool': { reason: 'engine-lifecycle' },
  'setup:install-audio-tool': { reason: 'engine-lifecycle' },
  'setup:reinstall-audio-tool': { reason: 'engine-lifecycle' },
  'setup:install-bundled-deps': { reason: 'engine-lifecycle' },
  'setup:check-audio-engine': { reason: 'engine-lifecycle' },
  'setup:start-audio-engine': { reason: 'engine-lifecycle' },
  'setup:stop-audio-engine': { reason: 'engine-lifecycle' },
  'engine:getState': {
    reason: 'engine-lifecycle',
    note: 'cached engine state for UI gating; system_get_health covers agent need',
  },
  'engine:refreshState': { reason: 'engine-lifecycle' },
  'engine:capabilities': {
    reason: 'engine-lifecycle',
    note: 'the running engine\'s capability flags for UI gating; the tool layer reads engine-capabilities.ts directly',
  },
  'connection:status': { reason: 'engine-lifecycle' },
  'connection:reconnect': { reason: 'engine-lifecycle' },
  'connection:syncProject': { reason: 'engine-lifecycle' },
  'mcp:set-provider': { reason: 'engine-lifecycle', note: 'env-var switch' },
  'mcp:update-api-key': { reason: 'engine-lifecycle', note: 'env-var switch' },
  'mcp:getToolMismatches': { reason: 'engine-lifecycle', note: 'legacy validator stub' },
  'mcp:getToolValidationReport': { reason: 'engine-lifecycle', note: 'legacy validator stub' },
  'mcp:exportToolMappings': { reason: 'engine-lifecycle', note: 'legacy validator stub' },
  'cli:getStatus': { reason: 'engine-lifecycle', note: 'CLI installer' },
  'cli:install': { reason: 'engine-lifecycle', note: 'CLI installer' },
  'cli:installUserLocal': { reason: 'engine-lifecycle', note: 'CLI installer' },
  'cli:uninstall': { reason: 'engine-lifecycle', note: 'CLI installer' },
  'cli:uninstallUserLocal': { reason: 'engine-lifecycle', note: 'CLI installer' },
  'logging:get-path': { reason: 'engine-lifecycle' },
  'logging:get-directory': { reason: 'engine-lifecycle' },
  'logging:is-enabled': { reason: 'engine-lifecycle' },
  // S-484: the engine core's diagnostic log (Settings → Diagnostics); the person's choice, not an agent's
  'diagnostics:get-state': { reason: 'engine-lifecycle', note: 'diagnostic log mode read' },
  'diagnostics:set-mode': { reason: 'engine-lifecycle', note: 'Off / Normal / Verbose (system.setLog)' },
  // S-550 (A5): the copy converter. Each is Steve's click on a legacy row; an agent must never make or start a copy.
  // ── ipc-handlers/song-visuals.ts (the Video tab) ──
  'songVisuals:chooseFilm': { reason: 'dialog-shell', note: 'file chooser; the film is taken by songVisuals:takeFilm' },
  'songVisuals:revealFolder': { reason: 'dialog-shell', note: 'opens the folder of ready files in the file manager' },
  'songVisuals:still': { reason: 'pure-ui', note: "the small picture beside a scene's clip" },
  'songVisuals:checkAddress': { reason: 'pure-ui', note: "asks the artist's own https address whether the picture files are there; changes nothing" },
  'songVisuals:frame': { reason: 'pure-ui', note: "one frame of the film, shown while a clip's times or its middle are chosen" },
  'songVisuals:stop': { reason: 'dialog-shell', note: "the tab's Stop button" },
  'convertCopy:dry-run': { reason: 'user-approval', note: '"Open a copy in the new engine…": the dry run the sheet shows first' },
  'convertCopy:make': { reason: 'user-approval', note: '"Make the copy" (after the dry run)' },
  'convertCopy:cancel': { reason: 'user-approval', note: 'cancel a copy being made' },
  'store:clear': { reason: 'engine-lifecycle', note: 'destructive reset facility, dev-only' },
  'deck:addTrack': { reason: 'engine-lifecycle', note: 'deck-content plumbing for load service' },
  'plugin:refresh': { reason: 'engine-lifecycle', note: 'plugin re-discovery' },
  'plugin:relaunchApp': { reason: 'engine-lifecycle' },

  // ── superseded ─────────────────────────────────────────────────────────
  'tools:execute': {
    reason: 'superseded',
    note: 'renderer ToolRegistry bridge; registry/api-server is the canonical surface',
  },
  'tools:list': { reason: 'superseded', note: 'ToolRegistry.listTools is canonical' },
  'mcp:execute': { reason: 'superseded', note: 'legacy alias of tools:execute' },
  'mcp:getTools': { reason: 'superseded', note: 'legacy alias of tools:list' },

  // ── D-674: Deck B (the performance deck) retired; these channels' agent twins went with it ──
};
