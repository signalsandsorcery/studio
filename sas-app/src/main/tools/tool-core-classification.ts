/**
 * S-487 (L5 slice S4, doc 12 §4): every agent tool, classified for projects of the engine core.
 *
 *   - `native` + `route: 'core'`: on a core project the registry runs the tool's CORE handler
 *     (`core/core-tool-handlers.ts`) instead of its legacy one: reads from the S3 document store, writes as intents.
 *     The legacy handler never runs there, so it can never touch the music DB or a project-state RPC.
 *   - `native` + `route: 'as-is'`: the legacy handler runs unchanged because it touches no project truth:
 *       `machine`   — app/machine state only (files, settings, skills, jobs, runs, the sample library, panels);
 *       `lifecycle` — opens or lists projects (S2 forks the open path on the project kind);
 *       `store-read`— a read S3 already serves from the document (`sas_inspect_project`).
 *       `engine-session` — the engine's own session state, served by the core in C++'s shapes (S-651: the clip
 *                         launcher's flags; S-653: the master monitor chain).
 *       `panel-host` — S-639 B6: a panel's plugin skill (`plugin:<id>:<skill>`, CORE_SERVED_PLUGIN_SKILLS); its handler
 *                     runs as it is, but with a core-routed host (services/core-skill-host.ts: every host call takes the
 *                     panel door, `pluginHost:invoke`'s core handlers and write gate), never the direct PluginHostImpl.
 *   - `unsupported`: refused before any handler runs (`unsupported_in_core_project`), and hidden from the default
 *     listings on core projects; `tool_search` still lists it, marked unavailable. `family` says what the core (or a
 *     later slice) must serve first.
 *
 * With no core project open this ledger is never read: every tool runs exactly as before (the legacy pin).
 *
 * The guard (`src/main/__tests__/tool-core-classification.test.ts`) walks the tool sources and fails on a tool this
 * ledger does not name, on a name it does not know, and on a `core` route with no core handler (or the reverse).
 * Fail-closed besides: a name missing here (a plugin skill, a tool registered at runtime) is `unsupported`.
 */

import { STORE_RECORDING_TOOLS, storeRecordingLab } from '../services/store-recording-lab';
import { CORE_UI_COMMANDS, toolNameForCommand } from '../../shared/ui-commands/catalogue';

export type CoreUnsupportedFamily =
  | 'plugin-hosting' // what is left of it: the automation of a plug-in's own parameter
  | 'freeze-render' // what is left of it: the hand-off of a cloud mix to Ableton Live
  | 'arrangement' // what is left of it: the arranger cloud
  | 'decks' // deck controls the core does not serve: the clip launcher, scene loop markers (S-642 follow-ups)
  | 'recording' // recording/routing app adapters still pending
  | 'app-data' // chords, keys, lyrics, notes, goals, alt tracks, sound history (S6, C-8 homes)
  | 'generation' // composites that generate MIDI and load instruments (after B4 + S5)
  | 'samples' // sample/audio tracks and clips (audioClip.* routing, S5)
  | 'legacy-db' // the music DB as truth: SQL, checkpoints, reconcile, backups, .sas export
  | 'later'; // a served family whose core route is not built in S4 (listed in the S4 report)

export type CoreToolClass =
  | { core: 'native'; route: 'core' }
  | { core: 'native'; route: 'as-is'; why: 'machine' | 'lifecycle' | 'store-read' | 'engine-session' | 'panel-host' }
  | { core: 'unsupported'; family: CoreUnsupportedFamily; /** S-639 B7: the precise reason, where the family's words are not enough. */ note?: string };

export const CORE_FAMILY_REASON: Readonly<Record<CoreUnsupportedFamily, string>> = {
  'plugin-hosting': 'sweeping a parameter of an instrument or effect over a scene is not available yet',
  'freeze-render': 'sending a cloud mix to Ableton Live is not available yet; send the arrangement of the open project (arrangement_export with ableton) or a scene (ableton_export_scene)',
  arrangement: 'sending the arrangement to the cloud is not available yet; it is played, edited and exported here',
  decks: 'the clip launcher and scene loop markers are not served by the new engine yet',
  // S-871 P12 (D-714): the preview's words (src/shared/preview/preview-limitations.ts), lower-cased into the sentence
  recording: 'recording is coming in the next update (this preview cannot record audio or use the microphone yet)',
  'app-data': 'this project data has no home in the new project format yet',
  generation: 'generation needs instrument hosting, which the new engine does not serve yet',
  samples: 'sample and audio tracks are not routed to the new engine yet',
  'legacy-db': 'the music database holds no project truth for this project',
  later: 'not routed to the new engine yet',
};

const CORE: CoreToolClass = { core: 'native', route: 'core' };
const MACHINE: CoreToolClass = { core: 'native', route: 'as-is', why: 'machine' };
const LIFECYCLE: CoreToolClass = { core: 'native', route: 'as-is', why: 'lifecycle' };
const STORE_READ: CoreToolClass = { core: 'native', route: 'as-is', why: 'store-read' };
/** S-651: the engine's own session flags (no project truth, no DB): the clip launcher's, served by the core in C++'s shapes. */
const ENGINE_SESSION: CoreToolClass = { core: 'native', route: 'as-is', why: 'engine-session' };
const no = (family: CoreUnsupportedFamily): CoreToolClass => ({ core: 'unsupported', family });
const noNote = (family: CoreUnsupportedFamily, note: string): CoreToolClass => ({ core: 'unsupported', family, note });

/** P4a (S-871, D-682 "Refuse, point elsewhere"): the music DB is not the truth of a new-engine project. */
export const CORE_DB_QUERY_NOTE =
  'the music database holds no project truth for projects made with the new engine; read the project with project_document_read, the sas_inspect_* tools or project_intent_log instead';
/** S-871 P12 (D-673): the routing setup tools refused on core projects (the preview list's output-routing item). */
export const CORE_ROUTING_SETUP_NOTE =
  'this preview plays on outputs 1-2 of one output device; other output pairs, the stored routing setup and the buffer size cannot be changed yet';
/** P4a (S-871): a ghost track is drift between the music DB and the engine; a new-engine project has one truth. */
export const CORE_RECONCILE_NOTE =
  'out-of-sync (ghost) tracks cannot happen on projects made with the new engine: the project document is the only truth; read it with project_document_read';

function each(names: readonly string[], cls: CoreToolClass): Array<[string, CoreToolClass]> {
  return names.map((n) => [n, cls]);
}

/** Tools with a core handler (core/core-tool-handlers.ts `CORE_TOOL_HANDLERS` has exactly these). */
export const CORE_PLANNING_READ_TOOLS: ReadonlySet<string> = new Set(['sas_create_plan', 'sas_validate_plan', 'summarize_project']);

export const CORE_ROUTED_TOOLS: readonly string[] = [
  'recording_clear_input_clip_indicator',
  'input_set_latency',
  // Read-only recording routes; mutation/storage parity remains pending. S-903 (review MED-1): input monitoring and
  // the input level are refused in the preview (isPreviewRecordingTool), not routed: they would open the microphone
  // once a core gains an input HAL.
  'audio_list_input_devices',
  'audio_get_device_capabilities',

  ...CORE_PLANNING_READ_TOOLS,
  // S-871 P4b (D-499): the dependency inventory from the document (core-project-integrity-handlers.ts)
  'project_dependencies',
  // Trial 1 r3: the deck tools (core-deck-handlers.ts; loop-b is refused with DECK_B_RETIRED, D-674)
  'deck_play',
  'deck_stop',
  'deck_stop_all',
  // S-577 (D-475): selecting a scene on loop-a (core-deck-handlers.ts; a session change, no document write)
  'scene_activate',
  // S-600 (D-475): the loop length (the scene's on core) and a deck's BPM (the project tempo on core)
  'deck_set_loop_bars',
  'deck_set_bpm',
  // S-631 (D-497, D-499): an External's parameters by the legacy engine's names over the core's parameter wire (protocol 3.7;
  // core-plugin-param-handlers.ts); dsl_sweep (their automation) stays refused (D-436)
  'fx_list_params',
  'fx_set_param',
  'dsl_fx_set_param',
  // S-639 B1 (D-499): a track's effects by description, through the owning panel's routed host methods
  // (core-fx-tool-handlers.ts)
  'dsl_fx_remove',
  'dsl_fx_set_bypass',
  'dsl_load_fx_chain',
  'rack_apply_random_fx',
  // S-639 B2 (D-499): a track made by the panel its role names, an instrument, a pitched sampler (core-instrument-tool-handlers.ts)
  'dsl_track_create',
  'rack_set_instrument',
  'dsl_set_instrument_sampler',
  // S-639 B3 (D-499): a Surge XT preset by name or at random, through the owning panel (core-preset-tool-handlers.ts)
  'dsl_shuffle_preset',
  'dsl_set_preset',
  // S-657 (D-499): a track's sound history, the panel's own `track:<id>:soundHistory` through the S6 storage, and a
  // sound applied as the owning panel applies it (core-sound-history-handlers.ts)
  'dsl_sound_history',
  'dsl_sound_restore',
  'dsl_sound_favorite',
  'dsl_import_sound',
  'dsl_saved_sound_list',
  'dsl_saved_sound_save',
  'dsl_saved_sound_apply',
  'dsl_saved_sound_rename',
  'dsl_saved_sound_delete',
  // The words and settings of a panel's row (core/core-panel-group-handlers.ts)
  'panel_settings_get',
  'panel_settings_set',
  // S-642 (D-499): deck A's load, the global BPM, the transport tools and the deck reads (core-perf-deck-handlers.ts);
  // D-674 retired deck B's tools (RETIRED_TOOLS) and refuses loop-b on these with DECK_B_RETIRED
  'deck_load_scene',
  'deck_unload',
  'scene_queue',
  'deck_set_global_bpm',
  'dsl_play',
  'dsl_stop',
  'play_scene',
  'deck_set_mute',
  'deck_get_state',
  'sas_deck_snapshot',
  // scenes
  'scene_create',
  'scene_delete',
  'scene_rename',
  'scene_set_bars',
  'scene_set_time_signature',
  'scene_set_mute',
  'scene_get_all',
  'scene_get_tracks',
  'scene_get_bars',
  'scene_find_by_name',
  // inspect (sas_inspect_project is S3's store read)
  'sas_inspect_scene',
  'sas_inspect_track',
  'sas_inspect_project_summary',
  // tracks + mix
  'dsl_list_tracks',
  'track_list_unowned',
  'dsl_track_delete',
  'dsl_track_mute',
  'dsl_track_solo',
  'dsl_track_volume',
  'dsl_track_pan',
  'dsl_track_rename',
  'track_reorder',
  // tempo
  'dsl_set_tempo',
  'dsl_get_tempo_info',
  // MIDI
  'midi_read_notes',
  'midi_write_notes',
  // undo
  'user_undo',
  'user_redo',
  // S4's own (core only: hidden and refused on legacy projects)
  'project_document_read',
  'project_set_aside_list',
  'project_set_aside_restore',
  'project_intent_log',
  // P4a (S-871, D-679): the undo steps from intent.history
  'sas_history_list',
  'sas_inspect_history',
  // S-496 (S6): app-only data with a core home (ADR 0006 D23-D25, D28)
  'get_musical_context',
  'set_musical_context',
  'sas_project_notes_read',
  'sas_project_notes_write',
  // S-502 (S7): the song lyrics (the arrangement's side file; the arrangement read from the core)
  'lyrics_get',
  'lyrics_set_section',
  'lyrics_set_description',
  // S-502 r2: undo / redo of an existing arrangement (D12 batch ids through the core's arrangement client)
  'arrangement_undo',
  'arrangement_redo',
  // S-516 r2 (mgmt ruling, D-403): makes the arrangement (KI-7); S-522: then renders + registers its stems (D9)
  'arrangement_start',
  // S-522 (core parity-1 + parity-2): the arrangement transport, loops (any range since S-632), the export's mix
  // and panel stems, the test tone (30 s, KI-5), the device reads and the one output pair
  'arrangement_play',
  'arrangement_stop',
  'arrangement_status',
  'arrangement_seek',
  'arrangement_get_loop',
  'arrangement_set_loop',
  'arrangement_loop_instance',
  'arrangement_export',
  // S-593: "Hear without" (core-ui-parity-tools.ts, core-only), the core's arrangement.setHearWithout session switch
  'arrangement_set_hear_without',
  'arrangement_export_cancel',
  // The transitions between the arrangement's scenes (core/core-song-transitions.ts)
  'list_transition_pairs',
  'generate_transition_options',
  'select_transition',
  'remove_transition_option',
  // The song on the music site (core/core-song-publish.ts)
  'list_published_songs',
  'publish_song',
  'take_down_song',
  'update_song_glyphs',
  // The film of the song (core/core-song-visuals.ts): kept in a folder beside the project
  'song_visuals_get',
  'song_visuals_set_film',
  'song_visuals_update',
  'song_visuals_clear',
  'song_visuals_check_address',
  // S-636 (D-499): the arrangement edit tools on the core's arrangement (one handler body, core-shared-route.ts), the
  // scene level (the core's scene strip) and the cloud draft feedback / remix (the gateway only)
  'arrangement_get',
  'arrangement_set_pickup',
  'arrangement_insert_instance',
  'arrangement_move_instance',
  'arrangement_duplicate_instance',
  'arrangement_delete_instance',
  'arrangement_resize_instance',
  'arrangement_set_instance',
  'arrangement_move_row',
  'arrangement_set_layer',
  'arrangement_fade_section',
  'arrangement_place_treatment',
  'arrangement_remove_treatment',
  'arrangement_copy',
  'arrangement_paste',
  'arrangement_delete_region',
  'arrangement_duplicate',
  'arrangement_split',
  'arrangement_join',
  'arrangement_trim_clip',
  'arrangement_set_clip',
  'arrangement_assign_takes',
  'arrangement_set_track_mute',
  'arrangement_set_track_solo',
  'arrangement_restore_track',
  'arrangement_set_scene_gain',
  'arrangement_normalize_kick_levels', // "Match scene levels" (core-scene-match.ts)
  // S-704: the scene card's fader (scene:setLevel), the same core body as arrangement_set_scene_gain (the scene strip)
  'scene_set_level',
  'arranger_feedback',
  'arranger_remix',
  'audio_test_tone',
  'audio_list_devices',
  'audio_get_current_device',
  'audio_set_output_device',
  'track_set_output',
  // S-536: the plugin editor windows (the core's C++-parity editor wire; a window open writes nothing itself)
  'instrument_open_editor',
  'instrument_close_editor',
  'fx_open_editor',
  // S-572 (D-475: "EVERY UI feature should be able to be controlled via an API"): Save / Save As, a track's effects
  // and a panel bus's effects, through the buttons' own paths (core/core-api-gap-handlers.ts)
  'project_save',
  'project_save_as',
  // #233 item 10 follow-up: Export runs the core's project.export (a save point; core/core-api-gap-handlers.ts)
  'project_export',
  // S-614 (D-499 headless): the project's state and every banner state the UI shows, in the same words
  'project_get_status',
  'fx_list_plugins',
  'fx_add_plugin',
  'fx_remove_plugin',
  'fx_move_plugin',
  'fx_set_bypass',
  'dsl_bus_inspect',
  'dsl_bus_set_fx',
  // S-573 (D-475): the contract prompt's submit, a panel's add-track, the drum kit picker, scene_add_track and the bus
  // strip (fader, M, S, Duck, Motion), through the buttons' own paths (core/core-ui-parity-handlers.ts)
  'scene_generate_contract',
  'panel_create_track',
  'dsl_set_drum_kit',
  'scene_add_track',
  // S-649 (sas-engine-core ADR 0006 D34): scene.duplicate with its index, one track.move (core/core-scene-copy-handlers.ts)
  'scene_duplicate',
  'scene_move_track',
  // D-499: the panels' Copy button, through the owning panel's duplicateTrack (core/core-panel-duplicate-handler.ts)
  'panel_duplicate_track',
  // J2 (S-871): a track copied from another scene, v1's gate, one undo step (core/core-track-import-handlers.ts); the
  // panels' Import button (host importTrack) runs it
  'import_track_from_scene',
  // J7 (S-871): a Lyria texture saved machine-level with the document's musical context (core/core-texture-handlers.ts);
  // add_sample_track puts it in the song (the P3a import)
  'audio_texture_generate',
  // J3 (S-871): transition scenes (scene.setKind, the target's key and meter) and the Transition Designer's crossfades,
  // fades and their removal, one undo step each (core/core-transition-handlers.ts); J8: loop sources too
  'create_transition_scene',
  'transition_add_crossfade',
  'transition_add_fade',
  'transition_move',
  'transition_remove',
  // S-639 B4 (D-499): a one-shot ending at the scene end, through the loops panel (core/core-riser-handler.ts)
  'dsl_place_riser',
  // S-639 B4 (D-499): the scene gain-staged against one track: a core render, then ONE mix.setLevel batch (core/core-anchor-mix-handler.ts)
  'anchor_mix',
  // S-639 B5 (D-499): the MIDI transforms, their one handler body (lib/core-shared-route.ts; core/core-midi-transform.ts)
  'dsl_generate_midi',
  'dsl_generate_drums',
  'dsl_generate_fill',
  'generate_scene_midi_bulk',
  'add_instrument',
  'generate_track',
  'compose_contract',
  'compose_scene',
  'make_beat',
  'dsl_midi_stutter',
  'dsl_midi_reverse',
  'dsl_bus_volume',
  'dsl_bus_sidechain',
  'dsl_bus_motion',
  // S-639 B6 (D-499): the revisions as one core workflow job and one undo step (core/core-revise-handlers.ts), a
  // track's role through its panel's setTrackRole, a sample by description through the loops panel's add
  // (core/core-track-role-sample-handlers.ts)
  'revise_track',
  'revise_scene',
  // J4 (S-871, D-679): sas_apply_plan runs the steps through the registry as ONE undo step; checkpoint_undo rolls back
  // by undoing it, compensate_per_step stays refused in words (core/core-plan-apply-handler.ts)
  'sas_apply_plan',
  'dsl_track_set_role',
  'dsl_sample_add',
  // S-639 B7 (D-499): alt-track groups in the document (the typed altGroupId / altOrder pair; core/core-alt-track-handlers.ts), the take
  // pins on the core arrangement (core/core-lyrics-handlers.ts) and the collapsed-scene no-op
  'track_alternatives',
  'lyrics_pin_takes',
  // S-577 (D-475): the loops panel's add, the preview, the sample and audio track lists and deletes, and placing audio
  // on a panel's track, through the panels' own paths (core/core-sample-handlers.ts)
  'add_sample_track',
  // S-871 P3a (D-488, D-499): import_samples imports the files INTO THE PROJECT through the core's audio.import
  // (services/core-project-samples.ts). S-577 AMEND (D-452, D-488): every sample-LIBRARY writer stays refused in words
  // on core (the v1 sample library stays untouched until the migration): the library import and sync
  'import_samples',
  // J6 (S-871): the legacy scan and filter (machine-level), then the matches INTO THE PROJECT through the same
  // audio.import path (core/core-sample-handlers.ts); never the v1 library (D-488)
  'import_samples_by_criteria',
  // D-688 (Steve: "A 'remove sample' command (Recommended)"): an explicit remove of a project sample, refused while a
  // track or clip uses it; the blob is left to the core's GC (core/core-sample-handlers.ts)
  'remove_project_sample',
  'library_import_directory',
  'library_sync',
  'pack_download',
  'sample_preview',
  'sample_preview_stop',
  'sample_track_list',
  'audio_track_list',
  'sample_track_delete',
  'track_place_audio_clip',
  // S-578 (ADR 0006 amendment FZ1-FZ3): a track's freeze and unfreeze (core/core-freeze-handlers.ts); scene_freeze
  // is routed since S-638 (below)
  'track_freeze',
  'track_unfreeze',
  // S-592 (D-475): the Animate panel's tools, through the panel's own host calls (core/core-animate-handlers.ts: the
  // core's Motion, Ducker and volume lane). dsl_sweep (an external plugin's parameter automation) stays refused (D-436).
  'dsl_animate_list',
  'dsl_animate_add',
  'dsl_animate_update',
  'dsl_animate_remove',
  // S-638 (D-499 headless): the bounce, export, preview and scene-freeze tools on the core's scene.renderOnly, with the
  // The legacy engine tools' replies and files (core/core-export-handlers.ts, services/core-scene-export.ts)
  'export_audio',
  'export_track_audio',
  'export_midi_bundle',
  'scene_freeze',
  'sas_render_preview',
  'sas_audition',
  // S-637 (D-499): the audio-clip edits through the owning panel's host calls (core/core-clip-edit-handlers.ts), the
  // fit and the sample edit in a scratch scope (no library row, D-488/D-490), a sample track's update and an audio
  // track's delete as intents
  'track_audio_cues',
  'track_audio_offset',
  'track_audio_trim',
  'fit_sample_to_scene',
  'edit_sample',
  'sample_track_update',
  'audio_track_delete',
  // S-651: scene loop ranges, owned by the core (core-scene-loop-handlers.ts)
  'scene_get_loop_range',
  'scene_set_loop_range',
  // S-643 (ADR 0006 amendment S-643): the render cache (the core's records), the per-scene mastering config (Scene meta
  // `app.renderConfig`) and the measurements (D27 cache values) (core/core-render-handlers.ts)
  'render_get_status',
  'render_mark_stale',
  'render_cleanup_stale',
  'scene_get_render_config',
  'scene_set_render_config',
  'render_ensure',
  'sas_measure',
  'sas_verify_outcome',
  // S-652 (sas-engine-core ADR 0006 amendment D35): the goal ledger on the core's goals/ledger.jsonl, folded in memory;
  // each write one goals.append (core/core-goal-handlers.ts)
  'goal_create',
  'goal_update',
  'goal_list',
  'goal_show',
  'goal_activate',
  'goal_park',
  'goal_abandon',
  'goal_decide',
  'goal_briefing',
  'goal_current',
  'goal_rebuild',
  'memory_write',
  'memory_query',
  'memory_retire',
];

/** The core-routed tools that only read: they run on a read-only document too (every other one is refused up front). */
export const CORE_ROUTED_READS: ReadonlySet<string> = new Set([
  ...CORE_PLANNING_READ_TOOLS,
  'scene_get_all',
  'scene_get_tracks',
  'scene_get_bars',
  'scene_find_by_name',
  'sas_inspect_scene',
  'sas_inspect_track',
  'sas_inspect_project_summary',
  'dsl_list_tracks',
  'track_list_unowned',
  'dsl_get_tempo_info',
  'midi_read_notes',
  // S-631: a plugin's parameter list (a read of the live instance; it writes nothing)
  'fx_list_params',
  // S-642: the deck reads (the core's deck state; D-674: Deck B is retired)
  'deck_get_state',
  'sas_deck_snapshot',
  'project_document_read',
  'project_set_aside_list',
  'project_intent_log',
  'sas_history_list',
  'sas_inspect_history',
  'get_musical_context',
  'sas_project_notes_read',
  'lyrics_get',
  // S-572
  'fx_list_plugins',
  'dsl_bus_inspect',
  // S-577
  'sample_track_list',
  'audio_track_list',
  // S-592
  'dsl_animate_list',
  // S-637
  'track_audio_cues',
  // S-636 (a copy writes the session clipboard, never the document)
  'arrangement_get',
  'arrangement_copy',
  // S-643
  'render_get_status',
  'scene_get_render_config',
  // S-652: the goal ledger's reads (the fold)
  'goal_list',
  'goal_show',
  'goal_briefing',
  'goal_current',
  'memory_query',
]);

/**
 * S-522: the core-routed tools that never write the document (playback, the render job, the output pair): like the
 * reads, they run on a read-only document too. `arrangement_start` and `arrangement_export` are not here: they may
 * register stems into the package (a write).
 */
export const CORE_ROUTED_DOC_FREE: ReadonlySet<string> = new Set([
  // Clears a session meter latch, never project/package state; still a mutating tool.
  'recording_clear_input_clip_indicator',
  'input_set_latency',
  'sas_create_plan',
  'arrangement_play',
  'arrangement_stop',
  'arrangement_status',
  'arrangement_seek',
  'arrangement_get_loop',
  'arrangement_set_loop',
  'arrangement_loop_instance',
  'arrangement_set_hear_without',
  'arrangement_export_cancel',
  // Kept beside the project. Making one is not here: it may render the layers' stems into the package.
  'list_transition_pairs',
  'select_transition',
  'remove_transition_option',
  'list_published_songs',
  'take_down_song',
  'update_song_glyphs',
  'song_visuals_get',
  'song_visuals_set_film',
  'song_visuals_update',
  'song_visuals_clear',
  'song_visuals_check_address',
  'audio_test_tone',
  'audio_list_devices',
  'audio_get_current_device',
  'audio_set_output_device',
  'track_set_output',
  // S-572: Save and Save As reach the core on a read-only document too: it writes nothing there and answers why
  // (a Save As may be the way out once the core copies one out)
  'project_save',
  'project_save_as',
  // #233 item 10 follow-up: readers may export (ADR 0002 A5)
  'project_export',
  // S-614 (D-499): the status reads the session, so it answers on a read-only (or still loading) document too
  'project_get_status',
  // S-536 (mgmt legacy check S3): opening or closing a plugin window writes nothing (the panel's Edit works on a
  // read-only document too)
  'instrument_open_editor',
  'instrument_close_editor',
  'fx_open_editor',
  // S-577: the preview player plays a file; it writes nothing (a read-only document can be auditioned against too)
  'sample_preview',
  'sample_preview_stop',
  // S-638: a bounce, an export or a preview renders and writes a file OUTSIDE the package; the document is not written
  // (a read-only project can be exported). scene_freeze writes the document (freeze swaps), so it is not here.
  'export_audio',
  'export_track_audio',
  'export_midi_bundle',
  // S-643: the render cache and the measurements write the machine's render cache and D27 cache values, never the
  // document (a read-only project can be rendered and measured); scene_set_render_config writes meta, so it is not here
  'render_mark_stale',
  'render_cleanup_stale',
  'render_ensure',
  'sas_measure',
  'sas_verify_outcome',
  'sas_render_preview',
  'sas_audition',
  // S-637: the fit and the sample edit make scratch files (never the document, never the library)
  'fit_sample_to_scene',
  'edit_sample',
  // S-636: the cloud draft's feedback and remix write the gateway's draft, never the document
  'arranger_feedback',
  'arranger_remix',
]);

/** S4's new tools: they exist for core projects only (legacy listings and executions never see them). */
export const CORE_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'project_document_read',
  'project_set_aside_list',
  'project_set_aside_restore',
  'project_intent_log',
  // S-573: buttons of new-engine projects with no legacy tool of the same name (core-ui-parity-tools.ts)
  'scene_generate_contract',
  'panel_create_track',
  // S-577: placing audio on a panel's track (core-sample-tools.ts)
  'track_place_audio_clip',
  // D-688: removing a project sample (core-sample-tools.ts)
  'remove_project_sample',
  // S-593: the arranger's "Hear without" box (core-ui-parity-tools.ts)
  'arrangement_set_hear_without',
]);

const ENTRIES: Array<[string, CoreToolClass]> = [
  ...each(CORE_ROUTED_TOOLS, CORE),
  ...each(['sas_inspect_project'], STORE_READ),
  // S-651 (sas-engine-core ADR 0006 amendment S-651 CL1-CL3): the legacy handlers send only clipLauncher.setEnabled /
  // setQuantisation, which the core serves as process run state in C++'s shapes.
  ...each(['clip_launcher_set_enabled', 'clip_launcher_set_quantisation'], ENGINE_SESSION),
  // S-653 (sas-engine-core ADR 0005 amendment, mgmt's ruling Q5 on #49): the master monitor chain is the engine's run
  // state (never the project's), which the core hosts through its plugin host in C++'s masterMonitor.* shapes; the tools
  // persist it to the app's electron-store as on the legacy engine.
  ...each(['master_monitor_inspect', 'master_monitor_set_fx'], ENGINE_SESSION),
  // The click is the engine's run state (this computer's preference, never the project's)
  ...each(['metronome_get', 'metronome_set'], ENGINE_SESSION),
  // The engine itself: started again with the open project, or its first plug-in scan stopped
  ...each(['audio_engine_restart', 'plugin_scan_cancel'], ENGINE_SESSION),
  // S-533: the engine core's plugin host (its own state, served by the core; services/core-plugin-host.ts)
  ...each(['plugin_host_status', 'plugin_host_restart'], ENGINE_SESSION),
  // D-825: the hardware output device (the engine's run state and a machine setting, never the project's): the core
  // serves audio.listOutputDevices / audio.useDevice; the tools persist the pick to electron-store.
  ...each(['audio_list_output_devices', 'audio_use_output_device'], ENGINE_SESSION),
  // S-573 (D-475): project_create_new_engine is "New project (new engine)" (it makes a core package; with a core
  // project open it is the same lifecycle step as create_project)
  // S-704 (D-499): project_open forks a .sasproject to the core open; project_close closes the open core project
  // P4a (S-871, D-681): project_delete removes a library-list entry only on core (project-document-tools.ts)
  ...each(['list_projects', 'create_project', 'project_create_new_engine', 'project_switch', 'project_open', 'project_close', 'project_delete'], LIFECYCLE),
  ...each(
    [
      'tool_search',
      'fs_list_directory',
      'fs_read_file',
      'fs_search',
      'fs_write_file',
      'shell_exec',
      'settings_get',
      'settings_set',
      'logs_clear',
      'diagnostics_save_bundle',
      'skill_search',
      'skill_load',
      'get_job_status',
      'wait_for_job',
      'list_jobs',
      'cancel_job',
      'run_start',
      'run_end',
      'run_get',
      'run_list',
      'system_get_health',
      // #613: re-check Surge XT and refill the synth track pool (machine state, no project)
      'synth_engine_rescan',
      'logs_query',
      'pi_ai_export_conversation',
      // S-636: a cloud draft's status by its id (the gateway only; no project read)
      'arranger_get_draft',
      'ui_view_state',
      'ui_find',
      'ui_screenshot',
      'search_samples',
      'user_sample_scan',
      'user_sample_list',
      'user_sample_usage',
      'user_sample_backup',
      // A user's own packs are files under the app's data folder, with no database row; a project keeps its own copy
      // of every sound it uses, so none of these changes a project.
      'user_sample_import',
      'user_sample_restore',
      'user_sample_remove',
      'user_sample_put_back',
      'user_sample_purge_removed',
      'user_sample_disable_factory',
      'user_sample_enable_factory',
      'scan_audio_directory',
      'pack_list_available',
      'pack_get_status',
      'pack_cancel',
      'plugin_list',
      'plugin_enable',
      'plugin_disable',
      'plugin_get_skills',
      'plugin_remove',
      'plugin_install',
      'panel_reorder',
      'dsl_get_preset_categories',
      // S-639 B1: a random .RfxChain path from a folder of the machine (nothing of the project is read or written)
      'dsl_get_random_fx_chain',
      // S-639 B2: the machine's plugin scan, nothing of the project: list_instruments reads it; CheckSurgeXTLoadable
      // FORCES a rescan (scanPlugins {rescan: true}, a re-walk of the plugin folders), which is still machine-level
      'list_instruments',
      // #527 follow-up: the machine's scan, effects (the FX pickers' list); nothing of the project
      'list_effects',
      'CheckSurgeXTLoadable',
      // Built-in Simulacrum preset library and cross-project user preset preferences, nothing of the project
      'dsl_list_presets',
      'dsl_preset_prefs',
      // J1 (S-871): a file path in, sas-audio-tool out (features, or a processed WAV); no project, engine or DB is read
      // or written (tools/audio-analysis-tools.ts, tools/audio-bridge-tools.ts), so they run on core projects as they are
      'sas_analyze_audio',
      'process_audio',
      // J7 (S-871): a file in, four stems in a temp folder (the bundled splitter); no project is read or written
      'sas_split_stems',
      // S-871 P12: the preview list (static data, no project read)
      'app_preview_limitations',
      // S-903 (D-721): what the app's update check last saw (electron-store), no project read
      'app_update_status',
      // S-871 P4b: verifies the file it is given, read-only (a .sasproj archive, or a .sasproject folder through its
      // manifest); never the open project's truth, the DB or the engine
      'project_verify_backup',
      // The bundle for Ableton Live: read from the open document, written into Live's own folder; the project is not changed
      'ableton_export_scene',
      'ableton_export_project',
      'ableton_clear_exports',
    ],
    MACHINE
  ),
  ...each(
    ['dsl_sweep'],
    no('plugin-hosting')
  ),
  // J1 (S-871) named sas_split_stems; J7 made it a machine tool (above). J2 routed import_track_from_scene, J7
  // audio_texture_generate (CORE_ROUTED_TOOLS)
  ...each(
    [
      // A cloud mix; the local arrangement is sent by arrangement_export
      'arranger_export_ableton',
    ],
    no('freeze-render')
  ),
  ...each(
    [
      // The cloud sync / push / share / status (no sync or push pipeline on core projects yet) stay
      // refused; the rest of the row is routed (CORE_ROUTED_TOOLS)
      'arranger_push',
      'arranger_create_draft',
      'arranger_status',
    ],
    no('arrangement')
  ),
  ...each(
    [
      // S-642: the core serves no clip launcher (no clipLauncher.*), and its clock A does not play the session's
      // loop range (transport.setLoopRange is stored, never played): core follow-ups
    ],
    no('decks')
  ),
  ...each(
    [
      // Capture and the input's settings remain refused (D-714: the preview records nothing; device/meter reads are
      // routed above). isPreviewRecordingTool: refused with the preview's words whether or not a project is open.
      'recording_start',
      'recording_stop',
      // S-866 A1+A2: the recording store's tools; served on a core project under the store-recording lab switch only
      // (store-recording-lab.ts, classifyToolForCore below)
      'recording_attach',
      'recording_store_status',
      'recording_sessions',
      'recording_tracks',
      'recording_session_retire',
      'recording_audio_delete',
      'recording_store_resolve',
      'input_set_gain',
      'audio_set_input_device',
      'audio_set_input_gain',
      // S-903 (review MED-1): input metering opens the microphone, so it is refused too (with the same words)
      'input_monitoring_start',
      'input_monitoring_stop',
      'recording_get_input_level',
    ],
    no('recording')
  ),
  // S-871 P12 (D-673): the stored routing setup and the buffer size stay refused on core projects, in their own words
  ...each(
    ['audio_get_routing_config', 'audio_set_buffer_size', 'audio_apply_routing_config', 'audio_use_system_default_device'],
    noNote('recording', CORE_ROUTING_SETUP_NOTE)
  ),
  // S-639 B6: dsl_sample_add is routed (CORE_ROUTED_TOOLS); J6 (S-871): import_samples_by_criteria too, into the project
  // P4a (S-871): sas_history_list / sas_inspect_history are routed (intent.history, CORE_ROUTED_TOOLS); project_delete
  // is lifecycle (D-681: a core project leaves the library list only). The rest refuse with a pointer (D-679, D-682).
  ...each(['db_query', 'db_describe_schema'], noNote('legacy-db', CORE_DB_QUERY_NOTE)),
  ...each(['sas_reconcile_scan', 'sas_reconcile_surface'], noNote('legacy-db', CORE_RECONCILE_NOTE)),
  // S-871 P4b: project_verify_backup is `machine` (above) and project_dependencies is routed (CORE_ROUTED_TOOLS);
  // #233 item 10 follow-up: project_export is routed too (the core's project.export).
];

const CHECKPOINT_TOOLS_RETIRED =
  'named checkpoints are not available; a project has one undo history: user_undo and user_redo step it, sas_history_list shows it';

/**
 * D-674 (Steve: "performance-stack tools and Deck B are formally retired: remove tools + code with this recorded
 * decision (supersedes D-503 'Deck B: no work')"): the agent tools removed with Deck B (the performance deck) and the
 * performance stack. None is registered and none is classified above; the guard
 * (`src/main/__tests__/tool-core-classification.test.ts`) fails if one comes back. A name here is not a tool: an
 * agent calling it gets TOOL_RETIRED with the reason given here (`retiredToolReason`). The deck tools that remain refuse `loop-b` with
 * `DECK_B_RETIRED` (lib/deck-b-retired.ts). D-686 (Steve: "Retire both (Recommended)") retired the MatterGraph spike's
 * three tools the same way.
 */
export const RETIRED_TOOLS: Readonly<Record<string, string>> = {
  performance_stack_get: 'the performance stack (the retired PerformanceStack UI\'s node list) is retired',
  performance_stack_add_node: 'the performance stack (the retired PerformanceStack UI\'s node list) is retired',
  performance_stack_remove_node: 'the performance stack (the retired PerformanceStack UI\'s node list) is retired',
  performance_stack_update_node: 'the performance stack (the retired PerformanceStack UI\'s node list) is retired',
  deck_queue_scene: 'Deck B (the performance deck) is retired; its loop queue went with it',
  deck_clear_queue: 'Deck B (the performance deck) is retired; its loop queue went with it',
  deck_get_queue: 'Deck B (the performance deck) is retired; its loop queue went with it',
  deck_set_volume: 'Deck B (the performance deck) is retired; this was its deck-wide trim (a scene\'s level is scene_set_level)',
  render_to_performance: 'Deck B (the performance deck) is retired; this rendered a scene and played it on loop-b (play_scene plays on loop-a)',
  // D-686 (Steve: "Retire both (Recommended)"): the MatterGraph spike (the matter engine is dormant, its own repo stays)
  mattergraph_render_track: 'MatterGraph (the dormant modal sound engine spike) is retired; this rendered a track\'s MIDI through it',
  mattergraph_list_skins: 'MatterGraph (the dormant modal sound engine spike) is retired; this listed its SoundSkins',
  mattergraph_save_skin: 'MatterGraph (the dormant modal sound engine spike) is retired; this saved one of its SoundSkins',
  // S-591C (part C): the legacy arranger cloud sync tools, removed with the sync service
  arrangement_sync_status: 'the legacy arranger cloud sync is removed; Arranger cloud is not available in this preview',
  arrangement_sync: 'the legacy arranger cloud sync is removed; Arranger cloud is not available in this preview',
  arrangement_import_proposal: 'the legacy arranger cloud sync is removed; Arranger cloud is not available in this preview',
  arrangement_share: 'the legacy arranger cloud sync is removed; Arranger cloud is not available in this preview',
  // Named checkpoints: a project has one undo history, and named restore points may come later
  sas_history_checkpoint: CHECKPOINT_TOOLS_RETIRED,
  sas_history_undo: CHECKPOINT_TOOLS_RETIRED,
  sas_history_prune: CHECKPOINT_TOOLS_RETIRED,
  sas_history_delete: CHECKPOINT_TOOLS_RETIRED,
  scene_set_collapsed: 'it changed nothing and stored nothing: a scene has no folded state in the project',
};

/** Why a tool was retired, in words for an agent: the reason above without its decision number. */
export function retiredToolReason(name: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(RETIRED_TOOLS, name)) return undefined;
  return RETIRED_TOOLS[name].replace(/^[A-Z]-\w+: /, '');
}

/** The ledger (name → class). Built once; a duplicate name throws at load (the guard test loads it). */
export const TOOL_CORE_CLASSIFICATION: ReadonlyMap<string, CoreToolClass> = ((): Map<string, CoreToolClass> => {
  const m = new Map<string, CoreToolClass>();
  for (const [name, cls] of ENTRIES) {
    if (m.has(name)) throw new Error(`[tool-core-classification] ${name} is classified twice`);
    m.set(name, cls);
  }
  return m;
})();

const RUNTIME_UNCLASSIFIED: CoreToolClass = no('later');

/**
 * D-505 (D-499 headless): the generated `ui_*` command tools that change only the view and the scene selection
 * (catalogue `effect: null`, `undo: view-only`: panel open / close, the arranger's show / hide, and ui_track_reveal,
 * which can switch the scene as a user's click does, audible on deck A): the renderer performs them on either engine. They are not in the
 * static ledger (ui-command-tools.ts builds them from the shared catalogue).
 */
const VIEW_ONLY_UI_TOOLS: ReadonlySet<string> = new Set(
  CORE_UI_COMMANDS.filter((d) => d.agent && d.effect === null && d.undo.kind === 'view-only').map((d) => toolNameForCommand(d.id))
);

/**
 * S-665 (D-499 headless parity): the generated `ui_*` command tools that DO have an effect, with the main-side path
 * their component's own handler ends in (renderer/commands/core-commands.ts → the target's handler → an IPC channel
 * or a panel host method). Each path is served on core projects (the guard test checks every channel against the
 * IPC write gate's core-aware set and every host method against the host-method ledger), so the tool runs there as
 * it is: the renderer performs the click and the click takes the same path a person's click takes.
 *   - `ipc`: the gated IPC channels the handler sends (`coreIpcRefusal` is null for each on a core project);
 *   - `host`: the panel host methods the row's control calls (`classifyHostMethodForCore` is not `unsupported`);
 *   - `dom`: the command only drives the panel's DOM (typing into its prompt): no main-side path.
 * Deck B (`deckId: 'loop-b'`, D-503): the renderer registers no `deck:loop-b` target, so it answers
 * target_unavailable on either engine; only loop-a's paths are listed.
 */
export const UI_COMMAND_CORE_PATHS: Readonly<Record<string, { ipc?: readonly string[]; host?: readonly string[]; dom?: true; via: string }>> = {
  // Compose's scene click: LoopWorkstation.handleSceneSwitch → DeckContext.setDeckScene + the project's active scene
  ui_scene_select: { ipc: ['deck:setActiveScene', 'project-binding:switch-active-scene'], via: 'handleSceneSwitch (core-deck-play / core-scene-ipc)' },
  // Compose's + button: LoopWorkstation.handleSceneCreate → projectBinding.createScene
  ui_scene_create: { ipc: ['project-binding:create-scene'], via: 'handleSceneCreate (core-scene-ipc coreCreateScene)' },
  // The SDK row's controls → the owning panel's host methods (core-host-methods)
  ui_track_fader_set: { host: ['setTrackVolume'], via: 'the row fader (setTrackVolume)' },
  ui_track_mute: { host: ['setTrackMute'], via: 'the row Mute (setTrackMute)' },
  ui_track_solo: { host: ['setTrackSolo'], via: 'the row Solo (setTrackSolo)' },
  ui_panel_prompt_type: { dom: true, via: 'the panel prompt field (DOM only)' },
  // Create: the panel's own pipeline (its LLM call, then the clip write)
  ui_panel_generate_click: { host: ['generateWithLLM', 'writeMidiClip'], via: "the panel's Create (generateWithLLM, writeMidiClip)" },
  // The deck's Play button: LoopWorkstation.handlePlayPause → DeckContext.playDeck / stopDeck (core-deck-play)
  ui_deck_play: { ipc: ['deck:play'], via: 'handlePlayPause (core-deck-play)' },
  ui_deck_stop: { ipc: ['deck:stop'], via: 'handlePlayPause (core-deck-play)' },
  ui_scene_play_toggle: { ipc: ['deck:setActiveScene', 'project-binding:switch-active-scene', 'deck:play', 'deck:stop'], via: 'handleSceneSwitch + handlePlayPause' },
  // The arrangement row's Play/Stop: useArrangementEditor.play / stop → arrangement:play / stop (core-arrangement-ipc)
  ui_arrangement_play: { ipc: ['arrangement:play'], via: 'the arrangement row Play (core-arrangement-ipc)' },
  ui_arrangement_stop: { ipc: ['arrangement:stop'], via: 'the arrangement row Stop (core-arrangement-ipc)' },
  ui_arrangement_toggle: { ipc: ['arrangement:play', 'arrangement:stop'], via: 'the arrangement row Play/Stop' },
  ui_transport_toggle: { ipc: ['arrangement:play', 'arrangement:stop', 'deck:play', 'deck:stop'], via: 'Space: the active row (arrangement or scene deck)' },
};

/**
 * S-639 B6 (D-499 headless parity): the panel skills served on core projects. Each calls only host methods the core
 * serves (plugin-host-core-classification.ts `route` / `as-is`) through the core skill host. Not here, so refused:
 * every other skill (fail-closed).
 */
export const CORE_SERVED_PLUGIN_SKILLS: ReadonlySet<string> = new Set([
  'plugin:@signalsandsorcery/drum-generator:generate_drums',
  'plugin:@signalsandsorcery/drum-generator:shuffle_drum_sample',
  // S-740 (mgmt's Q6 ruling on #73): served since S-726. The fills are alt-group units: the core rotates them live and
  // every render bakes one of them; the panel's groupTrackAlternatives / removeTrackAlternative are served on core.
  'plugin:@signalsandsorcery/drum-generator:drum_fills',
  'plugin:@signalsandsorcery/instrument-generator:generate_instrument',
  'plugin:@signalsandsorcery/instrument-generator:shuffle_instrument',
  // J-t2v (S-871, D-499): Text2Voice's Sing (plugin-skill-text2voice.ts). Every host method its pipeline calls is served
  // on core (renderVocalLine since J9, writeAudioClip, the plugin's tracks and scene data, generateWithLLMTools; proof:
  // services/__tests__/plugin-skill-text2voice.test.ts)
  'plugin:@signalsandsorcery/text2voice-generator:render_vocal_line',
  // J7 (S-871): the stems texture (createTrack, generateAudioTexture, writeAudioClip, setTrackVolume, setCuePoints and
  // the rollback's deleteTrack, all served on core; proof: services/__tests__/core-stems.j7.test.ts)
  'plugin:@signalsandsorcery/stems:generate_texture',
]);

/**
 * S-639 B7 (mgmt ruling under D-403, parity first: no audible difference): skills refused on core with their own words.
 * Empty since S-740: drum_fills, the one entry, is served (CORE_SERVED_PLUGIN_SKILLS), and CORE_ALT_ROTATION_REASON is
 * retired (mgmt's Q6 ruling on #73).
 */
export const CORE_REFUSED_PLUGIN_SKILLS: Readonly<Record<string, CoreToolClass>> = {};

/**
 * S-871 P12 (D-714, D-499): whether `name` is refused as recording in the preview. These tools refuse with the same
 * typed answer whether or not a project is open: the engine is the core, which records nothing yet.
 */
/** S-866 A1+A2: a recording-store tool the lab switch routes to its core handler (on a core project). */
export function storeRecordingToolRouted(name: string): boolean {
  return storeRecordingLab() && STORE_RECORDING_TOOLS.includes(name);
}

export function isPreviewRecordingTool(name: string): boolean {
  const cls = TOOL_CORE_CLASSIFICATION.get(name);
  return cls !== undefined && cls.core === 'unsupported' && cls.family === 'recording' && cls.note === undefined;
}

/** The words of an unsupported class: its own note, else its family's. */
export function coreClassReason(cls: Extract<CoreToolClass, { core: 'unsupported' }>): string {
  return cls.note ?? CORE_FAMILY_REASON[cls.family];
}

const PANEL_HOST: CoreToolClass = { core: 'native', route: 'as-is', why: 'panel-host' };

/** A tool's class on core projects; fail-closed: a name the ledger does not hold (a plugin skill) is unsupported. */
export function classifyToolForCore(name: string): CoreToolClass {
  if (storeRecordingToolRouted(name)) return CORE;
  if (name.startsWith('plugin:')) return CORE_SERVED_PLUGIN_SKILLS.has(name) ? PANEL_HOST : CORE_REFUSED_PLUGIN_SKILLS[name] ?? no('plugin-hosting');
  const known = TOOL_CORE_CLASSIFICATION.get(name);
  if (known) return known;
  return VIEW_ONLY_UI_TOOLS.has(name) || Object.prototype.hasOwnProperty.call(UI_COMMAND_CORE_PATHS, name) ? MACHINE : RUNTIME_UNCLASSIFIED;
}

/** Why a tool is unavailable on a core project, or null when it runs there. */
export function coreUnavailableReason(name: string): string | null {
  const cls = classifyToolForCore(name);
  return cls.core === 'unsupported' ? coreClassReason(cls) : null;
}
