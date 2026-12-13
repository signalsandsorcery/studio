# Feature census (live) — 6351f9dd

Core: sas-core (b2542beab176-20261204T123420Z) · 2026-12-04T14:26:37.927Z · 43 s

| Status | Count |
|---|---|
| PASS | 191 |
| FAIL | 3 |
| REFUSED-AS-DESIGNED | 4 |
| SKIPPED-WITH-REASON | 28 |

| # | Feature | Check | Tool | Status | Detail |
|---|---|---|---|---|---|
| 1 | App | app.health | `system_get_health` | PASS |  |
| 2 | App | app.preview-limitations | `app_preview_limitations` | PASS |  |
| 3 | Settings | settings.read-all | `settings_get` | PASS |  |
| 4 | Settings | settings.read-key | `settings_get` | PASS |  |
| 5 | Panels | plugins.list | `plugin_list` | PASS |  |
| 6 | Plugin host | plugin-host.status | `plugin_host_status` | PASS |  |
| 7 | Jobs | jobs.list | `list_jobs` | PASS |  |
| 8 | Agent | skills.search | `skill_search` | PASS |  |
| 9 | Agent | tool-search | `tool_search` | PASS |  |
| 10 | FX | effects.list | `list_effects` | PASS |  |
| 11 | FX | instruments.list | `list_instruments` | PASS |  |
| 12 | Project | projects.list-empty | `list_projects` | PASS |  |
| 13 | Project | project.new | `project_create_new_engine` | PASS |  |
| 14 | Project | project.status | `project_get_status` | PASS |  |
| 15 | Project | project.summary | `sas_inspect_project_summary` | PASS |  |
| 16 | Project | project.musical-context.set | `set_musical_context` | PASS |  |
| 17 | Project | project.musical-context.get | `get_musical_context` | PASS |  |
| 18 | Transport | transport.tempo.set | `dsl_set_tempo` | PASS |  |
| 19 | Transport | transport.tempo.get | `dsl_get_tempo_info` | PASS |  |
| 20 | Scenes | scene.list | `scene_get_all` | PASS |  |
| 21 | Scenes | scene.create | `scene_create` | PASS |  |
| 22 | Scenes | scene.rename | `scene_rename` | PASS |  |
| 23 | Scenes | scene.set-bars | `scene_set_bars` | PASS |  |
| 24 | Scenes | scene.set-time-signature | `scene_set_time_signature` | PASS |  |
| 25 | Scenes | scene.find | `scene_find_by_name` | PASS |  |
| 26 | Scenes | scene.activate-a | `scene_activate` | PASS |  |
| 27 | Panel: drums | panel.drums.create-track | `panel_create_track` | PASS |  |
| 28 | Panel: instruments | panel.instruments.create-track | `panel_create_track` | PASS |  |
| 29 | Panel: synths | panel.synths.create-track | `panel_create_track` | PASS |  |
| 30 | Panel: bass | panel.bass.create-track | `panel_create_track` | PASS |  |
| 31 | Panel: ensemble | panel.ensemble.create-track | `panel_create_track` | PASS |  |
| 32 | Panel: arps | panel.arps.create-track | `panel_create_track` | PASS |  |
| 33 | Panel: pads | panel.pads.create-track | `panel_create_track` | PASS |  |
| 34 | Panel: loops | panel.loops.create-track | `panel_create_track` | PASS |  |
| 35 | Panel: animate (opt-in) | panel.animate.enable | `plugin_enable` | PASS |  |
| 36 | Panel: mix-assets (opt-in) | panel.mix-assets.enable | `plugin_enable` | PASS |  |
| 37 | Panel: stems (opt-in) | panel.stems.enable | `plugin_enable` | PASS |  |
| 38 | Panel: recorder (opt-in) | panel.recorder.enable | `plugin_enable` | PASS |  |
| 39 | Panel: chat (opt-in) | panel.chat.enable | `plugin_enable` | PASS |  |
| 40 | Panel: text2voice (opt-in) | panel.text2voice.enable | `plugin_enable` | PASS |  |
| 41 | Panel: freesound (opt-in) | panel.freesound.enable | `plugin_enable` | PASS |  |
| 42 | Panel: stems (opt-in) | panel.stems.create-track | `panel_create_track` | PASS |  |
| 43 | Panel: mix-assets (opt-in) | panel.mix-assets.create-track | `panel_create_track` | PASS |  |
| 44 | Panel: animate (opt-in) | panel.animate.list | `dsl_animate_list` | PASS |  |
| 45 | Tracks | track.create-generic | `dsl_track_create` | PASS |  |
| 46 | Tracks | track.list | `dsl_list_tracks` | PASS |  |
| 47 | Scenes | scene.tracks | `scene_get_tracks` | PASS |  |
| 48 | Tracks | track.rename | `dsl_track_rename` | PASS |  |
| 49 | Tracks | track.set-role | `dsl_track_set_role` | PASS |  |
| 50 | Tracks | track.duplicate | `panel_duplicate_track` | PASS |  |
| 51 | Tracks | track.reorder | `track_reorder` | PASS |  |
| 52 | Tracks | track.inspect | `sas_inspect_track` | PASS |  |
| 53 | MIDI | midi.write | `midi_write_notes` | PASS |  |
| 54 | MIDI | midi.write-bass | `midi_write_notes` | PASS |  |
| 55 | MIDI | midi.read | `midi_read_notes` | PASS |  |
| 56 | MIDI | midi.stutter | `dsl_midi_stutter` | PASS |  |
| 57 | MIDI | midi.reverse | `dsl_midi_reverse` | PASS |  |
| 58 | Export | midi.export-bundle | `export_midi_bundle` | PASS |  |
| 59 | Panel: loops | audio.place-clip | `track_place_audio_clip` | PASS |  |
| 60 | Audio tools | audio.trim-clip | `track_audio_trim` | REFUSED-AS-DESIGNED | Trim failed on "Census loops" |
| 61 | Audio tools | audio.cues | `track_audio_cues` | PASS |  |
| 62 | Mixer | mixer.track-volume | `dsl_track_volume` | PASS |  |
| 63 | Mixer | mixer.track-pan | `dsl_track_pan` | PASS |  |
| 64 | Mixer | mixer.track-mute | `dsl_track_mute` | PASS |  |
| 65 | Mixer | mixer.track-unmute | `dsl_track_mute` | PASS |  |
| 66 | Mixer | mixer.track-solo | `dsl_track_solo` | PASS |  |
| 67 | Mixer | mixer.track-unsolo | `dsl_track_solo` | PASS |  |
| 68 | Mixer | mixer.bus-inspect | `dsl_bus_inspect` | PASS |  |
| 69 | Mixer | mixer.bus-volume | `dsl_bus_volume` | PASS |  |
| 70 | Mixer | mixer.scene-level | `scene_set_level` | PASS |  |
| 71 | Mixer | mixer.anchor-dry-run | `anchor_mix` | PASS |  |
| 72 | Mixer | mixer.master-inspect | `master_monitor_inspect` | PASS |  |
| 73 | FX | fx.list-on-track | `fx_list_plugins` | PASS |  |
| 74 | FX | fx.add | `fx_add_plugin` | SKIPPED-WITH-REASON | no effect plugin scanned in the scratch profile (list_effects is empty) |
| 75 | FX | fx.bypass | `dsl_fx_set_bypass` | SKIPPED-WITH-REASON | needs fxIndex (an earlier check failed) |
| 76 | FX | fx.remove | `dsl_fx_remove` | SKIPPED-WITH-REASON | needs fxIndex (an earlier check failed) |
| 77 | FX | fx.preset-categories | `dsl_get_preset_categories` | PASS |  |
| 78 | Playback | deck.play | `deck_play` | PASS |  |
| 79 | Playback | deck.state | `deck_get_state` | PASS |  |
| 80 | Playback | deck.snapshot | `sas_deck_snapshot` | PASS |  |
| 81 | Playback | deck.stop | `deck_stop` | PASS |  |
| 82 | Playback | deck.b-retired | `deck_play` | REFUSED-AS-DESIGNED | Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport. |
| 83 | Transport | transport.play | `dsl_play` | PASS |  |
| 84 | Transport | transport.stop | `dsl_stop` | PASS |  |
| 85 | Undo / redo | history.undo | `user_undo` | PASS |  |
| 86 | Undo / redo | history.redo | `user_redo` | PASS |  |
| 87 | Undo / redo | history.list | `sas_history_list` | PASS |  |
| 88 | Render | render.ensure | `render_ensure` | PASS |  |
| 89 | Render | render.preview | `sas_render_preview` | PASS |  |
| 90 | Render | render.measure | `sas_measure` | PASS |  |
| 91 | Export | export.scene-audio | `export_audio` | PASS |  |
| 92 | Export | export.track-audio | `export_track_audio` | PASS |  |
| 93 | Freeze | freeze.track | `track_freeze` | PASS |  |
| 94 | Freeze | freeze.unfreeze | `track_unfreeze` | PASS |  |
| 95 | Freeze | freeze.silent-instrument | `track_freeze` | REFUSED-AS-DESIGNED | Failed to freeze "Census Synth": The instrument on "Census Synth" made no sound for its notes. Is an instrument or patch loaded? Nothing was frozen. |
| 96 | Transitions | transition.create | `create_transition_scene` | PASS |  |
| 97 | Scenes | scene.activate-a-again | `scene_activate` | PASS |  |
| 98 | Scenes | scene.duplicate | `scene_duplicate` | PASS |  |
| 99 | Scenes | scene.create-temp | `scene_create` | PASS |  |
| 100 | Scenes | scene.delete | `scene_delete` | PASS |  |
| 101 | Scenes | scene.activate-a-after-delete | `scene_activate` | PASS |  |
| 102 | Arrangement | arrangement.start | `arrangement_start` | PASS |  |
| 103 | Arrangement | arrangement.get | `arrangement_get` | PASS |  |
| 104 | Arrangement | arrangement.insert | `arrangement_insert_instance` | PASS |  |
| 105 | Arrangement | arrangement.undo | `arrangement_undo` | PASS |  |
| 106 | Arrangement | arrangement.redo | `arrangement_redo` | PASS |  |
| 107 | Arrangement | arrangement.play | `arrangement_play` | PASS |  |
| 108 | Arrangement | arrangement.status | `arrangement_status` | PASS |  |
| 109 | Arrangement | arrangement.hear-without-on | `arrangement_set_hear_without` | PASS |  |
| 110 | Arrangement | arrangement.hear-without-off | `arrangement_set_hear_without` | PASS |  |
| 111 | Arrangement | arrangement.stop | `arrangement_stop` | PASS |  |
| 112 | Arrangement | arrangement.export-mix | `arrangement_export` | PASS |  |
| 113 | Audio tools | audio.analyze | `sas_analyze_audio` | PASS |  |
| 114 | Audio tools | audio.process-normalize-trim | `process_audio` | PASS |  |
| 115 | Audio tools | audio.process-time-stretch | `process_audio` | PASS |  |
| 116 | Stems | stems.split | `sas_split_stems` | SKIPPED-WITH-REASON | resources/stem-splitter/<arch> is not staged in this tree (npm run build:native:stem-splitter) |
| 117 | Recording | recording.store-status | `recording_store_status` | FAIL | METHOD_NOT_FOUND Method not found: recStore.status |
| 118 | Recording | recording.monitor-start | `input_monitoring_start` | FAIL | NO_INPUT_DEVICE No audio input was found, so recording can’t start. Connect a microphone or audio interface, then choose it in Settings → Audio. If macOS asked whether Signals & Sorcery may use the microphone, allow |
| 119 | Recording | recording.monitor-stop | `input_monitoring_stop` | PASS |  |
| 120 | Recording | recording.start | `recording_start` | REFUSED-AS-DESIGNED | No audio input was found, so recording can’t start. Connect a microphone or audio interface, then choose it in Settings → Audio. If macOS asked whether Signals  |
| 121 | Recording | recording.stop | `recording_stop` | PASS |  |
| 122 | Recording | recording.sessions | `recording_sessions` | FAIL | METHOD_NOT_FOUND Method not found: recStore.inventory |
| 123 | Project notes | notes.write | `sas_project_notes_write` | PASS |  |
| 124 | Project notes | notes.read | `sas_project_notes_read` | PASS |  |
| 125 | Diagnostics | logs.query | `logs_query` | PASS |  |
| 126 | Project | project.save | `project_save` | PASS |  |
| 127 | Project | project.save-as | `project_save_as` | PASS |  |
| 128 | Project | projects.list | `list_projects` | PASS |  |
| 129 | Project | project.close | `project_close` | PASS |  |
| 130 | Project | project.open | `project_open` | PASS |  |
| 131 | Project | project.reopened-scenes | `scene_get_all` | PASS |  |
| 132 | Project | project.switch | `project_switch` | PASS |  |
| 133 | Generation | llm.generate-track | `generate_track` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 134 | Generation | llm.add-instrument | `add_instrument` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 135 | Generation | llm.compose-scene | `compose_scene` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 136 | Generation | llm.compose-contract | `compose_contract` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 137 | Generation | llm.make-beat | `make_beat` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 138 | Generation | llm.generate-midi | `dsl_generate_midi` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 139 | Generation | llm.generate-scene-midi-bulk | `generate_scene_midi_bulk` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 140 | Generation | llm.generate-fill | `dsl_generate_fill` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 141 | Generation | llm.revise-track | `revise_track` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 142 | Generation | llm.revise-scene | `revise_scene` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 143 | Generation | llm.scene-contract | `scene_generate_contract` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 144 | Agent | llm.create-plan | `sas_create_plan` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 145 | Transitions | llm.transition-fade | `transition_add_fade` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 146 | Transitions | llm.transition-crossfade | `transition_add_crossfade` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 147 | Generation (Lyria) | cloud.audio-texture | `audio_texture_generate` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 148 | Arranger cloud | cloud.arranger-push | `arranger_push` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 149 | Sample packs | network.pack-download | `pack_download` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 150 | App | network.app-update | `app_update_status` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 151 | Panel: drums | llm.panel-skill-drums | `plugin:@signalsandsorcery/drum-generator:generate_drums` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 152 | Panel: instruments | llm.panel-skill-instrument | `plugin:@signalsandsorcery/instrument-generator:generate_instrument` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 153 | Panel: text2voice | cloud.panel-skill-text2voice | `plugin:@signalsandsorcery/text2voice-generator:render_vocal_line` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 154 | Panel: stems | cloud.panel-skill-stems-texture | `plugin:@signalsandsorcery/stems:generate_texture` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 155 | Panel: chat | llm.chat-panel | `chat (in-app agent)` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 156 | Panel: freesound | network.freesound | `freesound search (network)` | SKIPPED-WITH-REASON | needs an LLM, the cloud or the network: never run by the census (the gateway points nowhere) |
| 157 | Album shape shape-01 | album.shape-01.convert | `runConvert` | PASS | 2 not-carried lines (the converter's report) |
| 158 | Album shape shape-01 | album.shape-01.open | `project_open` | PASS |  |
| 159 | Album shape shape-01 | album.shape-01.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 160 | Album shape shape-01 | album.shape-01.fx | `fx_list_plugins` | PASS | 2 external slots on 2 tracks answered; 0 plugin notices (expected: no plugin host) |
| 161 | Album shape shape-01 | album.shape-01.save | `project_save` | PASS |  |
| 162 | Album shape shape-01 | album.shape-01.reopen | `project_close + project_open` | PASS |  |
| 163 | Album shape shape-01 | album.shape-01.digest | `project.json` | PASS | digest 3fe652aca1aa, 2 slots, 0 FX blobs |
| 164 | Album shape shape-02 | album.shape-02.convert | `runConvert` | PASS | 0 not-carried lines (the converter's report) |
| 165 | Album shape shape-02 | album.shape-02.open | `project_open` | PASS |  |
| 166 | Album shape shape-02 | album.shape-02.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 167 | Album shape shape-02 | album.shape-02.fx | `fx_list_plugins` | PASS | no external slots in this shape |
| 168 | Album shape shape-02 | album.shape-02.save | `project_save` | PASS |  |
| 169 | Album shape shape-02 | album.shape-02.reopen | `project_close + project_open` | PASS |  |
| 170 | Album shape shape-02 | album.shape-02.digest | `project.json` | PASS | digest 9972f08a7c84, 0 slots, 0 FX blobs |
| 171 | Album shape shape-04 | album.shape-04.convert | `runConvert` | PASS | 2 not-carried lines (the converter's report) |
| 172 | Album shape shape-04 | album.shape-04.open | `project_open` | PASS |  |
| 173 | Album shape shape-04 | album.shape-04.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 174 | Album shape shape-04 | album.shape-04.fx | `fx_list_plugins` | PASS | 4 external slots on 4 tracks answered; 0 plugin notices (expected: no plugin host) |
| 175 | Album shape shape-04 | album.shape-04.save | `project_save` | PASS |  |
| 176 | Album shape shape-04 | album.shape-04.reopen | `project_close + project_open` | PASS |  |
| 177 | Album shape shape-04 | album.shape-04.digest | `project.json` | PASS | digest cf1498ed5e8d, 4 slots, 4 FX blobs |
| 178 | Album shape shape-08 | album.shape-08.convert | `runConvert` | PASS | 1 not-carried lines (the converter's report) |
| 179 | Album shape shape-08 | album.shape-08.open | `project_open` | PASS |  |
| 180 | Album shape shape-08 | album.shape-08.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 181 | Album shape shape-08 | album.shape-08.fx | `fx_list_plugins` | PASS | no external slots in this shape |
| 182 | Album shape shape-08 | album.shape-08.save | `project_save` | PASS |  |
| 183 | Album shape shape-08 | album.shape-08.reopen | `project_close + project_open` | PASS |  |
| 184 | Album shape shape-08 | album.shape-08.digest | `project.json` | PASS | digest 7c30e827376f, 0 slots, 0 FX blobs |
| 185 | Album shape shape-09 | album.shape-09.convert | `runConvert` | PASS | 1 not-carried lines (the converter's report) |
| 186 | Album shape shape-09 | album.shape-09.open | `project_open` | PASS |  |
| 187 | Album shape shape-09 | album.shape-09.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 188 | Album shape shape-09 | album.shape-09.fx | `fx_list_plugins` | PASS | no external slots in this shape |
| 189 | Album shape shape-09 | album.shape-09.save | `project_save` | PASS |  |
| 190 | Album shape shape-09 | album.shape-09.reopen | `project_close + project_open` | PASS |  |
| 191 | Album shape shape-09 | album.shape-09.digest | `project.json` | PASS | digest 6ab27b321c71, 0 slots, 0 FX blobs |
| 192 | Album shape shape-11 | album.shape-11.convert | `runConvert` | PASS | 1 not-carried lines (the converter's report) |
| 193 | Album shape shape-11 | album.shape-11.open | `project_open` | PASS |  |
| 194 | Album shape shape-11 | album.shape-11.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 195 | Album shape shape-11 | album.shape-11.fx | `fx_list_plugins` | PASS | 2 external slots on 2 tracks answered; 0 plugin notices (expected: no plugin host) |
| 196 | Album shape shape-11 | album.shape-11.save | `project_save` | PASS |  |
| 197 | Album shape shape-11 | album.shape-11.reopen | `project_close + project_open` | PASS |  |
| 198 | Album shape shape-11 | album.shape-11.digest | `project.json` | PASS | digest 10cc3e372725, 2 slots, 0 FX blobs |
| 199 | Album shape shape-14 | album.shape-14.convert | `runConvert` | PASS | 1 not-carried lines (the converter's report) |
| 200 | Album shape shape-14 | album.shape-14.open | `project_open` | PASS |  |
| 201 | Album shape shape-14 | album.shape-14.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 202 | Album shape shape-14 | album.shape-14.fx | `fx_list_plugins` | PASS | no external slots in this shape |
| 203 | Album shape shape-14 | album.shape-14.save | `project_save` | PASS |  |
| 204 | Album shape shape-14 | album.shape-14.reopen | `project_close + project_open` | PASS |  |
| 205 | Album shape shape-14 | album.shape-14.digest | `project.json` | PASS | digest 1922f666b15e, 0 slots, 0 FX blobs |
| 206 | Album shape shape-16 | album.shape-16.convert | `runConvert` | PASS | 2 not-carried lines (the converter's report) |
| 207 | Album shape shape-16 | album.shape-16.open | `project_open` | PASS |  |
| 208 | Album shape shape-16 | album.shape-16.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 209 | Album shape shape-16 | album.shape-16.fx | `fx_list_plugins` | PASS | 2 external slots on 2 tracks answered; 0 plugin notices (expected: no plugin host) |
| 210 | Album shape shape-16 | album.shape-16.save | `project_save` | PASS |  |
| 211 | Album shape shape-16 | album.shape-16.reopen | `project_close + project_open` | PASS |  |
| 212 | Album shape shape-16 | album.shape-16.digest | `project.json` | PASS | digest 51cc5da6f76e, 2 slots, 0 FX blobs |
| 213 | Album shape shape-19 | album.shape-19.convert | `runConvert` | PASS | 1 not-carried lines (the converter's report) |
| 214 | Album shape shape-19 | album.shape-19.open | `project_open` | PASS |  |
| 215 | Album shape shape-19 | album.shape-19.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 216 | Album shape shape-19 | album.shape-19.fx | `fx_list_plugins` | PASS | no external slots in this shape |
| 217 | Album shape shape-19 | album.shape-19.save | `project_save` | PASS |  |
| 218 | Album shape shape-19 | album.shape-19.reopen | `project_close + project_open` | PASS |  |
| 219 | Album shape shape-19 | album.shape-19.digest | `project.json` | PASS | digest 674ea6ccce6f, 0 slots, 0 FX blobs |
| 220 | Album shape shape-21 | album.shape-21.convert | `runConvert` | PASS | 2 not-carried lines (the converter's report) |
| 221 | Album shape shape-21 | album.shape-21.open | `project_open` | PASS |  |
| 222 | Album shape shape-21 | album.shape-21.scenes | `scene_activate + deck_play/stop` | PASS |  |
| 223 | Album shape shape-21 | album.shape-21.fx | `fx_list_plugins` | PASS | 2 external slots on 2 tracks answered; 0 plugin notices (expected: no plugin host) |
| 224 | Album shape shape-21 | album.shape-21.save | `project_save` | PASS |  |
| 225 | Album shape shape-21 | album.shape-21.reopen | `project_close + project_open` | PASS |  |
| 226 | Album shape shape-21 | album.shape-21.digest | `project.json` | PASS | digest 0aa6b308ce31, 2 slots, 0 FX blobs |
