// Feature census, LIVE checklist (S-591): the user-facing features, in run order, each as one headless tool call.
//
// A check: { id (stable: the compare key), feature (the group a person would name), tool, params (object or (ctx) =>
// object), needs (ctx keys an earlier check set), after(changes, ctx) (record ids for later checks), verify(changes) →
// null | why it is wrong, skip (string or (ctx) => string | null), refusalOk(result) (a refusal that is the designed
// answer here), timeoutMs / jobTimeoutMs }.
// Fixtures only: the project is made by the census, the audio is the synthetic sine / noise WAV live.mjs writes.
// Never add a call that needs an LLM, the cloud or the network: list it in SKIPPED_LLM_CLOUD instead.

const PANELS = ['drums', 'instruments', 'synths', 'bass', 'ensemble', 'arps', 'pads', 'loops'];
const trackOf = (panel) => `track_${panel}`;
/** The opt-in panels (src/plugins/index.ts defaultEnabled: false) by their manifest ids. */
const OPT_IN = [
  ['animate', '@signalsandsorcery/animate'],
  ['mix-assets', '@signalsandsorcery/mix-assets'],
  ['stems', '@signalsandsorcery/stems'],
  ['recorder', '@signalsandsorcery/recorder'],
  ['chat', '@signalsandsorcery/chat-panel'],
  ['text2voice', '@signalsandsorcery/text2voice-generator'],
  ['freesound', '@signalsandsorcery/freesound'],
];

/** A one-bar MIDI phrase for the instrument tracks (C major triad, quarter notes). */
const NOTES = [60, 64, 67, 72].map((pitch, i) => ({ pitch, startBeat: i, durationBeats: 1, velocity: 90 }));

export const CHECKS = [
  // --- App and settings (no project) --------------------------------------------------------------------------------
  { id: 'app.health', feature: 'App', tool: 'system_get_health' },
  { id: 'app.preview-limitations', feature: 'App', tool: 'app_preview_limitations', verify: (c) => (Array.isArray(c.items) && c.items.length > 0 ? null : 'no items') },
  { id: 'settings.read-all', feature: 'Settings', tool: 'settings_get' },
  { id: 'settings.read-key', feature: 'Settings', tool: 'settings_get', params: { key: 'appSettings' } },
  { id: 'plugins.list', feature: 'Panels', tool: 'plugin_list' },
  { id: 'plugin-host.status', feature: 'Plugin host', tool: 'plugin_host_status' },
  { id: 'jobs.list', feature: 'Jobs', tool: 'list_jobs' },
  { id: 'skills.search', feature: 'Agent', tool: 'skill_search', params: { query: 'drums' } },
  { id: 'tool-search', feature: 'Agent', tool: 'tool_search', params: { query: 'freeze' } },
  { id: 'effects.list', feature: 'FX', tool: 'list_effects', after: (c, ctx) => (ctx.effectId = c.effects?.[0]?.pluginId ?? null) },
  { id: 'instruments.list', feature: 'FX', tool: 'list_instruments' },
  { id: 'projects.list-empty', feature: 'Project', tool: 'list_projects' },

  // --- Project lifecycle ----------------------------------------------------------------------------------------------
  {
    id: 'project.new',
    feature: 'Project',
    tool: 'project_create_new_engine',
    params: { name: 'Census Fixture' },
    jobTimeoutMs: 240_000,
    after: (c, ctx) => {
      ctx.projectId = c.projectId;
      ctx.projectPath = c.path;
    },
    verify: (c) => (c.projectId ? null : 'no projectId'),
  },
  { id: 'project.status', feature: 'Project', tool: 'project_get_status', needs: ['projectId'] },
  { id: 'project.summary', feature: 'Project', tool: 'sas_inspect_project_summary', needs: ['projectId'] },
  { id: 'project.musical-context.set', feature: 'Project', tool: 'set_musical_context', needs: ['projectId'], params: { bpm: 120, key: 'C major' } },
  { id: 'project.musical-context.get', feature: 'Project', tool: 'get_musical_context', needs: ['projectId'] },
  { id: 'transport.tempo.set', feature: 'Transport', tool: 'dsl_set_tempo', needs: ['projectId'], params: { bpm: 118 } },
  { id: 'transport.tempo.get', feature: 'Transport', tool: 'dsl_get_tempo_info', needs: ['projectId'] },

  // --- Scenes -----------------------------------------------------------------------------------------------------
  {
    id: 'scene.list',
    feature: 'Scenes',
    tool: 'scene_get_all',
    needs: ['projectId'],
    after: (c, ctx) => (ctx.sceneA = c.scenes?.[0]?.id ?? null),
    verify: (c) => (Array.isArray(c.scenes) && c.scenes.length >= 1 ? null : 'no scene'),
  },
  { id: 'scene.create', feature: 'Scenes', tool: 'scene_create', needs: ['projectId'], params: { name: 'Census B', barLength: 4 }, after: (c, ctx) => (ctx.sceneB = c.sceneId) },
  { id: 'scene.rename', feature: 'Scenes', tool: 'scene_rename', needs: ['sceneB'], params: (ctx) => ({ sceneId: ctx.sceneB, newName: 'Census Drop' }) },
  { id: 'scene.set-bars', feature: 'Scenes', tool: 'scene_set_bars', needs: ['sceneB'], params: (ctx) => ({ sceneId: ctx.sceneB, barLength: 8 }) },
  { id: 'scene.set-time-signature', feature: 'Scenes', tool: 'scene_set_time_signature', needs: ['sceneB'], params: (ctx) => ({ sceneId: ctx.sceneB, timeSignature: '4/4' }) },
  { id: 'scene.find', feature: 'Scenes', tool: 'scene_find_by_name', needs: ['sceneB'], params: { name: 'Census Drop' } },
  { id: 'scene.activate-a', feature: 'Scenes', tool: 'scene_activate', needs: ['sceneA'], params: (ctx) => ({ sceneId: ctx.sceneA }) },

  // --- Tracks, one per default-on panel -----------------------------------------------------------------------------
  ...PANELS.map((panel) => ({
    id: `panel.${panel}.create-track`,
    feature: `Panel: ${panel}`,
    tool: 'panel_create_track',
    needs: ['sceneA'],
    params: { panel, name: `Census ${panel}` },
    after: (c, ctx) => (ctx[trackOf(panel)] = c.trackId),
    verify: (c) => (c.trackId ? null : 'no trackId'),
  })),
  // Opt-in panels: enabled through the plugin manager (local), then a track in the ones that make tracks without the cloud.
  ...OPT_IN.map(([key, pluginId]) => ({ id: `panel.${key}.enable`, feature: `Panel: ${key} (opt-in)`, tool: 'plugin_enable', needs: ['sceneA'], params: { pluginId } })),
  ...['stems', 'mix-assets'].map((key) => ({
    id: `panel.${key}.create-track`,
    feature: `Panel: ${key} (opt-in)`,
    tool: 'panel_create_track',
    needs: ['sceneA'],
    params: { panel: `@signalsandsorcery/${key}`, name: `Census ${key}` },
    verify: (c) => (c.trackId ? null : 'no trackId'),
  })),
  { id: 'panel.animate.list', feature: 'Panel: animate (opt-in)', tool: 'dsl_animate_list', needs: ['sceneA'] },
  { id: 'track.create-generic', feature: 'Tracks', tool: 'dsl_track_create', needs: ['sceneA'], params: { name: 'Census Lead', role: 'lead' }, after: (c, ctx) => (ctx.genericTrack = c.trackId ?? c.engineTrackId ?? null) },
  { id: 'track.list', feature: 'Tracks', tool: 'dsl_list_tracks', needs: ['sceneA'] },
  { id: 'scene.tracks', feature: 'Scenes', tool: 'scene_get_tracks', needs: ['sceneA'] },
  { id: 'track.rename', feature: 'Tracks', tool: 'dsl_track_rename', needs: [trackOf('synths')], params: (ctx) => ({ trackId: ctx[trackOf('synths')], name: 'Census Synth' }) },
  { id: 'track.set-role', feature: 'Tracks', tool: 'dsl_track_set_role', needs: [trackOf('synths')], params: (ctx) => ({ track: ctx[trackOf('synths')], role: 'lead' }) },
  { id: 'track.duplicate', feature: 'Tracks', tool: 'panel_duplicate_track', needs: [trackOf('drums')], params: (ctx) => ({ track: ctx[trackOf('drums')] }), after: (c, ctx) => (ctx.dupTrack = c.trackId) },
  { id: 'track.reorder', feature: 'Tracks', tool: 'track_reorder', needs: [trackOf('drums'), trackOf('bass')], params: (ctx) => ({ tracks: [ctx[trackOf('bass')], ctx[trackOf('drums')]] }) },
  { id: 'track.inspect', feature: 'Tracks', tool: 'sas_inspect_track', needs: [trackOf('bass')], params: (ctx) => ({ trackId: ctx[trackOf('bass')] }) },

  // --- MIDI ---------------------------------------------------------------------------------------------------------
  { id: 'midi.write', feature: 'MIDI', tool: 'midi_write_notes', needs: [trackOf('synths')], params: (ctx) => ({ track: ctx[trackOf('synths')], notes: NOTES, bars: 4 }) },
  { id: 'midi.write-bass', feature: 'MIDI', tool: 'midi_write_notes', needs: [trackOf('bass')], params: (ctx) => ({ track: ctx[trackOf('bass')], notes: NOTES.map((n) => ({ ...n, pitch: n.pitch - 24 })), bars: 4 }) },
  { id: 'midi.read', feature: 'MIDI', tool: 'midi_read_notes', needs: [trackOf('synths')], params: (ctx) => ({ track: ctx[trackOf('synths')] }), verify: (c) => (JSON.stringify(c).includes('"pitch"') ? null : 'no notes read back') },
  { id: 'midi.stutter', feature: 'MIDI', tool: 'dsl_midi_stutter', needs: [trackOf('synths')], params: (ctx) => ({ track: ctx[trackOf('synths')] }) },
  { id: 'midi.reverse', feature: 'MIDI', tool: 'dsl_midi_reverse', needs: [trackOf('synths')], params: (ctx) => ({ track: ctx[trackOf('synths')] }) },
  { id: 'midi.export-bundle', feature: 'Export', tool: 'export_midi_bundle', needs: [trackOf('synths')], params: (ctx) => ({ output: `${ctx.out}/census-midi.zip`, overwrite: true }) },

  // --- Audio clips (loops panel) ------------------------------------------------------------------------------------
  { id: 'audio.place-clip', feature: 'Panel: loops', tool: 'track_place_audio_clip', needs: [trackOf('loops')], params: (ctx) => ({ trackId: ctx[trackOf('loops')], filePath: ctx.fixtures.sine }) },
  // A placed clip has no raw source file (only stems / loops-panel / texture audio does): the designed answer is a refusal.
  { id: 'audio.trim-clip', feature: 'Audio tools', tool: 'track_audio_trim', needs: [trackOf('loops')], params: (ctx) => ({ track: ctx[trackOf('loops')], startSample: 4800, durationSamples: 48000 }), refusalOk: (r) => /no raw audio file/.test(`${r.error} ${r.message}`) },
  { id: 'audio.cues', feature: 'Audio tools', tool: 'track_audio_cues', needs: [trackOf('loops')], params: (ctx) => ({ track: ctx[trackOf('loops')] }) },

  // --- Mixer --------------------------------------------------------------------------------------------------------
  { id: 'mixer.track-volume', feature: 'Mixer', tool: 'dsl_track_volume', needs: [trackOf('bass')], params: (ctx) => ({ trackId: ctx[trackOf('bass')], volume: 0.6 }) },
  { id: 'mixer.track-pan', feature: 'Mixer', tool: 'dsl_track_pan', needs: [trackOf('bass')], params: (ctx) => ({ trackId: ctx[trackOf('bass')], pan: -0.25 }) },
  { id: 'mixer.track-mute', feature: 'Mixer', tool: 'dsl_track_mute', needs: [trackOf('pads')], params: (ctx) => ({ trackId: ctx[trackOf('pads')], mute: true }) },
  { id: 'mixer.track-unmute', feature: 'Mixer', tool: 'dsl_track_mute', needs: [trackOf('pads')], params: (ctx) => ({ trackId: ctx[trackOf('pads')], mute: false }) },
  { id: 'mixer.track-solo', feature: 'Mixer', tool: 'dsl_track_solo', needs: [trackOf('pads')], params: (ctx) => ({ trackId: ctx[trackOf('pads')], solo: true }) },
  { id: 'mixer.track-unsolo', feature: 'Mixer', tool: 'dsl_track_solo', needs: [trackOf('pads')], params: (ctx) => ({ trackId: ctx[trackOf('pads')], solo: false }) },
  { id: 'mixer.bus-inspect', feature: 'Mixer', tool: 'dsl_bus_inspect', needs: [trackOf('drums')], params: { panel: 'drums' } },
  { id: 'mixer.bus-volume', feature: 'Mixer', tool: 'dsl_bus_volume', needs: [trackOf('drums')], params: { panel: 'drums', volumeDb: -3 } },
  { id: 'mixer.scene-level', feature: 'Mixer', tool: 'scene_set_level', needs: ['sceneA'], params: (ctx) => ({ scene: ctx.sceneA, levelDb: -1 }) },
  { id: 'mixer.anchor-dry-run', feature: 'Mixer', tool: 'anchor_mix', needs: [trackOf('loops')], params: (ctx) => ({ targetPeakDb: -8, track: ctx[trackOf('loops')], dryRun: true }) },
  { id: 'mixer.master-inspect', feature: 'Mixer', tool: 'master_monitor_inspect', needs: ['projectId'] },

  // --- FX -----------------------------------------------------------------------------------------------------------
  { id: 'fx.list-on-track', feature: 'FX', tool: 'fx_list_plugins', needs: [trackOf('bass')], params: (ctx) => ({ track: ctx[trackOf('bass')] }) },
  {
    id: 'fx.add',
    feature: 'FX',
    tool: 'fx_add_plugin',
    needs: [trackOf('bass')],
    skip: (ctx) => (ctx.effectId ? null : 'no effect plugin scanned in the scratch profile (list_effects is empty)'),
    params: (ctx) => ({ track: ctx[trackOf('bass')], pluginId: ctx.effectId }),
    after: (c, ctx) => (ctx.fxIndex = c.pluginIndex ?? 0),
  },
  { id: 'fx.bypass', feature: 'FX', tool: 'dsl_fx_set_bypass', needs: [trackOf('bass'), 'fxIndex'], params: (ctx) => ({ track: ctx[trackOf('bass')], fx: String(ctx.fxIndex), bypassed: true }) },
  { id: 'fx.remove', feature: 'FX', tool: 'dsl_fx_remove', needs: [trackOf('bass'), 'fxIndex'], params: (ctx) => ({ track: ctx[trackOf('bass')], fx: String(ctx.fxIndex) }) },
  { id: 'fx.preset-categories', feature: 'FX', tool: 'dsl_get_preset_categories', needs: ['projectId'] },

  // --- Playback -----------------------------------------------------------------------------------------------------
  { id: 'deck.play', feature: 'Playback', tool: 'deck_play', needs: ['sceneA'], params: { deckId: 'loop-a' } },
  { id: 'deck.state', feature: 'Playback', tool: 'deck_get_state', needs: ['sceneA'], params: { deckId: 'loop-a' } },
  { id: 'deck.snapshot', feature: 'Playback', tool: 'sas_deck_snapshot', needs: ['sceneA'] },
  // The scene's own length (4 bars): a core scene with tracks refuses any other length (has_tracks), by design.
  { id: 'deck.set-loop-bars', feature: 'Playback', tool: 'deck_set_loop_bars', needs: ['sceneA'], params: { deck: 'loop-a', bars: 4 } },
  { id: 'deck.stop', feature: 'Playback', tool: 'deck_stop', needs: ['sceneA'], params: { deckId: 'loop-a' } },
  { id: 'deck.b-retired', feature: 'Playback', tool: 'deck_play', needs: ['sceneA'], params: { deckId: 'loop-b' }, refusalOk: (r) => /DECK_B_RETIRED|retired/i.test(`${r.error} ${r.message}`) },
  { id: 'transport.play', feature: 'Transport', tool: 'dsl_play', needs: ['sceneA'] },
  { id: 'transport.stop', feature: 'Transport', tool: 'dsl_stop', needs: ['sceneA'] },

  // --- Undo / redo --------------------------------------------------------------------------------------------------
  { id: 'history.undo', feature: 'Undo / redo', tool: 'user_undo', needs: ['projectId'] },
  { id: 'history.redo', feature: 'Undo / redo', tool: 'user_redo', needs: ['projectId'] },
  { id: 'history.list', feature: 'Undo / redo', tool: 'sas_history_list', needs: ['projectId'] },

  // --- Render, freeze, export ---------------------------------------------------------------------------------------
  { id: 'render.ensure', feature: 'Render', tool: 'render_ensure', needs: ['sceneA'], jobTimeoutMs: 240_000 },
  { id: 'render.preview', feature: 'Render', tool: 'sas_render_preview', needs: ['sceneA'], params: (ctx) => ({ sceneId: ctx.sceneA }), timeoutMs: 240_000 },
  { id: 'render.measure', feature: 'Render', tool: 'sas_measure', needs: ['sceneA'], timeoutMs: 240_000 },
  { id: 'export.scene-audio', feature: 'Export', tool: 'export_audio', needs: ['sceneA'], params: (ctx) => ({ output: `${ctx.out}/census-scene.wav`, overwrite: true }), timeoutMs: 240_000 },
  { id: 'export.track-audio', feature: 'Export', tool: 'export_track_audio', needs: [trackOf('synths')], params: (ctx) => ({ track: ctx[trackOf('synths')], output: `${ctx.out}/census-track.wav`, overwrite: true }), jobTimeoutMs: 240_000 },
  // The loops track (the sine clip) sounds without a third-party instrument, so its freeze renders real audio.
  { id: 'freeze.track', feature: 'Freeze', tool: 'track_freeze', needs: [trackOf('loops')], params: (ctx) => ({ track: ctx[trackOf('loops')] }), jobTimeoutMs: 240_000 },
  { id: 'freeze.unfreeze', feature: 'Freeze', tool: 'track_unfreeze', needs: [trackOf('loops')], params: (ctx) => ({ track: ctx[trackOf('loops')] }), jobTimeoutMs: 240_000 },
  // An instrument track with notes but no instrument loaded (no plugin is installed in the scratch profile).
  { id: 'freeze.silent-instrument', feature: 'Freeze', tool: 'track_freeze', needs: [trackOf('synths')], params: (ctx) => ({ track: ctx[trackOf('synths')] }), jobTimeoutMs: 240_000, refusalOk: (r) => /made no sound/.test(String(r.message)) },

  // --- Transitions --------------------------------------------------------------------------------------------------
  {
    id: 'transition.create',
    feature: 'Transitions',
    tool: 'create_transition_scene',
    needs: ['sceneA', 'sceneB'],
    params: (ctx) => ({ fromScene: ctx.sceneA, toScene: ctx.sceneB, barLength: 2 }),
    timeoutMs: 180_000,
    after: (c, ctx) => (ctx.transitionScene = c.sceneId),
  },
  { id: 'scene.activate-a-again', feature: 'Scenes', tool: 'scene_activate', needs: ['sceneA'], params: (ctx) => ({ sceneId: ctx.sceneA }) },
  { id: 'scene.duplicate', feature: 'Scenes', tool: 'scene_duplicate', needs: ['sceneA'], params: (ctx) => ({ sceneId: ctx.sceneA }), after: (c, ctx) => (ctx.sceneDup = c.newSceneDbId ?? c.newSceneId) },
  { id: 'scene.create-temp', feature: 'Scenes', tool: 'scene_create', needs: ['projectId'], params: { name: 'Census Temp' }, after: (c, ctx) => (ctx.sceneTemp = c.sceneId) },
  { id: 'scene.delete', feature: 'Scenes', tool: 'scene_delete', needs: ['sceneTemp'], params: (ctx) => ({ sceneId: ctx.sceneTemp }) },
  { id: 'scene.activate-a-after-delete', feature: 'Scenes', tool: 'scene_activate', needs: ['sceneA'], params: (ctx) => ({ sceneId: ctx.sceneA }) },

  // --- Arrangement --------------------------------------------------------------------------------------------------
  { id: 'arrangement.start', feature: 'Arrangement', tool: 'arrangement_start', needs: ['sceneA'], jobTimeoutMs: 300_000 },
  { id: 'arrangement.get', feature: 'Arrangement', tool: 'arrangement_get', needs: ['sceneA'] },
  { id: 'arrangement.insert', feature: 'Arrangement', tool: 'arrangement_insert_instance', needs: ['sceneB'], params: (ctx) => ({ sceneId: ctx.sceneB, label: 'Census insert' }) },
  { id: 'arrangement.undo', feature: 'Arrangement', tool: 'arrangement_undo', needs: ['sceneA'] },
  { id: 'arrangement.redo', feature: 'Arrangement', tool: 'arrangement_redo', needs: ['sceneA'] },
  { id: 'arrangement.play', feature: 'Arrangement', tool: 'arrangement_play', needs: ['sceneA'], timeoutMs: 180_000 },
  { id: 'arrangement.status', feature: 'Arrangement', tool: 'arrangement_status', needs: ['sceneA'] },
  // S-593: "Hear without" (the Match scene levels panel's box): the core's arrangement.setHearWithout session switch, while playing.
  { id: 'arrangement.hear-without-on', feature: 'Arrangement', tool: 'arrangement_set_hear_without', needs: ['sceneA'], params: { on: true }, verify: (c) => (c.hearWithout === true ? null : `hearWithout=${String(c.hearWithout)}`) },
  { id: 'arrangement.hear-without-off', feature: 'Arrangement', tool: 'arrangement_set_hear_without', needs: ['sceneA'], params: { on: false }, verify: (c) => (c.hearWithout === false ? null : `hearWithout=${String(c.hearWithout)}`) },
  { id: 'arrangement.stop', feature: 'Arrangement', tool: 'arrangement_stop', needs: ['sceneA'], params: { returnToStart: true } },
  { id: 'arrangement.export-mix', feature: 'Arrangement', tool: 'arrangement_export', needs: ['sceneA'], params: (ctx) => ({ outputs: ['mix'], path: `${ctx.out}/arrangement-export` }), jobTimeoutMs: 300_000 },

  // --- Audio tools (synthetic fixtures; consent auto-approved for the scratch run) ----------------------------------
  {
    id: 'audio.analyze',
    feature: 'Audio tools',
    tool: 'sas_analyze_audio',
    skip: (ctx) => (ctx.stagedBinaries.audioTool ? null : 'resources/audio-tool/<arch> (the analysis binary) is not staged in this tree (npm run build:native:tool)'),
    params: (ctx) => ({ path: ctx.fixtures.sine, analyses: ['bpm', 'key', 'loudness', 'onset'] }), verify: (c) => (c.features ? null : 'no features') },
  {
    id: 'audio.process-normalize-trim',
    feature: 'Audio tools',
    tool: 'process_audio',
    skip: (ctx) => (ctx.stagedBinaries.audioTool ? null : 'resources/audio-tool/<arch> is not staged in this tree (npm run build:native:tool)'),
    params: (ctx) => ({ inputPath: ctx.fixtures.noise, operations: [{ tool: 'normalize' }, { tool: 'gain', params: { db: -3 } }] }),
  },
  {
    id: 'audio.process-time-stretch',
    feature: 'Audio tools',
    tool: 'process_audio',
    skip: (ctx) => (ctx.stagedBinaries.audioTool ? null : 'resources/audio-tool/<arch> is not staged in this tree (npm run build:native:tool)'),
    params: (ctx) => ({ inputPath: ctx.fixtures.sine, operations: [{ tool: 'time-stretch', params: { source_bpm: 120, target_bpm: 150 } }] }),
  },
  {
    id: 'stems.split',
    feature: 'Stems',
    tool: 'sas_split_stems',
    skip: (ctx) => (ctx.stagedBinaries.stemSplitter ? null : 'resources/stem-splitter/<arch> is not staged in this tree (npm run build:native:stem-splitter)'),
    params: (ctx) => ({ path: ctx.fixtures.noise }),
    jobTimeoutMs: 600_000,
  },

  // --- Recording (dummy device; the preview list names the refusal while recording is off) --------------------------
  { id: 'recording.store-status', feature: 'Recording', tool: 'recording_store_status', needs: ['projectId'] },
  { id: 'recording.monitor-start', feature: 'Recording', tool: 'input_monitoring_start', needs: ['projectId'] },
  { id: 'recording.monitor-stop', feature: 'Recording', tool: 'input_monitoring_stop', needs: ['projectId'] },
  // The dummy device has no input: a clean "no input" refusal is the designed answer headless.
  { id: 'recording.start', feature: 'Recording', tool: 'recording_start', needs: ['projectId'], refusalOk: (r) => r.error === 'NO_INPUT_DEVICE' },
  { id: 'recording.stop', feature: 'Recording', tool: 'recording_stop', needs: ['projectId'] },
  { id: 'recording.sessions', feature: 'Recording', tool: 'recording_sessions', needs: ['projectId'] },

  // --- Notes, goals (local, no LLM) -------------------------------------------------------------------------------
  { id: 'notes.write', feature: 'Project notes', tool: 'sas_project_notes_write', needs: ['projectId'], params: { body: 'census fixture note' } },
  { id: 'notes.read', feature: 'Project notes', tool: 'sas_project_notes_read', needs: ['projectId'] },

  // --- Diagnostics (late: a fresh profile has no renderer log until the renderer has written one) -----------------
  { id: 'logs.query', feature: 'Diagnostics', tool: 'logs_query' },

  // --- Save, close, reopen ------------------------------------------------------------------------------------------
  { id: 'project.save', feature: 'Project', tool: 'project_save', needs: ['projectId'] },
  { id: 'project.save-as', feature: 'Project', tool: 'project_save_as', needs: ['projectId'], params: (ctx) => ({ outputPath: `${ctx.out}/census-copy.sas` }) },
  { id: 'projects.list', feature: 'Project', tool: 'list_projects', needs: ['projectId'] },
  { id: 'project.close', feature: 'Project', tool: 'project_close', needs: ['projectId'] },
  { id: 'project.open', feature: 'Project', tool: 'project_open', needs: ['projectPath'], params: (ctx) => ({ path: ctx.projectPath }), timeoutMs: 180_000 },
  { id: 'project.reopened-scenes', feature: 'Project', tool: 'scene_get_all', needs: ['projectPath'], verify: (c) => (Array.isArray(c.scenes) && c.scenes.length >= 2 ? null : `expected the saved scenes, got ${c.scenes?.length ?? 0}`) },
  { id: 'project.switch', feature: 'Project', tool: 'project_switch', needs: ['projectId'], params: (ctx) => ({ projectId: ctx.projectId }), timeoutMs: 180_000 },
];

/** Features that need an LLM, the cloud or the network: recorded, never run (the gateway points nowhere). */
export const SKIPPED_LLM_CLOUD = [
  ['llm.generate-track', 'Generation', 'generate_track'],
  ['llm.add-instrument', 'Generation', 'add_instrument'],
  ['llm.compose-scene', 'Generation', 'compose_scene'],
  ['llm.compose-contract', 'Generation', 'compose_contract'],
  ['llm.make-beat', 'Generation', 'make_beat'],
  ['llm.generate-midi', 'Generation', 'dsl_generate_midi'],
  ['llm.generate-scene-midi-bulk', 'Generation', 'generate_scene_midi_bulk'],
  ['llm.generate-fill', 'Generation', 'dsl_generate_fill'],
  ['llm.revise-track', 'Generation', 'revise_track'],
  ['llm.revise-scene', 'Generation', 'revise_scene'],
  ['llm.scene-contract', 'Generation', 'scene_generate_contract'],
  ['llm.create-plan', 'Agent', 'sas_create_plan'],
  // The fade / crossfade write a new layer in the transition scene through the LLM (a fresh profile answers "Please log in").
  ['llm.transition-fade', 'Transitions', 'transition_add_fade'],
  ['llm.transition-crossfade', 'Transitions', 'transition_add_crossfade'],
  ['cloud.audio-texture', 'Generation (Lyria)', 'audio_texture_generate'],
  ['cloud.arranger-push', 'Arranger cloud', 'arranger_push'],
  ['network.pack-download', 'Sample packs', 'pack_download'],
  ['network.app-update', 'App', 'app_update_status'],
  ['llm.panel-skill-drums', 'Panel: drums', 'plugin:@signalsandsorcery/drum-generator:generate_drums'],
  ['llm.panel-skill-instrument', 'Panel: instruments', 'plugin:@signalsandsorcery/instrument-generator:generate_instrument'],
  ['cloud.panel-skill-text2voice', 'Panel: text2voice', 'plugin:@signalsandsorcery/text2voice-generator:render_vocal_line'],
  ['cloud.panel-skill-stems-texture', 'Panel: stems', 'plugin:@signalsandsorcery/stems:generate_texture'],
  ['llm.chat-panel', 'Panel: chat', 'chat (in-app agent)'],
  ['network.freesound', 'Panel: freesound', 'freesound search (network)'],
].map(([id, feature, tool]) => ({ id, feature, tool, reason: 'needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere)' }));
