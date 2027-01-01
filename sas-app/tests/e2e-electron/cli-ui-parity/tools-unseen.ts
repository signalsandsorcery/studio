/**
 * The agent tools that change something, and which of them no test in this folder calls.
 *
 * A tool counts as seen when a test sees what it changes: the sound, the saved project, a file, or the page. The tool's
 * own answer does not count. (desktopActionEffects.test.ts is the same list for what the page itself can ask.)
 */

/** A spec elsewhere in tests/e2e-electron, the title of its test, and the tools whose effect that test sees. */
export const SEEN_ELSEWHERE: readonly (readonly [spec: string, title: string, tools: readonly string[]])[] = [
  ['user-presets', 'the tools save a track\'s sound by name and put it on a track of another project', [
    'dsl_saved_sound_apply', 'dsl_saved_sound_delete', 'dsl_saved_sound_rename', 'dsl_saved_sound_save',
  ]],
  ['simulacrum-default-local-lab', 'new tracks across panels load Simulacrum with 24 unsplit categories', [
    'dsl_preset_prefs',
  ]],
  ['core-lifecycle', 'close and reopen the package keeps the document', [
    'project_close', 'project_open',
  ]],
  ['core-lifecycle', 'freeze renders a stem with sound, and unfreeze removes it', [
    'dsl_set_instrument_sampler', 'track_freeze',
  ]],
  ['save-as-replace', 'replaces only a name the user confirmed, asks in the extension gap, and a tool call says replace itself', [
    'project_save_as',
  ]],
  ['metronome', 'the switch is kept when the app is quit and started again, on and off', [
    'metronome_set',
  ]],
  ['arranger-tools', 'a placed bar loop is heard, and taken away again', [
    'arrangement_place_treatment', 'arrangement_remove_treatment',
  ]],
  ['ableton-export', 'a scene, the whole project and the arrangement; what is muted is named and not sent', [
    'ableton_clear_exports', 'ableton_export_project', 'ableton_export_scene',
  ]],
  ['alternatives', 'a song plays the take chosen for a section, also after the project is opened again', [
    'arrangement_assign_takes',
  ]],
  ['edit-history', 'one press of a fade, a crossfade or an Animate slider is one Undo and one Redo, with everything it wrote', [
    'plugin_enable',
  ]],
  ['arranger-tools', 'the section and clip tools put each track where it is heard', [
    'arrangement_copy', 'arrangement_delete_instance', 'arrangement_delete_region', 'arrangement_duplicate',
    'arrangement_duplicate_instance', 'arrangement_insert_instance', 'arrangement_move_instance', 'arrangement_paste',
    'arrangement_redo', 'arrangement_resize_instance', 'arrangement_restore_track', 'arrangement_start',
    'arrangement_trim_clip', 'arrangement_undo',
  ]],
  ['arranger-tools', 'the layer, level, loop and transport tools are heard', [
    'arrangement_fade_section', 'arrangement_join', 'arrangement_loop_instance', 'arrangement_play',
    'arrangement_seek', 'arrangement_set_clip', 'arrangement_set_hear_without', 'arrangement_set_layer',
    'arrangement_set_loop', 'arrangement_set_scene_gain', 'arrangement_set_track_mute', 'arrangement_set_track_solo',
    'arrangement_split', 'arrangement_stop',
  ]],
  ['app-care', 'is another one and plays the same song', ['audio_engine_restart']],
  ['match-levels', 'the scenes are heard equally loud; Undo, Redo, a second press, and a press while it plays', ['arrangement_normalize_kick_levels']],
  ['app-care', 'the log is emptied, and the bundle for a fault report is one zip file', ['logs_clear', 'diagnostics_save_bundle']],
  ['panel-settings', 'the open panel shows what a tool has set, also after a reopen, and Undo takes it back', ['panel_settings_set']],
  ['transitions', 'a crossfade goes from one scene\'s loop to the other\'s, a fade out ends in silence, both are saved and undone', [
    'transition_add_crossfade', 'transition_add_fade', 'transition_move', 'transition_remove',
  ]],
  ['transitions', 'a riser ends where the scene ends, and is silent before it begins', ['dsl_place_riser']],
  ['track-sound-tools', 'level, pan, name, order, copy and role of a track, set by tools, are heard and kept', [
    'dsl_track_pan', 'dsl_track_rename', 'dsl_track_set_role', 'dsl_track_volume', 'panel_create_track',
    'panel_duplicate_track', 'track_reorder',
  ]],
  ['track-sound-tools', 'a part turned round and repeated by tools is heard where its notes went', [
    'dsl_midi_reverse', 'dsl_midi_stutter',
  ]],
  ['track-sound-tools', 'a bus and movement, set by tools, are heard and kept', [
    'dsl_animate_add', 'dsl_animate_remove', 'dsl_animate_update', 'dsl_bus_inspect', 'dsl_bus_motion',
    'dsl_bus_sidechain', 'dsl_bus_volume',
  ]],
  ['track-sound-tools', 'the panels stand in the order a tool gives them, also after a reload', [
    'panel_reorder',
  ]],
  ['track-sound-tools', 'audio on a track is moved, muted, joined by a second clip and deleted by tools, and heard so', [
    'sample_track_delete', 'sample_track_list', 'sample_track_update', 'track_audio_offset', 'track_place_audio_clip',
  ]],
  ['effect-tools', 'an effect on ${what} is added, turned down, bypassed, moved and removed by tools, heard and kept', [
    'fx_add_plugin', 'fx_move_plugin', 'fx_remove_plugin', 'fx_set_bypass', 'fx_set_param',
  ]],
  ['effect-tools', 'an effect named by its words is turned down, bypassed and removed, on a track and on a bus', [
    'dsl_bus_set_fx', 'dsl_fx_remove', 'dsl_fx_set_bypass', 'dsl_fx_set_param',
  ]],
  ['scene-tools', 'level, mute, loop range, length and name of a scene, set by tools, are heard and kept, and Undo and Redo go through them',
    ['scene_set_level', 'scene_set_mute', 'scene_set_loop_range', 'scene_set_bars', 'scene_rename', 'user_undo', 'user_redo']],
  ['scene-tools', 'a queued scene comes in at the end of the loop, without a gap', ['scene_queue']],
  ['scene-tools', 'a scene copied, a track moved to it, a scene deleted and brought back, and a meter, by tools: heard and kept',
    ['scene_duplicate', 'scene_move_track', 'scene_delete', 'scene_set_time_signature']],
  ['export-tools', 'the whole song is in the exported mix, scene after scene, and an export that is cancelled leaves no song behind',
    ['arrangement_export', 'arrangement_export_cancel']],
  ['export-tools', 'one track alone, and the notes of a scene, are in the files that the tools write', ['export_track_audio', 'export_midi_bundle']],
  ['freeze-scene', 'a frozen scene sounds the same, and is itself again when it is unfrozen', ['scene_freeze']],
  ['agent-tools', 'the buttons of the page, pressed by tools, do what they do under a finger', [
    'ui_deck_play', 'ui_deck_stop', 'ui_panel_prompt_type', 'ui_scene_create', 'ui_scene_play_toggle',
    'ui_scene_select', 'ui_track_fader_set', 'ui_track_mute', 'ui_track_solo', 'ui_transport_toggle',
  ]],
  ['agent-tools', 'the Arranger\'s Play and Stop, pressed by tools, are heard', [
    'ui_arrangement_play', 'ui_arrangement_stop', 'ui_arrangement_toggle',
  ]],
  ['agent-tools', 'a scene set to a level, a part taken into another scene, two parts that take turns, and a thaw, are heard and kept', [
    'anchor_mix', 'import_track_from_scene', 'scene_add_track', 'track_alternatives', 'track_unfreeze',
  ]],
  ['agent-tools', 'a sample is edited, fitted, added, trimmed, put on a drum track and deleted by tools: heard so', [
    'dsl_sample_add', 'dsl_set_drum_kit', 'edit_sample', 'fit_sample_to_scene', 'track_audio_trim',
  ]],
  ['agent-tools', 'projects made, saved, copied, checked and switched, notes and lyrics, by tools', [
    'create_project', 'lyrics_set_description', 'lyrics_set_section', 'project_create_new_engine', 'project_export',
    'project_save', 'project_switch', 'project_verify_backup', 'sas_project_notes_write',
  ]],
  ['set-aside-edits', 'a sound that was missing is there again: what needs it is brought back from the project menu, and one Undo takes it out', [
    'project_set_aside_restore',
  ]],
  ['library-tools', 'a folder of ${kind} becomes a library by tools, a track plays from it, and it is backed up, removed and brought back', [
    'plugin:@signalsandsorcery/drum-generator:shuffle_drum_sample', 'plugin:@signalsandsorcery/instrument-generator:shuffle_instrument', 'user_sample_backup', 'user_sample_import', 'user_sample_purge_removed', 'user_sample_put_back', 'user_sample_remove', 'user_sample_restore', 'user_sample_scan',
  ]],
  ['library-tools', 'of a folder of loops, those at a tempo come into the project; one that is used stays, and one that is not used can go', [
    'import_samples_by_criteria', 'remove_project_sample', 'scan_audio_directory',
  ]],
  // Refused by design until library import returns: the test sees the refusal, its words, and that nothing changed.
  ['library-tools', 'the import and the sync of the sample library are refused in words, and nothing is changed', ['library_import_directory', 'library_sync']],
  ['library-tools', 'a text is written, added to, found and read, and a program is run, by tools', [
    'fs_read_file', 'fs_search', 'fs_write_file', 'shell_exec',
  ]],
  ['sound-history-tools', 'a track takes the sound of another scene\'s, goes back to the one before, and keeps its marks after a reopen', [
    'dsl_import_sound', 'dsl_sound_favorite', 'dsl_sound_history', 'dsl_sound_restore',
  ]],
  ['render-tools', 'a scene is rendered at the level that was set, and its stale files are deleted', [
    'render_cleanup_stale', 'render_ensure', 'render_mark_stale', 'scene_set_render_config',
  ]],
  ['render-tools', 'what the measuring tools say is what the files and the scene are', [
    'project_dependencies', 'sas_analyze_audio', 'sas_deck_snapshot', 'sas_history_list', 'sas_measure', 'sas_verify_outcome',
  ]],
  ['own-samples', 'a folder is imported by hand, a track plays from it, and the song keeps the sound without it', [
    'sas_render_preview',
  ]],
  ['agent-memory', 'goals, decisions, memories and a run are kept after a restart', [
    'goal_abandon', 'goal_activate', 'goal_create', 'goal_decide', 'goal_park', 'goal_rebuild', 'goal_update', 'memory_retire', 'memory_write', 'run_end', 'run_start',
  ]],
  ['agent-memory', 'the log file stops and starts, and a panel goes and comes, by tools, and the page shows it', [
    'plugin_disable', 'plugin_list', 'settings_set',
  ]],
  ['recording-tools', 'the input is chosen and metered, a take is recorded, placed, heard and kept, and its recording is deleted', [
    'audio_set_input_device', 'input_monitoring_start', 'input_monitoring_stop', 'input_set_latency', 'recording_attach', 'recording_audio_delete', 'recording_session_retire', 'recording_start', 'recording_stop',
  ]],
  ['arranger-tools', 'pickup bars, linked and kept sections and their names, by tools: heard, or seen on the page', [
    'arrangement_set_instance', 'arrangement_set_pickup',
  ]],
  ['arranger-tools', 'where a layer\'s loop starts, and the order of the rows, by tools: heard, or seen on the page', ['arrangement_move_row']],
  ['everyday-tools', 'an audio track says where its sound lies, is deleted by a tool, and Undo brings it back', ['audio_track_delete', 'track_audio_cues']],
  ['everyday-tools', 'the test tone is heard at the level asked for, and stops', ['audio_test_tone']],
  ['everyday-tools', 'the input\'s clip light stays on after an overload until a tool clears it', ['recording_clear_input_clip_indicator']],
  ['everyday-tools', 'the drum pack that came with Studio is put aside, not deleted, and comes back', ['user_sample_disable_factory', 'user_sample_enable_factory']],
  ['everyday-tools', 'the chat of a project is exported, also after a reopen, and another project has its own', ['pi_ai_export_conversation']],
  ['everyday-tools', 'the words of a section choose the take that is heard there', ['lyrics_pin_takes']],
  ['hosted-tools', 'a sound chosen by name is the plug-in\'s own, comes back when it is chosen again, and a shuffle takes another; heard and saved', ['dsl_set_preset', 'dsl_shuffle_preset']],
  ['hosted-tools', 'the restarted plug-in host is another one, and the plug-in\'s track is heard again', ['plugin_host_restart']],
  ['everyday-tools', 'a file is taken down an octave by a tool, and the file it came from stays', ['process_audio']],
  ['everyday-tools', 'a plan made and carried out by tools is one step of Undo, and a plan that fails leaves nothing', ['sas_apply_plan', 'sas_create_plan']],
  ['generated-tools', 'the notes that come back are heard: written, revised, and for every empty track of the scene', ['dsl_generate_midi', 'generate_scene_midi_bulk', 'revise_track']],
  ['generated-tools', 'drums and a whole scene, revised, keep their sound and get the notes', ['dsl_generate_drums', 'revise_scene']],
  ['generated-tools', 'a description becomes a scene\'s key, chords and tempo, for a scene there is and for a new one, and the summary tells the song', [
    'compose_contract', 'scene_generate_contract', 'summarize_project',
  ]],
  ['generated-tools', 'drums, a fill and an instrument part are written with the sounds of a library, and heard', [
    'plugin:@signalsandsorcery/drum-generator:drum_fills', 'plugin:@signalsandsorcery/drum-generator:generate_drums', 'plugin:@signalsandsorcery/instrument-generator:generate_instrument',
  ]],
  ['hosted-tools', 'a part, a fill and a whole beat are made with sounds of the plug-in, and each is heard', ['dsl_generate_fill', 'generate_track', 'make_beat']],
  ['hosted-tools', 'the window of an instrument and of an effect is opened by tools, and the instrument\'s is closed again', ['fx_open_editor', 'instrument_close_editor', 'instrument_open_editor']],
  ['hosted-tools', 'Create in the synth panel, pressed by a tool, writes the part that is heard', ['ui_panel_generate_click']],
  ['song-transitions', 'those that are missing are made, are in the song file with the scenes cut clean, and stay after a reload; one not chosen or removed is not in it', [
    'generate_transition_options', 'remove_transition_option', 'select_transition',
  ]],
  ['effect-chain', 'a chain is found in the map, put on a track and heard; one for an effect that is not installed changes nothing', ['dsl_load_fx_chain']],
  ['song-publish', 'song-publish: the song arrives whole with its transition, keeps its link, belongs to its account, and is taken down', ['publish_song', 'take_down_song']],
  ['song-publish', 'song-publish: for everybody or by its link only; the link is copied and opened, and a song stays when one thinks again', ['update_song_glyphs']],
  ['recording-tools', 'a recording that waits is still there, whole, after its store was tidied by a tool and Studio was started again', ['recording_store_resolve']],
];

/** No test sees what these change. Whoever writes the test takes the name off the list in the same commit. */
export const UNSEEN: Readonly<Record<string, readonly string[]>> = {};
/** Lower it with every name that leaves UNSEEN. Raising it needs a reason that a reviewer accepts. */
export const UNSEEN_COUNT = 0;

/** Cannot be seen on a machine with no sound output, account or network of its own: what is missing, for each. */
export const TO_VALIDATE_LATER: Readonly<Record<string, string>> = {
  audio_set_output_device: 'a second real output, to hear the sound move there',
  audio_use_output_device: 'a second real output, to hear the sound move there',
  track_set_output: 'an output with more than two channels, to hear the track on its own pair',
  pack_download: 'the network: it fetches a pack',
  pack_cancel: 'the network: it stops a pack that is being fetched',
  plugin_install: 'the network: it fetches a panel from its repository',
  plugin_remove: 'the network: it removes a panel that plugin_install fetched',
  plugin_scan_cancel: 'a computer with many plug-ins: with four the first scan is over before a project is open (a unit test cancels a slow one)',
  synth_engine_rescan: 'an installer: it looks for the synth after it was installed while Studio runs',
  sas_split_stems: 'the network: the model that splits a file is fetched the first time',
  audio_texture_generate: 'an account: the sound comes from a paid service',
  arranger_feedback: 'an account: the Arranger service answers',
  arranger_remix: 'an account: the Arranger service answers',
};

