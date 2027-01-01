# Changelog — @signalsandsorcery/plugin-sdk

Versions below are SDK **contract** versions (`PLUGIN_SDK_VERSION`), which the
npm package shares in its first two numbers. The third number of the package
counts publishes of the same contract, so it can be higher. This file starts at 2.46.0 — earlier history lives in git log.

## Next — My sounds, and alternatives say when they wait

- **`PluginHost.timeStretchSample`** is marked `@deprecated`: it is retired, and the host refuses every call. Use `fitSampleToScene`.
- **`executeAppTool` `opts.runId?`**, **`opts.request?`** and **`opts.askedAt?`**: the calls of one agent turn are
  one step for Undo, called by what the musician asked for, and its undo leaves alone what was changed after that. A host that does not know them ignores them.
- **`PluginHost.listSceneTracks?(sceneId?)`** and **`listSceneAudioTracks?(sceneId?)`**: the tracks of a scene that is not
  open. Without `sceneId`, the active scene as before. An older host ignores it: a plugin that relies on it asks for 3.25.0.
- **`SceneAudioTrackSummary.soundSignature?`**: changes when the track's sound, its scene's length or meter, or the tempo changes. A panel
  that keeps a `readTrackOnsets` reading reads again only when it is another one. Absent on an older host and in Web Lab.
- **`SceneAudioTrackSummary.durationSec?`**: how long the track's audio is, in seconds. Absent on an older host and in Web Lab.
- **`PluginHost.prepareTrackRecording?(deviceId?)`** (`RecordingInputReady`): opens the input for a recording and answers when it
  runs, or why it does not. A panel starts the scene after that, so the first moment of the first take is not lost. Absent on an older host.
- **`PluginHost.onAfterAgentMutation`** tells its listener `{ undone }`: true after Undo and Redo. **`useSoundHistory().follow(trackId,
  descriptor)`** makes the listed entry of a sound the applied one. The generator panels use both: after Undo a track's row names
  the sound that is heard.
- **`PluginHost.confirmAction`** answers false when the question could not be asked (no window, or the dialog failed). It was true.
- Written down now, done by the host for long: **`requiresRuntime?`** (plugin and manifest), **`PluginHost.reportProgress?`**,
  **`InstrumentDescriptor.version?`**, `source_bpm?` of the time-stretch step of `processAudio`, and the `PluginErrorCode`s
  `PLUGIN_NOT_INSTALLED`, `NO_PROJECT` and `NOT_IMPLEMENTED`.
- **`useGenerationStops(host)`** and **`StopGeneratingButton`**: Stop for what a panel generates. `begin(trackId)` gives the
  host for one run, and `stop(trackId)` ends its request to the AI service; `begin(name, 'panel')` is for something that is
  no track yet. Tracks that a stopped run made are taken out again, unless their notes or sound are being written.
- `PluginHost.inThisScene()` (optional): the same host kept in the scene that is active now. A generation runs on it, so
  its notes and sound go to the scene it began in, also when the musician goes to another one meanwhile.
- **`PluginHost.oneCreationAtATime?`**, **`useCreationWaits(host)`**, **`creationWaits(host)`**, **`holdCreation(host)`**, **`TrackRow` `createWaits?`**:
  on a host that asks for it, Create waits in every panel while one of them makes something. `useGenerationStops` holds it
  for each run. Without the property, panels create side by side as before.
- **`PanelMasterStripPlace`**: keeps the place of `PanelMasterStrip` while the bus is being read, so that the track rows do
  not move when the strip comes. The panel shell uses it.
- **`TransitionDesigner` `canStop?`**: Stop on each row while it is made, and "Stop all". `onCreateCrossfade` and
  `onCreateFade` get the host of the run as their last argument; use it for the request, the tracks and their notes.
- **`PluginHost.noteEdit?(method, args)`**: a panel says which edit it will make in a moment (words being typed, a phrase
  being drawn), so that it is not lost when the page is gone first. The answer takes the note back. It is no edit and
  no Undo step. Absent, or doing nothing, on a host whose page does not vanish.
- **`useGeneratorPanelCore`**: Add Track puts the cursor into the new track's prompt only when the musician has not gone elsewhere since. No new API.
- **`usePanelBus(host, scene, { levels: false })`**, **`UsePanelBusResult.busMeter`**
  and **`PanelMasterStrip` `meter?`**: a bus level redraws the meter alone, not the
  panel with all its track rows. `levels` works as before for a panel that reads it.
- **`useGeneratorPanelCore`**: a scene that is gone for a moment (`activeSceneId` null, then the same again) comes back with its drawers, notes in the editor and sound histories as they were. No new API.
- **`useTrackExternalFx`**, **`usePanelBus`**: an empty list of effects is asked for again when the picker opens next, so one opened during the first scan does not stay empty.
- **`PianoRollEditor`**: Ctrl or ⌘ and the wheel (or a pinch on a trackpad) zoom time about the pointer. No new props.
- **`PianoRollEditor`** works by keyboard: the grid takes the focus, arrows move a cursor, Enter
  adds or removes a note, Alt + arrows move it, Shift + left/right change its length, and a screen
  reader hears what was done. A finger scrolls the empty grid, taps a note in or out, and drags one. No new props.
- **`InstrumentDescriptor.isDefault?`**: what a track plays when no instrument is
  chosen. The picker's first entry has its name; when none says so, that is
  Surge XT, as before. `onInstrumentSelect` still gets the default's id.
- **`RecordingChunkFinalizedEvent.deckPositionFrames?`**: where the deck was when
  the chunk's first frame was captured, in engine frames from the scene's start.
  A take starts there, less the latency. Absent on a host that does not say it.
- **`PluginHost.onRecordingEnded?(listener)`** (`RecordingEndedEvent`: `reason`,
  `empty`): the recording ended and nobody pressed Stop. A panel ends its session
  as with Stop. Absent on a host that cannot tell.
- **`PluginHost.renamePluginPreset?(id, name)`**: another name for a saved
  preset, which keeps its id. Absent on a host that keeps no presets.
- **`TrackRow` / `TrackDrawer` `mySounds?`** (build it with `mySoundsPort`): the
  drawer grows "Save sound as…", and the Import tab lists the saved sounds of
  the panel above the scenes, with one search field for both. Every
  `GeneratorPanelShell` panel has it already.

- **`PluginTrackRuntimeState.soundNotice?`** and
  **`PluginTrackInfo.soundNotice?`** (`TrackSoundNotice`: `title`, `message`): why
  a track is silent when its plugin stopped. `TrackRow` shows it under the row; a
  panel that builds `runtimeState` itself passes it on.

- **`PluginTrackRuntimeState.waiting?`** and **`PluginTrackInfo.waiting?`**: the
  track is in a group of alternatives and another one plays this loop. `muted`
  is then only the musician's own Mute, so a click on it always does what it
  shows. The ● reads `waiting`; with a host that leaves it out, it marks the
  first unmuted alternative, as before.
- **`PluginHost.openSampleImportWizard?(kind)`** also takes `loops`: a folder of
  the musician's own loops joins the loop library. Ask `alsoImports` first: a host
  that leaves it out takes only drums and instruments. `getSamples` then lists them,
  and `onSamplePackProgress('user:loops', …)` says when the list changed.
- **Piano roll**: a note dragged to another pitch calls `auditionNote` once for
  each new pitch, as a drawn note does. Sideways moves and resizing do not.

## 3.24.0 — Song lyrics: the words belong to the arrangement

For song-level lyrics: one host-owned lyric
document per arrangement, keyed by section placement, which the arrangement
row's Lyrics tab, the agent and vocal plugins share. Four optional host methods,
all additive; feature-check with `hasSongLyrics`. (Chat-to-DAW `declareCommands`
moves to 3.25.)

- **`PluginHost.getSongLyrics?()`** → `SongLyrics | null`:
  `{ version: 1, arrangementId, description, sections, spare, updatedAt }`,
  `sections` keyed by the outline's `instanceId`, each
  `{ sceneId, voiceTrackDbId, role?, lines, locks, hints, sameAs?, take?, renderedSig?, writtenAt? }`.
- **`PluginHost.setSectionLyrics?(instanceId, patch)`**: present fields
  change, `null` clears. Creates the document and the section on first write.
  `sameAs` repeats a placement of the same scene (lines mirrored, rewrites
  carried to every repeat, no loops). `voiceTrackDbId` must be a track the
  plugin owns, and another plugin's section is not writable (`NOT_OWNED`).
  Other refusals are `VALIDATION_ERROR` with `details.reason`
  (`SongLyricsWriteFailure`). Unknown patch fields are refused.
- **`PluginHost.setSongDescription?(text)`** and
  **`PluginHost.onSongLyricsChanged?(listener)`**:
  `(doc | null, change?: { instanceIds?, description?, byPluginId? })`.
- **Types**: `SongLyrics`, `SongLyricsSection`, `SongLyricsSectionPatch`,
  `SongLyricsSpareVerse`, `SongLyricsHint`, `SongLyricsChange`,
  `SongLyricsWriteFailure`, and `SongRole`, which is free text with suggested
  values, not an enum.
- **Helpers**: `hasSongLyrics`, `songLyricsInOrder`, `resolveSectionLines`,
  `songLinesSignature` + `isSectionTakeStale` (the shared staleness rule for
  `renderedSig`), `applySongLyricsPatch` / `applySongDescription` (the pure
  write rules hosts run), `emptySongLyrics`, `emptySongLyricsSection`,
  `SONG_LYRICS_LIMITS`, `SONG_LYRICS_WRITE_FAILURES`, `SONG_LYRICS_PATCH_KEYS`,
  `SONG_ROLE_SUGGESTIONS`, `SONG_LYRICS_VERSION`.
- **Test host**: `createSongLyricsTestHost(options)`, an in-memory host with
  the same rules and ownership, for plugin tests.
- **New subpath** `@signalsandsorcery/plugin-sdk/song-lyrics`: the pure helpers
  and the document types without React, for the host's main process. The 3.23.0
  `url-text` subpath is unchanged.

Also in 3.24.0, for reading the groove of audio:

- **`PluginHost.readTrackOnsets?(trackDbId, { maxCount? })`** →
  `TrackOnsets | null`: `{ source: 'audio', sampleRate, durationSec, bpm, onsets, truncated }`,
  each onset `{ timeSec, beat, strength }` over one pass of the track's scene
  loop, from the scene's first downbeat (`beat` in quarter-notes at `bpm`,
  `strength` 0..1 relative to the loudest hit). Any track of the project, read
  as heard; read-only and not ownership-gated, like `readImportableTrackMidi`.
  `null` for no project, an unknown track or nothing to measure; a silent track
  is `onsets: []`. Past `maxCount` (default 512, at most 4096) the strongest
  stay. A bad `maxCount` rejects with `VALIDATION_ERROR`.
- **Busy**: when the host can't measure now, an uncached read rejects with
  `ENGINE_ERROR` and `details: { retryable: true, reason }`. `reason` is
  `'TRANSPORT_PLAYING'` (retry when the transport stops) or
  `'TRANSITION_RENDER_IN_PROGRESS'` (retry when that render finishes).
- **`PluginHost.listSceneAudioTracks?()`** → `SceneAudioTrackSummary[]`:
  the active scene's sample and audio tracks,
  `{ dbId, name, kind: 'sample' | 'audio', pluginId?, category?, tags?, description? }`,
  so a plugin can find a drum loop and read it. `listSceneTracks()` is
  unchanged: it still lists MIDI tracks only. Feature-check with
  `hasSceneAudioTracks`.
- **Types**: `ReadTrackOnsetsOptions`, `TrackOnset`, `TrackOnsets`, `TrackOnsetsBusyReason`,
  `SceneAudioTrackSummary`.
- **Helpers**: `hasTrackOnsets`, `hasSceneAudioTracks`, `resolveTrackOnsetsMaxCount`, `TRACK_ONSETS_LIMITS`,
  `TRACK_ONSETS_BUSY_REASONS`,
  and `finishTrackOnsets` (+ `RawTrackOnsets`), the pure step hosts run on a
  detector's output (range, merge, cap, scale, beats).
- **New subpath** `@signalsandsorcery/plugin-sdk/track-onsets`: the helpers and
  types without React, for the host.

## 3.23.0 — Text from a link, and the song order

For Synth V lyrics: the user gives the song's lore as a link
or a text dump, and a section's lyrics should know where the section sits in the
song. Two optional host methods, both additive; no plugin needs a
`minHostVersion` bump unless it calls them without a feature check. (The
Chat-to-DAW `declareCommands` earmarked for 3.23 moves to the next minor.)

- **`PluginHost.fetchUrlText?(req)`** reads a page or document the user linked
  and returns readable text: `{ url, maxChars?, purpose }` →
  `{ ok, reason?, detail?, status?, text?, title?, finalUrl?, contentType?, truncated? }`.
  Never rejects for a failed fetch. New manifest capability
  `capabilities.urlText: true`; the host asks the user once per plugin and origin
  and remembers the answer (`denied` otherwise). One GET, no cookies or
  credentials; `https:` (or `http:`, consented separately); loopback, private and
  link-local addresses refused (`blocked-address`), redirects (≤ 5) re-checked;
  2 MB body, 20 s; HTML reduced to text; Google Docs links read as their
  plain-text export; `text` ≤ `min(maxChars, 200 000)`.
  Types `UrlTextRequest`, `UrlTextResult`, `UrlTextFailureReason`.
- **`PluginHost.getArrangementOutline?()`** → `{ sections, pickupBars? } | null`:
  the project's arrangement in play order, each section
  `{ instanceId, sceneId, sceneName, label?, role?, startBar, bars, occurrence }`.
  Song bars, 1-based from the first section's downbeat; pickup bars (contract
  0.14.0) are not a section. `role` only when the arrangement carries one (hosts
  never guess it from names); `label` is the user's own section name. Types
  `ArrangementOutline`, `ArrangementOutlineSection`.
- **Helpers**: `hasUrlText`, `describeUrlTextFailure`, `URL_TEXT_LIMITS`,
  `URL_TEXT_FAILURE_REASONS`, `clampUrlTextChars`, `googleDocsExportUrl`,
  `isUrlTextContentType`, `htmlToReadableText`; `hasArrangementOutline`,
  `sectionsOfScene`, `formatSongOrder`.
- **New subpath** `@signalsandsorcery/plugin-sdk/url-text`: the url-text helpers
  without React, for the host's main process (`typesVersions` covers
  `moduleResolution: node`).

## 3.22.0 — "→ All" checks every part actually loaded the sound

One ensemble was found whose Kontakt patch, sent to 5 voices with "→ All",
landed on 2 and silently missed 3. Those three kept an empty Kontakt and froze
silent. A raw state write only acknowledges receipt, and a read-back can't
tell: an untouched plugin reports exactly the state it was given, and
Kontakt answers an immediate read with a near-empty
transitional state even when the apply works. So the verdict now comes from
the engine. Additive and optional; no plugin needs a `minHostVersion` bump.

- **New optional host method** `PluginHost.awaitStateApplied?(trackId, opts?)`
  resolves the engine's verdict for the last state written to a plugin. The
  engine re-reads the plugin's LIVE state at +1 / +3 / +10 / +20 s:
  - `{ status: 'verified' }`, typically within 1–3 s;
  - `{ status: 'not_applied', errorCode: 'STATE_NOT_APPLIED', appliedBytes?, liveBytes? }`
    when a large state is still near-empty after ~20 s;
  - `{ status: 'timeout' }` (default 45 s) or `{ status: 'unsupported' }`.
    45 s because a part judged late in a long broadcast waits for the writes before it
    (measured: ≈ 0.55 s × N + 20 s for N 2 MB Kontakt parts, ~28 s at 15).
  It never rejects. New types `StateApplyVerdict` and `AwaitStateAppliedOptions`,
  and the constant `STATE_NOT_APPLIED`.
- **The linked broadcast verifies** (`runLinkedBroadcast`'s new optional
  `verifyTarget` / `reapplyTarget`; the panel-core sound broadcast and
  "→ All" use them):
  - parts are still applied one at a time, and their verdicts are awaited in
    parallel, so 5 voices take about as long as the slowest one. The broadcast
    passes `timeoutMs: 45_000` itself (`LINKED_APPLY_VERDICT_TIMEOUT_MS`), so a
    real miss is never cut short to `timeout` by a host's default;
  - a part that ignored the state is re-applied ONCE (just the state write,
    not history or identity), then counts as FAILED and is named in the
    existing "… applied to some parts only — Skipped: …" notice, in voice order;
  - other apply errors fail as before, with no retry;
  - `unknown` (a timeout, an engine that can't tell, a host without the
    method, a verdict that throws) counts as applied, exactly as before.
- `PanelSoundAdapter.awaitSoundApplied?` (implemented by
  `createSurgeSoundAdapter`) maps the host verdict for the track's instrument.
- The broadcast overlay says "Checking every part loaded it…" while it waits
  (`GroupBroadcastProgress.phase: 'verifying'`).
- **Host side:** the engine's verdict and the host's method come with a later version of the
  app. Until a host ships them, nothing changes.

## 3.21.0 — the instrument library scan, done by the host

Part of the performance work. The instrument panel scanned the v3 pack
from the renderer on every page load: a `listAudioFiles` walk (~68K paths,
~7.5 MB in one IPC) and then one `readTextFile` per manifest (~5.5K), cached
only in renderer memory, so every reload scanned again. Additive and optional;
no plugin needs a `minHostVersion` bump.

- **New optional host method** `PluginHost.scanInstrumentLibrary?(root, opts?)`
  returns an `InstrumentLibraryScan` in one call:
  - `{ root, version, flat[], folders[] }`, classified exactly like today's
    walk (`.wav`/`.flac`, recursive; fewer than 2 segments ignored;
    `_`-prefixed segments skipped; 2 segments are flat instruments with their
    `.txt` prompt, 3 or more are a `<category>/<subdir>` manifest folder);
  - each folder carries its `manifest.json` trimmed to the fields the plugin
    uses (`InstrumentManifestFields`), or `null` plus an `error` when it is
    missing, unreadable or invalid JSON. The host does not validate a
    manifest; callers keep their own checks;
  - the host caches per root by `_pack-version.json`'s version (or the
    category dirs' mtimes), so the scan survives renderer reloads.
    `opts.refresh` forces a rescan.
- **New types:** `InstrumentLibraryScan`, `InstrumentLibraryFlatEntry`,
  `InstrumentLibraryFolderEntry`, `InstrumentManifestFields`,
  `InstrumentManifestZone` and `ScanInstrumentLibraryOptions`.
- **Feature-detect it.** On an older host the method is absent; fall back to
  `listAudioFiles` + `readTextFile` and build the same shape.
- **Host and plugin sides:** the host scan and cache (sas-app main) and the
  instrument plugin's scan/build split are separate work. Until a host ships
  the method, this release changes nothing.

## 3.20.0 — agent skills in the SDK contract; the agent auto-reveal hooks

Part of the chat interface North Star (`sas-chat-plugin/docs/NORTH-STAR.md`):
the agent should be able to control all of S&S by text; the UI should show
every agent change as if the user had clicked; and it should read open-ended
musical requests with knowledge packs rather than hard-coded recipes. Every
addition here is additive and optional, and no plugin needs a
`minHostVersion` bump.

- **Agent skills (knowledge packs).** An agent skill is markdown knowledge
  (musical know-how, decision heuristics, and which actions carry it out). It
  is not a script and not an action.
  - Moved into the SDK: `AgentSkillMetadata`, `AgentSkillManifest`, and the
    optional host methods `listAgentSkills?()` / `readAgentSkill?(name)`. The
    host has had these since 2.5.0, but the SDK never declared them.
  - `AgentSkillMetadata` gains typed optional fields: `whenToUse`,
    `category`, `tags`, `genres`, `roles`, `relatedTools`, `relatedSkills`,
    `source` and `pluginId`.
  - `AgentSkillManifest.rootDir` / `skillMdPath` are now optional, because a
    plugin-contributed skill has no directory.
- **Plugins can contribute skills.** Declare them with the new
  `GeneratorPlugin.getAgentSkills?(): PluginAgentSkill[]`.
  - The host merges them into its shared registry, so every agent sees them:
    the in-app chat, the `sas` CLI and MCP clients.
  - In a skill body, write `{{action:<id>}}` to reference one of the plugin's
    own actions. The host rewrites it to `plugin:<pluginId>:<id>` when the
    skill loads.
- **New helpers:** `AGENT_SKILL_LIMITS` (description ≤200 chars, plugin body
  ≤12K, ≤8 skills per plugin), `validatePluginAgentSkill(s)` (with the
  plugin's action ids, it also checks every token), `isValidAgentSkillName`,
  `extractAgentSkillActionTokens` and `resolveAgentSkillActionTokens`. Plugin
  authors should assert `validatePluginAgentSkills(...)` is empty in a test.
- **Naming.** `PluginAction` is a new alias for `PluginSkill`. That type has
  always been an action, i.e. a tool the agent calls. "Skill" now means
  knowledge.
- **Auto-reveal, the panel's half.**
  - `TrackRow` renders `data-track-id` (engine id), `data-track-db-id` and
    `data-track-role` on its wrapper. The host uses them to find a row it
    should scroll to and highlight. `track.dbId` is a new optional prop, and
    `GeneratorPanelShell` passes it through.
  - New `PluginHost.onRevealRequest?(listener)`, carrying
    `PluginRevealRequest { trackId?, trackDbId?, drawerTab?, requestId? }`.
    It lets the host ask a panel to apply UI state that only the panel owns.
    `useGeneratorPanelCore` subscribes, so every panel-core panel opens the
    drawer to the requested tab (running the same lazy loads a click runs).
  - `findRevealTrackId` (exported from panel-core) maps a request to a
    panel's own track. Monolith panels (drum, instrument, loops) subscribe
    themselves and ignore requests for tracks they don't own.
- **Host side:** the shared agent-skill registry and the reveal dispatch are
  sas-app work (chat North-Star work orders). Until a host ships them, all of
  the above does nothing: the methods are feature-detected and the
  attributes are inert.

## 3.19.0 — a newly created panel track joins its scene bus at once

- Bug it fixes: the host routes a panel's tracks into its
  scene bus, and auto-engages a fresh scene's bus, only when the panel READS
  the bus state. Nothing re-read it after a track was created, so a new track
  played outside its bus (dry of the bus FX, not under the bus fader), and the
  first tracks of a fresh scene got no strip, until the user switched scenes
  or reopened the project.
- `UsePanelBusResult.notifyTracksChanged(): void` (additive). Call it whenever
  the panel's track set changes: after creating a track, and at the end of the
  panel's track reload. It re-reads the bus state, coalesced: idle, it reads
  now; with a read in flight, it queues one re-read after it however many
  calls land meanwhile; an engine-ready re-read already settling covers it.
  Stable identity (safe in any deps list); a no-op on hosts without the bus
  surface and after unmount. The recovery rules after a reload are unchanged: no
  overlapping recovery reads, the newest read wins, unmount cancels
  everything.
- `GeneratorPanelCore.onTracksChanged(listener)` (additive): fires after every
  successful, non-stale `loadTracks` and after an Add Track that doesn't
  reload. `GeneratorPanelShell` forwards it to `notifyTracksChanged`, so every
  panel-core panel (synth, bass, pad, arpeggiator, ensemble, text2voice,
  synthv, livecode) gets the fix with no plugin change. A panel that mounts
  `usePanelBus` itself (drum, instrument, and loops once it mounts the strip)
  calls `panelBus.notifyTracksChanged()` at the end of its own track reload.
- No host change is needed: works against any host that has
  `getPanelBusState`. The `usePanelBus` header no longer claims that a read
  never engages a bus (false since the 08-10 auto-engage).

## 3.18.0 — `importSamples` returns the sample ids it produced; samples carry `importedAt` / `origin`; the panel bus strip recovers after a slow project load

- Bug it unblocks: the loops panel's **Load** button imported the picked files
  and then had no way to know WHICH library samples they became, so nothing
  was placed and the user got no feedback. `importSamples` only returned
  counts.
- `PluginSampleImportResult.samples?: PluginImportedSample[]` (additive,
  optional): one entry per file that resolved to a library sample, in input
  order. `PluginImportedSample = { id, sourcePath, duplicate }` — `id` is the
  library sample id to hand to `fitSampleToScene` / the add-sample flow,
  `sourcePath` is the path the caller passed in, and `duplicate` is true when
  the file's content was already in the library (nothing new stored).
- `imported` is unchanged: it still counts duplicates. `samples[].duplicate`
  is how a caller tells new rows from existing ones.
- Hosts older than 3.18.0 omit `samples`; feature-detect
  (`result.samples !== undefined`) and fall back to the counts. A plugin that
  requires the ids should declare `minHostVersion: 3.18.0`.
- Second gap, same release: a single imported file (e.g. one Splice loop)
  worked but was hard to find in the library afterwards. `PluginSampleInfo`
  gains two optional fields so a panel can show a **Recently imported**
  section, only when something was recently imported:
  - `importedAt?: string` — ISO-8601 time the sample entered this user's
    library.
  - `origin?: 'import' | 'pack'` — `'import'` when the user brought the file in
    (file dialog, `importSamples`, a tool call, drag and drop); `'pack'` when it
    arrived with a downloaded sample pack or the factory library.
- A "Recently imported" view should filter `origin === 'import'` (newest
  `importedAt` first) so a freshly downloaded pack does not flood it. Both
  fields are absent on hosts older than 3.18.0: treat a sample without
  `origin` as unknown, keep it out of the view, and hide the view when nothing
  qualifies.
- Bug fix, same release: after a project reload, many panels showed
  no scene bus strip (fader, FX chain, Duck, Motion), which read as lost bus
  FX. Nothing was lost on disk. On a slow load, a panel's first
  `getPanelBusState` reached the host while the project was still switching
  and rejected. `usePanelBus` swallowed the error and kept `bus = null`, and
  it only re-read on a scene change or a bus mutation, so the strip stayed
  hidden.
- `usePanelBus` now recovers on its own. Same public API; no host change
  needed:
  - It re-reads on `host.onEngineReady` (the engine's `projectLoaded`, the
    same signal that re-adopts the panel's tracks), once the burst of
    re-emits settles (500 ms), even when the last read succeeded. A
    same-project reopen keeps the scene id, so this is also its refresh.
  - After a failed read it retries on a bounded backoff (1 s, 2 s, 4 s, 8 s,
    15 s = 30 s, at most six reads), then stays quiet until the next engine
    ready or scene change. An engine-ready signal restarts the budget.
  - Recovery reads never overlap: a retry that comes due mid-read is dropped,
    and a signal that lands mid-read queues one re-read after it. Timers are
    cancelled and late reads discarded on scene change and unmount.
  - A failed or empty read keeps the last state instead of clearing it.
    Errors stay silent in the UI, with at most one `console.warn` per panel
    per scene visit.
  - The sidechain and motion reads recover the same way.
  - The engine-ready subscription lives for the panel's lifetime, not per
    scene: the app keys that listener per (plugin, event), so unsubscribing
    on every scene change would also deafen panel-core's track re-adoption.

## 3.17.0 — `LLM_MODEL` role aliases + `thinkingLevel` on `generateWithLLM`

- `LLM_MODEL = { BEST: 'best', LIGHTWEIGHT: 'lightweight' }` (+ `LLMModelRole`).
  Plugins no longer name a Gemini version: `LLMToolUseRequest.model` takes a
  role (or, for back-compat, a raw id) and the host resolves it against its
  single registry (`sas-app/src/shared/config/llm-models.ts`). A Google
  version bump is now one registry edit; every builtin generator
  (pad / arp / ensemble / synthv / text2voice / chat) moved onto the roles and
  declares `minHostVersion: 3.17.0`.
- `LLMGenerationRequest.thinkingLevel?: 'LOW' | 'HIGH'` — per-call thinking
  depth for the chat-completion path. Omit for the host policy default
  (`low`: the 2026-09-04 diagnosis measured Pro's dynamic default at 23–168 s
  per single MIDI part with 6 of 10 attempts timing out). The tool-use path's
  `generationConfig.thinkingLevel` is unchanged. Operators can force a level
  or Google's default for every call with the host env
  `SAS_GEMINI_THINKING_LEVEL=minimal|low|medium|high|off`.

## 3.16.0 — Drawer view state survives a track reload (`carryTrackViewState`)

- Bug: with the sound drawer open on the Edit tab (piano roll showing), ANY
  agent mutation — e.g. the chat agent running `scene_set_loop_range` to loop
  bar 1 of a 16-bar scene — fired `host.onAfterAgentMutation` → the panel's
  `loadTracks()`, which rebuilt every row from `newTrackState` (`drawerOpen:
  false`) and carried only the piano-roll edit buffer forward. The drawer
  slammed shut and the piano roll "disappeared" although the notes were safe.
  (Dragging the loop markers in the UI never triggered this — that path
  broadcasts no mutation.)
- New pure panel-core export `carryTrackViewState(prev, next)`: the
  `loadTracks` merge, keyed by stable DB UUID. Carries the edit buffer
  (`editNotes/editBars/editBpm/editBeatsPerBar`) AND the drawer's view state
  (`drawerOpen/drawerTab/editorStage`) for surviving tracks; everything else
  (runtime state, hasMidi, instrument, progress) comes fresh. A reload is a
  data refresh, not a UI reset. Tracks absent from `prev` come back as loaded.
- The instrument and drum panels (still standalone) apply the same carry in
  their own `loadTracks`.

## 3.15.0 — automateExternalApp (capability-gated desktop automation)

- One optional `PluginHost` method, `automateExternalApp(request)`, drives
  ANOTHER desktop application through the OS accessibility layer — read its
  front window title, activate it, click a native menu item by path, or send
  a keystroke (command / shift / option / control modifiers). Four actions on
  one discriminated `ExternalAppRequest`; the answer is always an
  `ExternalAppResult` (`ok`, `platform`, `title?`, `enabled?`, `reason?`,
  `detail?`) — automation failures never throw, read `ok` + `reason`.
- The gate: manifest `capabilities.externalApps: string[]` — the process
  names the plugin may drive. `request.app` must match one EXACTLY or the
  host answers `capability-denied` without touching the OS. No wildcards, no
  default: a plugin that declares nothing can drive nothing.
- macOS only in this release (System Events via `osascript`); other
  platforms answer `unsupported-platform`. Remaining `reason`s:
  `accessibility-denied` (the host app is not enabled under System Settings →
  Privacy & Security → Accessibility — `detail` says so), `app-not-running`,
  `not-found` (menu path), `error` (osascript's stderr in `detail`).
  `menuClick` reads the item's `enabled` state first and does NOT click a
  disabled item — the result is `{ ok: true, enabled: false }`.
- Every string that reaches the AppleScript (process name, menu titles, key)
  is emitted as an escaped literal, so a plugin cannot inject script.
- First consumer: the Synthesizer V panel — save the editor's project before
  (re)opening it, and trigger the re-bounce export without the user touching
  the editor.
- Probe with `typeof host.automateExternalApp === 'function'` and degrade on
  older hosts. New exported types: `ExternalAppPlatform`,
  `ExternalAppRequest`, `ExternalAppResult`.

## 3.14.0 — Plugin data-directory files (writePluginFile / listPluginFiles / openExternalPath)

- Three optional `PluginHost` methods, all sandboxed to the plugin's own
  `getDataDirectory()`, so a panel that hands files to an EXTERNAL
  application needs no back door — the Synthesizer V panel (writes a project
  file, opens it in the editor) is the first consumer:
  - `writePluginFile(relativePath, contents, { overwrite? })` — write a
    string / `Uint8Array` at a data-dir-relative path (subdirectories created
    as needed); returns the absolute path. Same path rule as `downloadFile`
    (no absolute paths, no `..` segments → `VALIDATION_ERROR`). Overwrites by
    default; `{ overwrite: false }` refuses an existing file.
  - `listPluginFiles(relativeDir)` — non-recursive listing as
    `PluginFileEntry[]` (`name`, absolute `path`, forward-slash
    `relativePath`, `size`, `mtimeMs`, `isDirectory`). `''` / `'.'` is the
    data dir itself; a missing directory returns `[]`, not an error.
  - `openExternalPath(absolutePath)` — open a path INSIDE the data dir with
    the OS default application (Electron `shell.openPath`). Outside the data
    dir → `VALIDATION_ERROR`; absent → `FILE_NOT_FOUND`; OS-reported failure
    → `ENGINE_ERROR`.
- Containment is a real resolved-path check against the data dir, not only
  the textual `..` rule, so an absolute path elsewhere on disk is refused
  even when it carries no traversal segments.
- All three are `method?(…)` — probe with
  `typeof host.writePluginFile === 'function'` and degrade on older hosts.
  New exported types: `PluginFileEntry`, `PluginWriteFileOptions`.

## 3.13.0 — Cross-panel ports carry the source's FX chain

- `panel-core/fx-copy.ts`: `copyTrackFxBestEffort()` — the best-effort
  external-insert copy (missing third-party plugins warn, never fail; older
  hosts no-op) extracted from useTransitionOps' local helper; transition
  layers and cross-panel ports now share one behavior.
- `handlePortTrack` (Import → "This scene — other panels") copies the SOURCE
  track's FX chain onto the newborn right after the family sound step — a
  synth part ported into bass now arrives with MIDI + patch (when it travels,
  see the family's `applyPortedTrackSound`) + FX instead of landing dry.
  Uses `host.copyTrackFxFrom` (@since 2.41.0) — no new host surface.
- `TrackSoundSnapshot` preset variant gains optional `instrument?: {pluginId,
  name}` — which CUSTOM instrument a `raw` state belongs to (absent = default
  Surge XT); the host populates it from `tracks.instrument_plugin_id`. The
  bass port path uses it to DEEP-COPY third-party sounds: load a fresh
  instance of the same plugin (`setTrackInstrument` with the catalog id),
  apply the copied state blob, persist it as the newborn's own preset — no
  reference back to the source track or its plugin instance. Plugin missing
  on this machine / legacy identity-less blob still falls back to a fresh
  bass preset.

## 3.12.0 — `TrackRow.deleteConfirm` (honest delete copy for group anchors)

- `SDKTrackRowProps.deleteConfirm?: { title?, message? }` — optional copy for
  the row's delete confirmation. A composite row whose ✕ removes MORE than the
  row itself (a group anchor that takes its members with it) passes what
  actually goes; omitted, the dialog keeps its stock single-track text.
  Additive — every existing caller renders byte-identically.
- Motivating bug: the Text2Voice lead voice's ✕ opened "Delete track?" and
  then silently did nothing (the anchor guard returned before deleting) — a
  dead affordance. The plugin now routes the anchor's ✕ through the whole
  reading's delete with a "Delete reading?" dialog.

## 3.11.0 — Granular generation progress (dynamic step labels + honest bar floors)

Panel generations now report real per-stage progress instead of a static
"CONJURING MIDI..." over a fully synthetic bar.

- New `panel-core/generation-progress.ts`: `GenerationStep {stage, label,
  done?, total?, percentFloor?}`, `stepStatusText()`, `GENERATION_STARTED_STEP`,
  and `runGenerationTurn()` — the core-owned lifecycle runner (emits the
  started step before the strategy, forwards every report, null-clears in a
  `finally`; modeled on `runLinkedBroadcast`).
- `GenerationServices.reportStep?(step)` (optional): strategies call
  `services.reportStep?.({stage, label, done, total, percentFloor})` at stage
  boundaries; the core binds it to the prompted track.
- `GeneratorTrackState.generationStep` (transient, never persisted) drives
  `TrackRow`'s overlay: dynamic `statusText` ("CHOOSING SOUNDS (3/6)") and the
  new `SorceryProgressBar` `minProgress` prop — an honest floor the time-eased
  bar can never fall below (bar stays monotonic; floors clamp to 95).
- `handleGenerate` now has a `finally` that clears `isGenerating` +
  `generationStep` — a throwing strategy can no longer leave a stuck row.
  Every panel-core panel gets the started/cleared lifecycle for free even with
  an un-instrumented strategy (byte-identical visuals until it reports).
- `PLUGIN_SDK_VERSION` constant re-synced with the npm version (was stale at
  3.9.0 since the 3.10.0 release).
- `host.setProgress` / `host.setStatusMessage` marked `@deprecated` (dead
  surface: no listener / never rendered); `reportStep` supersedes them.

## 3.10.0 — Alt-track UNITS: alternatives that are more than one track

`groupTrackAlternatives` now accepts unit arrays —
`host.groupTrackAlternatives([[kickFill, tomFill], snareFill])` — where an
inner array is a UNIT: tracks that sound TOGETHER as one alternative (every
member shares one `altGroupOrder`; loop-a rotation steps between DISTINCT
orders and unmutes the whole active unit). Built for drum fills: a
multi-sound fill is one unit, the groove stays ungrouped, and exactly one
fill plays per loop pass. `removeTrackAlternative(trackId, { unit: true })`
removes the track's whole unit in one call. Flat string arrays behave
exactly as before (each id = a 1-track unit), and a group now dissolves when
a single DISTINCT ORDER remains (identical to the old singleton rule for
unique-order groups). Renders/bakes capture the whole lowest-order unit;
the arranger manifest carries shared orders unchanged.

## 3.9.0 — The regenerate warning tells the truth

`useRegenerateGuard` gains optional `title` and `message` overrides. The
default dialog speaks of MIDI and piano-roll edits — wrong, and misleading,
for panels whose artifact is something else entirely (Text2Voice's audio
reading was warning "Replace existing MIDI?" on a pure voice re-render).
Defaults unchanged; existing callers render identically.

## 3.8.0 — The expression engine: voices that sing, not beep

`renderVocalLine` gains vox spec v3 — everything a throat does that a
synthesizer doesn't. All fields optional; a v2-shaped request renders
bit-identically to before.

- **Per-syllable** (`VocalSyllableSpec`): `retuneMs` (the autotune↔natural
  dial — 0 stays the hard lock), `scoopCents`/`scoopMs` (phrase-entry
  approach from below), `legatoFromMidi` (glide in from the previous note),
  `driftCents` (seeded intonation wander), `vibrato` (late-onset, with
  `ampDepth` coupling a loudness wobble to the pitch wobble), `envelope`
  (`swell`/`fall`/`accent`), `breathiness: [start, end]` (breathy onsets,
  aspirated tails), `pitches[]` (melisma — several notes in one vowel),
  `align: 'nucleus'` (the VOWEL lands on the beat; consonants lean in
  early), `timeMode: 'vowel'` (deep compression keeps onset consonants and
  drops the tail), and `word`/`wordId` (consecutive syllables of one word
  are synthesized as ONE utterance and f0-gap-sliced, so within-word
  coarticulation survives).
- **Per-request**: `humanize` — seeded pitch/timing/vibrato-phase offsets
  per lane. Different seeds turn unison clones into a choir; identical
  seeds render bit-identically.

## 3.7.0 — BYO credentials: generic credential management + OAuth2

Third-party integrations (first consumer: the Freesound panel) need per-user
credentials — an API key the user pastes, plus an OAuth2 "Connect" for the
endpoints that demand it. That machinery is now host-provided and generic, so
the next integration reuses it instead of reinventing browser dances.

- **New optional `PluginHost` methods** (feature-probe before use):
  `credentialSetProfile` / `credentialGetProfile` / `credentialDeleteProfile` /
  `credentialGetStatus`, and `oauth2Authorize` / `oauth2CompleteWithCode` (OOB
  manual-code fallback) / `oauth2GetAccessToken` (transparent single-flight
  refresh) / `oauth2Disconnect`. New types `PluginCredentialState`,
  `PluginCredentialStatus`, `PluginOAuth2AuthorizeRequest`.
- Profiles + tokens persist under the plugin's own encrypted secrets;
  `refresh_token` and `client_secret` never cross to the renderer — plugins
  get only the short-lived access token, passed as a header to the
  equally-gated `httpRequest`/`downloadFile`.
- OAuth endpoints are gated by the same manifest
  `capabilities.network.allowedHosts` as every other egress path.
- **`downloadFile` hardened + made real**: now honors `headers`, `overwrite`
  and the new `timeoutMs` option (previously accepted-and-ignored), gates by
  `allowedHosts` (it was the one ungated egress path), rejects `..`/absolute
  filenames, and creates subdirectories (`previews/1.mp3` works now).

(Contract versions 3.4–3.6 were host-side additions — vocal rendering, freeze
`freezable`, text2voice — that shipped without a standalone SDK release; the
package version re-converges with the contract here.)

## 3.3.0 — The row's ❄ is a button

Freezing a track was a three-click dive (`▾` → Freeze tab → button) even though
the row already showed a ❄ telling you the state. The badge is now the control.

- **`TrackRow`**: the ❄ is a `<button>` that toggles — frozen → unfreeze, live →
  freeze — with **no confirmation dialog** (freeze is reversible and the stem is
  kept for an instant re-freeze, so a modal only taxed the common case). It now
  renders on LIVE tracks too, dimmed; previously it appeared only once frozen,
  so the row could show freeze state but never enter it. Inert while a render is
  in flight, while the row is generating, and while the recorded plugins are
  provably missing (unfreeze cannot rebuild that chain). The drawer's Freeze tab
  is unchanged — it still owns re-freeze, force-re-render, and dep detail.
  Same `data-testid="sdk-track-freeze-badge"`; glyphs ❄ / ⚠❄ / ❄! are unchanged.
- **NEW `TrackFreezeState.freezable?: boolean`** — false when a track can never
  freeze however it is edited (today: tracks in a transition scene, whose live
  volume-automation fades would bake into the stem and then apply twice). The
  row hides the toggle rather than offering a button certain to fail. Optional:
  hosts that omit it keep the always-offer behaviour.
- **`useTrackFreeze`**: single-track freeze/unfreeze now dispatches
  `sas:freeze-changed` (with `detail.trackId`) on success, so the scene and
  project ❄ rollups follow a row's toggle — previously only batch operations
  broadcast, and a per-track freeze left those counts stale. The hook skips its
  own echo. Failures now also go through `host.showToast`, since a one-click
  toggle has nowhere else to report a refusal.

## 3.1.0 — The track drawer stops hiding its options

Selecting a drawer tab now shows what that tab is for. The FX tab used to open
on `3RD-PARTY FX  none  [FX +]` and the Import tab on a single button — both
made choosing a thing a two-click dive that the instrument-picker tab never
imposed.

- **FX tab**: `TrackExternalFxSection`'s picker is open on mount and **stays
  open after a pick**, so a comp and a reverb go on back-to-back. `FX +` / `FX ▴`
  survives as a collapse control. `useTrackExternalFx` moves its
  `getAvailableFx` cache read from the toggle to the mount effect. The
  panel-bus strip (`PanelMasterStrip`) deliberately keeps its closed-by-default
  gate — it is a one-line control visible in every panel header, not a drawer
  you opened on purpose.
- **Import tab**: renders the scene → track chooser INLINE.
  - **NEW `ImportTrackBrowser`** — the two-step drill-down extracted out of
    `ImportTrackModal` (whose props and test ids are unchanged; it is now
    chrome + browser). `variant='inline'` drops the modal's fixed width and
    scroll box and shows a header row only while drilled into a scene.
  - **NEW `TrackDrawer` / `TrackRow` prop `onImportPick(sel)`** — apply a picked
    source sound to THAT row's track. Wiring it swaps the button for the inline
    browser; `onImportSound` alone still renders the button. Either prop now
    enables the tab.
  - **REMOVED from `useGeneratorPanelCore`**: `soundImportTarget` /
    `setSoundImportTarget`, and `handleSoundImportPick` becomes
    **`handleSoundImportPickFor(target, sel)`** — the destination arrives as an
    argument because the browser lives in the row that owns it. The shell no
    longer renders a `mode='sound'` `ImportTrackModal` (the whole-track import,
    launched from the panel header, keeps its modal).
- **RENAMED tab label**: `Pick` → **`Synth`**. The tab key (`pick`), the
  `DrawerTab` union and `data-testid="sdk-drawer-tab-pick"` are unchanged. Only
  the six Surge XT panels ever enable it (`features.instrumentPicker`); drum and
  instrument omit `onSelect` and never grow the tab.

## 3.0.0 — Built-in FX removed (BREAKING)

The product is 3rd-party-FX-only: the six built-in FX categories
(eq/compressor/chorus/phaser/delay/reverb) — their sliders, presets and host
surface — are gone. The host additionally strips legacy built-in FX nodes
from every project on load (3rd-party inserts and their state are preserved
byte-for-byte) and clears the old `fx_preset_data` recipes (migration 083).

- **REMOVED components/exports**: `FxToggleBar`, everything from
  `fx-toggle.types` (`FxCategory`, `TrackFxDetailState`,
  `EMPTY_FX_DETAIL_STATE`, `FX_CATEGORIES`, …), `FX_PRESET_CONFIGS`,
  `pluginFxToToggleFx`.
- **REMOVED PluginHost methods**: `getTrackFxState`, `toggleTrackFx`,
  `setTrackFxPreset`, `setTrackFxDryWet`, `listTrackFxParameters`,
  `setTrackFxAutomation` (+ their types `PluginTrackFxDetailState`,
  `PluginFxCategoryDetailState`, `PluginFxParameterInfo`,
  `PluginFxAutomationResult`). `PluginAutomationPoint` stays
  (`setTrackVolumeAutomation`).
- **REMOVED TrackRow/TrackDrawer props**: `fxDetailState`, `fxState`,
  `onFxToggle`, `onFxPresetChange`, `onFxDryWetChange`. The FX tab is now
  gated purely on `externalFxHost` supporting `getTrackExternalFx` (or
  `altTracks`), and its body is `TrackExternalFxSection` (+ alternatives).
- **ADDED `applyManagedFxPreset?(trackId, intent)`** — closed intent set
  (`ManagedFxIntent = 'safety-limiter'`): the one surviving internal use of
  engine built-ins (brickwall limiter for coupled sound-design panels),
  resolved by preset NAME host-side. Panels re-arm after adoption — built-ins
  are stripped from disk on every load.
- **`renderSampleEffect`** effect union gains `'delay'`: an offline
  feedback-echo throw (optional `delayBeats`/`feedback`/`mix`), replacing the
  old built-in delay path in loop transitions (which was silently broken).
- `TrackFxCopyResult.builtIn` is always `[]` (kept for wire-shape compat);
  `copyTrackFxFrom` copies external inserts only.

## 2.69.0 — Regenerating over existing MIDI asks first

"Create" is the same button before and after a track has MIDI: the first press
composes, every later press silently replaced the pattern — and any piano-roll
edits — with a fresh LLM take, with no undo. It now confirms.

- **`useRegenerateGuard({ hasMidi, onGenerate, subject, detail })`** — returns
  `{ request, open, dialog }`. Call `request` instead of the generate handler
  and render `dialog`: with `hasMidi` false it generates immediately (nothing
  to lose), with `hasMidi` true it opens a "Replace existing MIDI?" confirm
  and only then calls `onGenerate`. Built on `ConfirmDialog`.
- **`TrackRow`** uses it internally for the Create button AND the prompt's
  Enter-to-generate, so every panel that renders a row (synth, drum,
  instrument, livecode, bass/arp/ensemble/pad voices) gets the guard with no
  change. `hasMidi` false — the first generation — is untouched. Its Create
  tooltip now reads "Regenerate MIDI — replaces the current pattern" once MIDI
  exists. Dialog test ids are prefixed `track-regenerate-confirm-*`.
- The voice-group panels' own group-header Generate button drives the anchor
  track directly and never passes through `TrackRow`; each now calls the hook
  itself (bass / arp / ensemble / pad), naming how many voices one press
  rewrites.

## 2.68.0 — Import Track reaches the stamping hook

`onTrackCreated` has always documented itself as running on "Add Track /
Import Track", but the cross-scene import path never called it: the shell's
`onImported` just reloaded. For plain families that was invisible. For a GROUP
family it is not — the host's copy brings every `track:<sourceDbId>:*` key
across with the values untouched, so the newborn still carries a group meta
naming the SOURCE scene's anchor. It joins a group that does not exist here,
or (as a non-anchor voice) resolves to an incomplete one and degrades to a
loose row.

- **`core.handleImportedTrack(handle)`** — the shell now wires it as the
  ImportTrackModal's `onImported`: run the family's `onTrackCreated`, then
  reload. Panels that hand the core straight to `GeneratorPanelShell` get it
  with no change.
- **`TrackCreatedContext.origin`** — `'add' | 'import' | 'port'`, so a family
  can stamp only the newborns that arrive carrying content. The bass panel
  anchors imports and ports as a voice-group of one while Add stays a plain
  row until the first generation; the arp panel ignores `origin` and keeps
  anchoring all three. Implementations that predate the field are unaffected.
- **`applyPortedTrackSound(handle, role, source)`** — the port flow now hands
  the adapter a `PortedTrackSource` (the source track's dbId + name), so a
  family whose instrument can host the source's patch may inherit it via
  `host.getTrackSound` instead of picking a fresh sound. The core stays
  policy-free: it passes the selector, the family decides, and nothing carries
  across unless an implementation asks. Bass is the first to take it up —
  ported parts keep a Surge patch and fall back to a shuffle for anything
  else. The third parameter is optional; two-parameter implementations
  (synth, drum, instrument, …) are unchanged.

## 2.67.0 — Forced re-freeze, for sound the app cannot see move

Freeze staleness is derived from what reaches the database. A third-party
instrument's patch edited in ITS OWN window (Massive X, Kontakt, Diva…) never
touches the database, so the freeze keeps claiming to be fresh while the stem
plays the previous sound — and a cached stem makes the next freeze "instant"
by re-using exactly that possibly-wrong render. This release adds the user's
"I know it changed" override.

- **`host.freezeTrack(trackId, { force: true })`** — renders a NEW stem even
  when the freeze hash is unchanged. The one-argument call is unchanged.
- **`useTrackFreeze().forceRefreeze`** — the hook's action for it, and
  `TrackFreezeSection`'s `onForceRefreeze` prop. Both are `undefined` on hosts
  that predate the option (detected via `freezeTrack.length`) rather than
  silently degrading to an ordinary cache-reusing freeze, so a panel can hide
  the control instead of lying about what it does.
- **`TrackFreezeSection`** renders the override exactly where the trap lives —
  a freeze that claims to be current, or a live track whose cached stem would
  make the next freeze instant — and learned two new staleness labels,
  `sound` ("sound changed") and `animate` ("animation changed").

## 2.66.0 — Alt-tracks: interchangeable alternatives that rotate, not stack

Until now every track in a scene played simultaneously. **Alt-tracks** name the
other case: n tracks that are interchangeable variants of ONE part — a second
Lead with a different preset — equally good, filling the same role, and never
meant to sound together. The host rotates a group round-robin (one member per
loop cycle on loop-a) and the arranger receives the grouping so it staggers
members across an arrangement instead of layering them.

Membership is **first-class host state**, not panel scene-data: it lives on the
track rows (host Migration 080) precisely so the arranger can consume it. That
makes this the one group family the panel does not parse — the shell owns both
the model and the rendering.

- **`PluginTrackHandle.altGroupId` / `.altGroupOrder`** — membership + rotation
  order (lowest plays first, and is the member a render bakes) on every handle
  from `getPluginTracks` / `adoptSceneTracks`.
- **`host.groupTrackAlternatives(trackIds)`** — group ≥2 OWNED tracks of the
  active scene. Creates a group, or extends when the inputs touch exactly one
  existing group; rejects inputs spanning two groups (`VALIDATION_ERROR` —
  ungroup first). v1 is same-panel only.
- **`host.removeTrackAlternative(trackId)`** — leave a group; a lone remaining
  member dissolves it (one alternative is not an alternative).
- **`host.setAltGroupPinned(groupId, pinned)` / `host.getAltGroupPinStates()`**
  — hold the current member while the FULL mix keeps playing. Distinct from
  solo, which also pauses rotation but isolates what you hear. Transient
  playback state: it resets on relaunch and never affects renders.
- **`features.altTracks`** opts a panel in. No parser or renderer required —
  the shell renders the stacked bracket (member rows, a ● on whoever is
  audible, pin, per-member remove) and `TrackAlternativesSection` in the FX
  drawer's tab. Inert on hosts without the surface.
- **`TrackAlternativesSection`** is exported for direct use; `altGroupsFromTracks`
  / `altGroupCandidates` are the pure helpers behind it.

The ● is derived from runtime mute state rather than local state, so it tracks
what is actually sounding even when rotation advances from outside the panel.

Also fixes a long-standing drift: `PLUGIN_SDK_VERSION` had been stuck at
`2.55.0` while the package version moved on. Both now read 2.66.0.

First consumer is the Synth panel (`@signalsandsorcery/synth-generator`).

## 2.65.0 — Exact media properties for raw audio files

`PluginSampleInfo.durationSeconds` only covers files that were imported into
the sample library, so a panel resolving a one-shot straight out of a pack
folder had no way to learn how long it is. That blocks end-alignment: you
cannot place a riser so its natural end lands on the loop boundary without
knowing its duration first.

- **`host.getAudioFileInfo(filePath)` → `PluginAudioFileInfo`** —
  `durationSeconds` (decoded, not read off the header), `sampleRate`,
  `channels`. Backed by sas-audio-tool's analyze path.
- Rejects `VALIDATION_ERROR` when the file does not exist and `ENGINE_ERROR`
  when the audio tool is unavailable or cannot decode it. Treat any failure
  as "duration unknown" and degrade gracefully rather than blocking
  generation.
- Optional for older-host compat — feature-check
  `host.getAudioFileInfo?.(...)`.

First consumer is the Mix Assets panel (`@signalsandsorcery/mix-assets`),
which end-aligns risers via `startSec = loopEnd − sampleDuration`.

## 2.64.0 — Animate: the cross-track animation surface

The ownership model (`assertOwned`) blocks every per-track mutator on tracks a
plugin didn't create — correct for generator panels, fatal for a control-plane
panel whose whole job is animating OTHER panels' tracks. This release adds the
single sanctioned exception: a **declarative, capability-gated animate
surface**, built for the new Animate panel (`@signalsandsorcery/animate`).

- **Types**: `AnimationSpec` (`type` + `targets` (track DB ids) + `params` +
  optional `listen` sources), `AnimationType` (18-token wire vocabulary —
  pumper/autopan/tremolo/trance-gate, fades/dj-filter/riser/reverb-tail/
  delay-throw/washout, duck/sidechain-filter/keyed-gate/gap-filler,
  stutter/drunk-walk/breathe), `AnimationListenDerive` (all deterministic —
  MIDI onsets, ghost grids, or analysis of a cached offline source render;
  never live audio), `AnimateState`/`AnimationInfo`/`AnimateTrackRef`.
- **Host methods** (all optional — feature-gate on
  `typeof host.setAnimation === 'function'`): `getAnimateState`,
  `setAnimation` (full-spec upsert by `spec.id`; validates and pushes
  compiled engine configs; `VALIDATION_ERROR` on unsupported type, bad
  ranges, `targets ∩ listen.sources`, or a claimed (target, slot) — the
  error names the conflicting animation), `removeAnimation` (clears every
  pushed slot), `refreshAnimations` (system-facing re-push).
- **`PluginCapabilities.crossTrackAutomation`** — gates the four methods
  (`CAPABILITY_DENIED` otherwise). It does NOT unlock any direct per-track
  mutator; those stay `assertOwned`-gated. Granted to the built-in Animate
  panel only — treat further grants as a design smell, not a template.
- The wire vocabulary is deliberately a superset of what the host compiles
  today; unsupported types reject legibly so panel and host can version
  independently.

## 2.63.0 — FX parameter automation

Before this, **`setTrackVolumeAutomation` was the entire automation surface a
panel could reach** — volume only. A panel could not automate an FX parameter
at all, and there is no beat clock in the renderer to fake one with
(`onTransportEvent` fires only play/stop; `positionChange` is declared but
never emitted). Tempo-locked FX automation from a panel was simply impossible.

- **`PluginHost.setTrackFxAutomation?(trackId, category, curves)`** — write
  automation curves onto a track's built-in FX. `curves` maps parameter name to
  a `{ timeSeconds, value, curve? }` point list. Rides the engine's
  `plugin.setParameterAutomation`, so curves **re-read on loop wrap and bake
  into bounces** — a pattern authored across one loop repeats for free and
  survives into renders. An empty point array CLEARS that parameter.
  - The alias **`'dryWet'`** resolves to whichever parameter carries the
    category's mix (`'Wet Level'` for reverb, `'Mix proportion'` for delay), so
    the common case needs no knowledge of engine parameter names.
  - Chorus and phaser drive mix through plugin *state* rather than a parameter,
    so `'dryWet'` is rejected for those with a reason — never silently no-op'd.
  - Partial success is REPORTED (`{ written, skipped }`), not thrown: one bad
    parameter name must not discard the curves that resolved. A single
    requested curve that fails does throw.
- **`PluginHost.listTrackFxParameters?(trackId, category)`** — enumerate a
  built-in FX's automatable parameters (name, index, range, current value), with
  `isDryWet` marking what the alias resolves to.
- Feature-gate both on `typeof host.setTrackFxAutomation === 'function'`.

CAVEAT: curves are authored in SECONDS at the current tempo. After a BPM change
they no longer line up musically — re-push them. (`AutomationCurve` supports a
beat time-base; wiring it up is future work.)

## 2.53.0 — Panel-bus FX drag-to-reorder

- **`PluginHost.movePanelBusFx?(sceneId, fromFxIndex, toFxIndex)`** — move a
  bus FX to another slot in the chain. Both indices are
  `PanelBusFxEntry.index` values; splice semantics (the FX lands AT
  `toFxIndex`). Rides the engine's pre-existing `panelBus.reorderFx` (open
  editors closed first; Volume & Pan + the bus level meter stay pinned to
  the chain tail). Feature-gate on
  `typeof host.movePanelBusFx === 'function'`.
- **`PanelMasterStrip`**: FX chips drag-to-reorder when the new optional
  `onMoveFx` prop is provided — the same chip-drag interaction as the track
  drawer's 3rd-party FX (2.51.0). `usePanelBus` grows `fxReorderSupported` +
  `onMoveFx(fromFxIndex, toFxIndex)` (optimistic local reorder, converging
  reload); the panel-core shell wires it automatically, so panels pick this
  up with no per-panel changes.
- Durability: the host refreshes the per-panel bus blob after every move, so
  the new order survives reopen and `.sasproj` import.

## 2.52.0 — Panel-bus sidechain (kick→bass ducking)

- **`PluginHost.getPanelBusSidechain?(sceneId)` / `setPanelBusSidechain?(sceneId, amount, presetId)`**
  — the bus's "Duck" control: `amount` 0..1 (0 = off) + preset curve
  (`'subtle' | 'classic' | 'hard'`). The duck envelope is derived host-side
  from the scene's **kick MIDI onsets** (Kickstart-style gain shaping, not a
  compressor): muting kicks never breaks the pump, bounces bake it in, and
  new/regenerated kicks reshape it automatically. Reading state never engages
  the bus; the first `set` does. New type: **`PanelBusSidechainState`**
  (`engaged`, `amount`, `presetId`, `kickTrackCount`, `kickOnsetCount`).
- **`PanelMasterStrip`**: optional DUCK cluster (amount slider + preset
  select + "no kicks" hint), rendered only when the new `sidechain` props are
  provided. `usePanelBus` grows `sidechain`, `sidechainSupported`,
  `onSidechainAmountChange` (150 ms drag debounce, local echo) and
  `onSidechainPresetChange`.
- **`PanelFeatureFlags.busSidechain?`** — per-family opt-in; the shell
  additionally gates on host support, so the flag is inert on pre-2.52 hosts.
  The bass panel ships it first.

## 2.51.0 — Track external FX drag-to-reorder

- **`PluginHost.moveTrackExternalFx?(trackId, fromFxIndex, toFxIndex)`** —
  move a third-party insert to another slot in the track's chain. Both
  indices are `TrackExternalFxEntry.index` values; splice semantics (the FX
  lands AT `toFxIndex`). Only external inserts are movable or valid landing
  slots — never the instrument or built-ins; the engine additionally pins
  Volume & Pan to the chain tail and closes the track's open plugin editors
  before the move. Feature-gate on
  `typeof host.moveTrackExternalFx === 'function'`.
- **`TrackExternalFxSection`**: FX chips drag-to-reorder when the host
  supports the method (optimistic local reorder, converging reload —
  `useTrackReorder`'s HTML5 DnD idiom at chip size). `useTrackExternalFx`
  grows `reorderSupported` + `onMoveFx(fromFxIndex, toFxIndex)`.
- Durability: the host refreshes the per-track external-FX blob after every
  move, so the new order survives reopen and `.sasproj` import.

## 2.50.0 — Time signatures (types + utils; still dark)

- **`utils/time-signature.ts`** (new, exported from the root): meter parsing +
  conversions — `parseTimeSignature` / `tryParseTimeSignature`,
  `ALLOWED_TIME_SIGNATURES`, `isAllowedTimeSignature`, `barsToSeconds` /
  `barsToQn` / `denseGridLength`, `meterFamily` / `beatGrouping` /
  `strongSlots` / `finalCadenceSlotCount`, and `manifestSupportsMeter`
  (undeclared ⇒ 4/4-only; `'*'`; `'*/den'` denominator-family wildcards).
  Byte-identical twin of the app's `src/shared/utils/time-signature.ts`,
  pinned by the app's sdk-parity test.
- **`PluginManifest.supportedTimeSignatures?: string[] | '*'`** — declare the
  meters a plugin can author for. Absent ⇒ `['4/4']` (safe back-compat
  default). The host disables the panel and refuses content writes
  (`createTrack`, `writeMidiClip`, sample placement, stems, recording) with
  the new **`TIME_SIGNATURE_UNSUPPORTED`** `PluginErrorCode` on unsupported
  scene meters; read paths stay open.
- **`PluginSceneContext.timeSignature?: string`** — the scene's meter ("N/D");
  absent on older hosts ⇒ '4/4'. Also healed the `chordTiming` drift (the
  field existed only in the app's copy of the types).
- **`RecordingTargetInfo.timeSignature?: string`** + `bars` doc now references
  it (was "(4/4 assumed)"). `MusicalContext.timeSignature` documented as the
  SCENE's signature on hosts ≥ 2.50 (earlier hosts returned the project-level
  value). `fitSampleToScene` documented 4/4-only (library `duration_bars` are
  4/4-relative).
- **`crossfade-meta.buildCrossfadeVolumeCurves` / `fade-meta.buildFadeVolumeCurve`**
  gain an optional trailing `timeSignature?` param (omitted = 4/4-identical);
  durations now route through `barsToSeconds`.
- **panel-core**: new `meter.ts` helpers `panelClipEndSeconds` /
  `panelMaxBeats` / `panelMeter` / `panelQuarterNotesPerBar`;
  `useGeneratorPanelCore` + `useTransitionOps` compute clip `endTime` / note
  clamps from `MusicalContext.timeSignature` and thread the meter into the
  fade/crossfade automation curves.
- **panel-core `meter-prompt.ts`** (new): `buildPluginMeterGuidance(ts)` →
  `{ rhythm, grouping, barArithmetic }` — per-meter-family musical guidance
  for plugin LLM prompts (waltz no-backbeat 3/4, 6/8 second-pulse backbeat +
  threes, 12/8 shuffle pulses, odd/asymmetric group-start anchoring with the
  grouping stated, 2/4 march, 9/8 three pulses), plus the prompt-ready
  `formatPluginMeterGuidance(ts)` renderer. **'4/4' returns EMPTY strings** —
  plugins keep their 4/4 prompts byte-identical and only append guidance on
  non-4/4 scenes.
- **Piano-roll meter wiring**: `GeneratorTrackState.editBeatsPerBar` (quarter
  notes per bar; default 4) threads through `GeneratorPanelShell` →
  `TrackRow.editBeatsPerBar` → `TrackDrawer.editBeatsPerBar` →
  `PianoRollEditor.beatsPerBar`, set from the scene meter on edit-load
  (`panelQuarterNotesPerBar`). Direct `TrackRow`/`TrackDrawer` users omit the
  prop and keep today's 4-qn grid.
- **`GeneratorPanelAdapter.buildSystemPrompt(validRoles, timeSignature?)`** —
  the core now passes the scene meter to the family system prompt (incl. the
  crossfade/fade inpaint calls); implementations may ignore the new optional
  parameter, so existing adapters compile unchanged.
- **`PianoRollEditor.beatsPerBar`** doc corrected: the prop is QUARTER-NOTES
  per bar (pass `parseTimeSignature(ts).quarterNotesPerBar`; fractional 3.5
  for 7/8 is safe — geometry is float-safe, no integer loops).
- Repo now has its own jest suite (`npm test`): time-signature util, meter
  cases for the curve builders, panel-core meter helpers.
- Internal version drift healed: `src/constants/sdk-version.ts` said 2.46.0
  while package.json said 2.49.0; both now 2.50.0.

With every scene in 4/4 and no manifest declaring `supportedTimeSignatures`,
every addition above is observably inert.

## 2.49.0 — Pack size variants + linked-broadcast progress

- `SamplePackPublicInfo.installedSizeBytes?` + `variants?` (small/large);
  `startSamplePackDownload(packId, variant?)`.
- `DrumKit.restore?` / `InstrumentSampler.restore?` — replaying persisted
  sounds on load is not a sound edit (freeze stays intact).
- panel-core linked-broadcast progress surface; VolumeSlider thumb fix.

## 2.48.0 — Ensemble instrumentation axis + group collapse & link-sounds

- ensemble-core instrumentation modes (strings / horns / winds).
- panel-core `CollapsibleGroup` + 🔗 link-sounds. No new host surface.

## 2.47.1 — Freeze badge refresh

- `useTrackFreeze` listens for the workstation's `sas:freeze-changed` window
  event so batch freezes update mounted badges/tabs.

## 2.47.0 — Track freeze badge + lifted hook

- `useTrackFreeze` hook + TrackRow ❄ badge (feature-detects the 2.46.0 host
  freeze trio; old hosts render nothing).

## 2.46.0 — Track freeze drawer tab

- `TrackFreezeSection` + host freeze trio (`getTrackFreezeState` /
  `freezeTrack` / `unfreezeTrack`).
