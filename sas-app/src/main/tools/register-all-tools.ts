/**
 * Register All Tools
 *
 * Initializes the ToolRegistry with all migrated tool definitions.
 * Called once at app startup, replacing the MCP child process.
 */

import { ToolRegistry } from '../services/tool-registry';
import type { ToolDefinition, ToolScope } from '../../shared/types/tool-registry.types';
import { toolSearchDefinition } from '../services/tool-search';
// S-392 (chat-to-DAW M0): runs (spans of the intent log) + the skills corpus on every door.
import { runTools } from './run-tools';
import { skillTools } from './skill-tools';
import { composeSceneTool } from '../workflows/compose-scene-tool';
import { composeContractTool } from '../workflows/compose-contract-tool';
import { addInstrumentTool } from '../workflows/add-instrument-tool';
import { generateTrackTool } from '../workflows/generate-track-tool';
import { playSceneTool } from '../workflows/play-scene-tool';
import { sceneTools } from './scene-operations';
import { transportTools } from './transport-controls';
import { trackTools } from './track-operations';
import { trackAlternativesTools } from './track-alternatives-tools';
import { trackImportTools } from './track-import-tools';
import { midiGenerationTools } from './generation-midi-tools';
// Piano-roll parity (Phase 2): live engine-state note read + full-replace
// note write, sharing the panels' midi-clip-write-service.
import { midiClipTools } from './midi-clip-tools';
// Drum-kit selection (Phase 2): put a SPECIFIC sample on a drum track's
// single-sound sampler via the extracted drum-kit-service.
import { drumKitTools } from './drum-kit-tools';
import { fxChainTools } from './fx-chain-tools';
import { rackTools } from './rack-operations';
import { presetTools } from './preset-tools';
import { trackFreezeTools } from './track-freeze-tools';
import { busTools } from './bus-tools';
import { animateTools } from './animate-tools';
import { sweepTools } from './sweep-tools';
import { riserTools } from './riser-tools';
import { fillTools } from './fill-tools';
import { soundHistoryTools } from './sound-history-tools';
import { panelGroupTools } from './panel-group-tools';
// Universal Domain Handle — Phase 1: selector-based FX-instance tools
// ("remove the reverb from bass", "bypass the eq on lead").
import { fxTools } from './fx-tools';
import { projectTools } from './project-tools';
import { jobTools } from './job-tools';
import { musicalContextTools } from './musical-context-tools';
import { anchorMixTools } from './anchor-mix-tools';
import { exportTools } from './export-audio';
import { sampleTools } from './sample-tools';
import { sampleScanTools } from './sample-scan-tools';
import { audioBridgeTools } from './audio-bridge-tools';
import { deckTools } from './deck-operations';
// Clip-launcher controls (D-674: the loop-b queue tools and the performance stack are retired, RETIRED_TOOLS).
import { clipLauncherTools } from './clip-launcher-tools';
// Deck content loading (extracted deck-load-service) — Phase 4.5.
import { deckLoadTools } from './deck-load-tools';
// Audio capture (recording_start approval-gated) — Phase 4.3.
import { recordingTools } from './recording-tools';
import { previewReleaseTools } from './preview-release-tools';
// Ableton Live handoff bundles (async jobs, approval-gated) — Phase 4.4.
import { abletonExportTools } from './ableton-export-tools';
// Cloud Arranger Freeze & Push (async job) — arranger-blueprint.md Phase 0.
import { arrangerTools } from './arranger-tools';
import { arrangementTools } from './arrangement-tools';
import { arrangementEditTools } from './arrangement-edit-tools';
import { arrangementKickTools } from './arrangement-kick-tools';
import { lyricsTools } from './lyrics-tools';
import { arrangementExportTools } from './arrangement-export-tools';
import { songPublishTools } from './song-publish-tools';
import { songVisualsTools } from './song-visuals-tools';
import { songTransitionTools } from './song-transition-tools';
// .sas document model: save / save-as / delete (approval-gated) — Phase 4.1b.
import { projectDocumentTools } from './project-document-tools';
// Backup integrity verification (read-only) — verify a .sasproj without importing.
import { projectIntegrityTools } from './project-integrity-tools';
// Render-cache visibility + invalidation — Phase 5a.
import { renderCacheTools } from './render-cache-tools';
// Performance-stack CRUD — Phase 5a.
// Sample-track / library / audio-track coverage — Phase 5a.
import { sampleLibraryTools } from './sample-library-tools';
// Sample-pack download management — Phase 5a.
import { packTools } from './pack-tools';
import { fxRackTools } from './fx-rack-tools';
import { pluginManagementTools } from './plugin-management-tools';
// Phase 5: user-imported sample packs (scan → import → list/usage → remove).
import { userSampleTools } from './user-sample-tools';
// Phase 5: Lyria audio-texture generation (async job, scene-scoped).
import { audioTextureTools } from './audio-texture-tools';
import { audioRoutingTools } from './audio-routing-tools';
import { masterMonitorTools } from './master-monitor-tools';
import { metronomeTools } from './metronome-tools';
import { generationBulkTools } from './generation-bulk-tools';
import { devtoolsTools } from './devtools-tools';
// Track reconciliation — engine↔DB ghost-track scan + surface (Troubleshooting).
import { reconcileTools } from './reconcile-tools';
// Transition Designer (Phase T): crossfade pairs / orphan fades / removal
// inside transition scenes. Project-scoped (they span from/target/transition
// scenes) + deferred (reached via tool_search / chat promotion).
import { transitionDesignerTools } from './transition-designer-tools';
// Capability tools (Phase 7): filesystem + shell, each gated by user consent.
import { fsTools } from './fs-tools';
import { shellTools } from './shell-tools';
// Audio analysis: wraps audio-feature-service so the agent can "listen" to
// rendered previews and reason about objective characteristics (BPM, etc).
import { audioAnalysisTools } from './audio-analysis-tools';
// Stem splitting: wraps stem-split-service (bundled Demucs htdemucs) so
// the agent can decompose a reference WAV into vocals/drums/bass/other for
// per-stem analysis. Phase A of the closed-loop mixing direction.
import { stemTools } from './stem-tools';
// S-390: the visible command layer — ui.* commands as tools + ui_view_state / ui_find / ui_screenshot (all deferred).
import { uiTools } from './ui-command-tools';
// Project notes: persistent freeform journal per project (Migration 065).
// Powers the "Project Journal" feature (Phase 1.1) — agent maintains a
// creative-decision log readable across sessions.
import { notesTools } from './notes-tools';
// S-388: the goal ledger — goals, decisions, scope claims, memories, the deterministic briefing.
import { goalTools } from './goal-tools';
// User settings (electron-store) — write-allowlisted, read-redacted (Phase 4.1).
import { settingsTools } from './settings-tools';
import { appCareTools } from './app-care-tools';
// Read primitives: SQL + system health. These give the agent Claude-Code-style
// reach for arbitrary state questions ("how many AI tracks in scene X",
// "is the system performing well") without a curated tool per question shape.
import { dbTools } from './db-tools';
import { systemTools } from './system-tools';
import { pluginHostTools } from './plugin-host-tools';
// Phase 5: plan-as-artifact + checkpoint surface
import { inspectTools } from './inspect-tools';
import { planTools } from './plan-tools';
import { previewTools } from './preview-tools';
import { historyTools } from './history-tools';
// S-487 (L5 S4): the core project's document + intent-log reads (core-only: hidden and refused on legacy projects).
import { coreDocumentTools } from './core-document-tools';
import { coreUiParityTools } from './core-ui-parity-tools';
import { coreSampleTools } from './core-sample-tools';
import { panelDuplicateTools } from './panel-duplicate-tool';
// Producer-harness verify leg: render → analyze → contract verdict in one
// call. Scene-scoped + auto-bound + NON-deferred — the chat agent's default
// surface includes it so "check it sounds right" is a single tool call.
import { auditionTools } from './audition-tools';
import { measurementTools } from './measurement-tools';
// Phase 5C: creative composites (plan-emitters + read-only summary).
import { make_beat } from '../workflows/creative/make-beat';
import { summarize_project } from '../workflows/creative/summarize-project';
import { revise_track } from '../workflows/creative/revise-track';
import { revise_scene } from '../workflows/creative/revise-scene';

// -----------------------------------------------------------------------------
// Scope / auto-bind policy (see plan §2). Kept in this file rather than on
// every tool definition so the policy is legible in one place and new tools
// don't accidentally leak into scene-chat.
// -----------------------------------------------------------------------------

/**
 * Tools that live in a scene-scoped category but are actually project-level.
 *
 * scene_delete and scene_move_track stay scope='scene' because they take an
 * explicit sceneId / targetSceneId and are NOT in AUTO_BIND_SCENE_ID — so
 * they won't be re-bound to the active scene. Keeping them scene-scoped lets
 * the chat-plugin's default surface (`host.listAppTools({ scope: 'scene' })`)
 * reach them naturally, which the user demonstrated is the right ergonomic.
 *
 * Current overrides:
 *   - create_transition_scene — spans TWO scenes (from + to); binding it to
 *     the active scene would be meaningless. NOT deferred: transitions are a
 *     first-class ask ("make a transition from Verse to Drop").
 *   - transition_add_crossfade / transition_add_fade / transition_remove —
 *     Transition Designer tools span the from/target/transition scenes;
 *     AUTO_BIND_SCENE_ID would wrongly rebind them to the active scene.
 *     All three are deferred on their definitions.
 */
const PROJECT_SCOPE_OVERRIDES = new Set<string>([
  'create_transition_scene',
  'transition_add_crossfade',
  'transition_add_fade',
  'transition_move',
  'transition_remove',
]);

/**
 * Scene-scoped tools that take a `sceneId` param and should always operate on
 * the active scene. `executeAppTool` overrides the caller's sceneId for these.
 * Scene-navigation tools (scene_create, scene_activate, scene_queue) are
 * excluded — they need the caller to choose which scene to target.
 */
const AUTO_BIND_SCENE_ID = new Set<string>([
  'scene_get_tracks',
  'scene_add_track',
  'scene_set_mute',
  'export_audio',
  'play_scene',
  // Phase 5: textures belong to the scene the user is looking at — the
  // musical-context defaults (bpm/key/bars) come from that scene.
  'audio_texture_generate',
]);

function applyPolicy(tools: ToolDefinition[], defaultScope: ToolScope): ToolDefinition[] {
  return tools.map((t): ToolDefinition => {
    const scope: ToolScope = PROJECT_SCOPE_OVERRIDES.has(t.name)
      ? 'project'
      : (t.scope ?? defaultScope);
    const autoBindSceneId =
      scope === 'scene' && AUTO_BIND_SCENE_ID.has(t.name) ? true : t.autoBindSceneId;
    return { ...t, scope, autoBindSceneId };
  });
}

/**
 * S-387 (manifest `category`): tag a registration family with its name. A tool that sets its own category keeps it.
 * Tags the definitions themselves, so the registerAll call shapes stay as they were.
 */
function withCategory(tools: ToolDefinition[], category: string): ToolDefinition[] {
  return tools.map((t: ToolDefinition): ToolDefinition => (t.category !== undefined ? t : { ...t, category }));
}

/**
 * Register every tool with the shared ToolRegistry singleton.
 * Safe to call multiple times — ToolRegistry.register() warns on overwrites.
 *
 * Progressive disclosure (Section 23.4): tools flagged with `deferLoading:
 * true` are registered here but hidden from the default listTools() /
 * /api/v1/actions response. The `tool_search` tool (always visible) lets
 * the agent discover them on demand.
 */
export function registerAllTools(): void {
  const registry = ToolRegistry.getInstance();

  // Scene-scoped categories (visible to scene-chat). `applyPolicy` patches
  // the project-level outliers and marks auto-bind targets.
  registry.registerAll(applyPolicy(withCategory(sceneTools, 'scene'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(transportTools, 'transport'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(trackTools, 'track'), 'scene'));
  // Alt-track groups — round-robin alternatives (Migration 080); same
  // alt-track-group-service core as the SDK 2.66.0 host methods.
  registry.registerAll(applyPolicy(withCategory(trackAlternativesTools, 'trackAlternatives'), 'scene'));
  // Cross-scene track import — surfaced on the default agent surface (reads a
  // non-active source scene). Pairs with dsl_import_sound (sound-only copy).
  registry.registerAll(applyPolicy(withCategory(trackImportTools, 'trackImport'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(midiGenerationTools, 'midiGeneration'), 'scene'));
  // Piano-roll parity (Phase 2). Scene-scoped, default surface — the chat
  // agent's read → transform → write loop (midi_read_notes /
  // midi_write_notes) must be reachable without tool_search.
  registry.registerAll(applyPolicy(withCategory(midiClipTools, 'midiClip'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(generationBulkTools, 'generationBulk'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(fxChainTools, 'fxChain'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(rackTools, 'rack'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(fxRackTools, 'fxRack'), 'scene'));
  // Preset shuffle/set/list — the UI 🎲 button plus its by-name sibling.
  // Scene-scoped because each operates on a single track in the active scene
  // (dsl_list_presets is deferred on its definition).
  registry.registerAll(applyPolicy(withCategory(presetTools, 'preset'), 'scene'));
  // Track freeze (deep-freeze-and-export.md Phase 1) — fader-neutral stem
  // substitution on one track; scene_freeze is the batch twin (deferred on
  // its definition). Scene-scoped: each targets tracks in the active scene.
  registry.registerAll(applyPolicy(withCategory(trackFreezeTools, 'trackFreeze'), 'scene'));
  // Panel mix-bus (docs/panel-bus.md §13) — inspect + mixer + FX chain on a
  // panel's summed output. Scene-scoped: every op targets the active scene's
  // bus for one panel. Routed through the plugin-host invoke chain so agents
  // execute the SAME host methods as the panel UI.
  registry.registerAll(applyPolicy(withCategory(busTools, 'bus'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(animateTools, 'animate'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(sweepTools, 'sweep'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(riserTools, 'riser'), 'scene'));
  // Drum-kit selection (Phase 2) — scene-scoped, deferred on the definition
  // (tool_search reaches it; the shuffle skills cover the random-pick path).
  registry.registerAll(applyPolicy(withCategory(drumKitTools, 'drumKit'), 'scene'));
  // Manual fill + MIDI stutter/reverse gestures. Scene-scoped: generate_fill
  // adds a NEW sibling drum track to the active scene; stutter/reverse rewrite
  // a single active-scene track's MIDI in place. Never auto-fire — explicit
  // tool calls only.
  registry.registerAll(applyPolicy(withCategory(fillTools, 'fill'), 'scene'));
  // Per-track sound history: list / restore-rollback / favorite / cross-scene
  // sound import. Scene-scoped — each operates on a single active-scene track.
  registry.registerAll(applyPolicy(withCategory(soundHistoryTools, 'soundHistory'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(panelGroupTools, 'panels'), 'scene'));
  // Selector-driven FX-instance tools. Scene-scoped because they operate on
  // a single plugin in the active scene's track rack.
  registry.registerAll(applyPolicy(withCategory(fxTools, 'fx'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(musicalContextTools, 'musicalContext'), 'scene'));
  // Verify leg — sets its own scope:'scene' + autoBindSceneId on the def.
  registry.registerAll(applyPolicy(withCategory(auditionTools, 'audition'), 'scene'));
  // Anchor Mix — measure one reference track, then move every fader in the
  // scene by the same dB delta. Scene-scoped: the census and the move are
  // both bounded by the active scene.
  registry.registerAll(applyPolicy(withCategory(anchorMixTools, 'anchorMix'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(exportTools, 'export'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(sampleTools, 'sample'), 'scene'));
  registry.registerAll(applyPolicy(withCategory(audioBridgeTools, 'audioBridge'), 'scene'));
  // Lyria audio-texture generation (Phase 5) — scene-scoped + auto-bound so
  // the texture's musical context (bpm/key/bars) tracks the active scene;
  // deferred on the definition (reach via tool_search).
  registry.registerAll(applyPolicy(withCategory(audioTextureTools, 'audioTexture'), 'scene'));
  // S-591C: the legacy arranger cloud sync tools (arrangement_sync_status/_sync/_import_proposal/_share) are removed (RETIRED_TOOLS).
  // D-686: the MatterGraph spike tools (mattergraph_render_track/_list_skins/_save_skin) are retired (RETIRED_TOOLS).
  // Sample-scan tools — directory walking + MIR filtering. Project-scoped
  // because they don't depend on (or touch) an active scene; the active
  // scene is irrelevant to scanning ~/Music or importing matches into the
  // global sample library.
  registry.registerAll(withCategory(sampleScanTools, 'sampleScan'), { scope: 'project' });

  // Project-scoped categories — hidden from scene-chat.
  registry.registerAll(withCategory(projectTools, 'project'), { scope: 'project' });
  // Job tools are intentionally NOT scope-restricted — async tracking is
  // global and the agent needs them visible on every default surface.
  registry.registerAll(withCategory(jobTools, 'job'), { scope: 'project' });
  registry.registerAll(withCategory(deckTools, 'deck'), { scope: 'project' });
  registry.registerAll(withCategory(clipLauncherTools, 'clipLauncher'), { scope: 'project' });
  registry.registerAll(withCategory(deckLoadTools, 'deckLoad'), { scope: 'project' });
  registry.registerAll(withCategory(recordingTools, 'recording'), { scope: 'project' });
  // S-871 P12 (D-671): what the preview does not do yet (the headless door to Settings' list and the release notes)
  registry.registerAll(withCategory(previewReleaseTools, 'app'), { scope: 'project' });
  registry.registerAll(withCategory(abletonExportTools, 'abletonExport'), { scope: 'project' });
  // Cloud Arranger Freeze & Push — project-scoped (renders every scene),
  // deferred on the definition (reach via tool_search; niche until the
  // arranger web app ships).
  registry.registerAll(withCategory(arrangerTools, 'arranger'), { scope: 'project' });
  // S-060: the LOCAL arrangement (seed / play / stop / status).
  registry.registerAll(withCategory(arrangementTools, 'arrangement'), { scope: 'project' });
  // S-061: editing the LOCAL arrangement (agent parity with the timeline editor).
  registry.registerAll(withCategory(arrangementEditTools, 'arrangementEdit'), { scope: 'project' });
  // S-406: the song's words (the arrangement's lyric document) and their take pins.
  registry.registerAll(withCategory(lyricsTools, 'lyrics'), { scope: 'project' });
  // S-270: Normalize kick levels + a hand-set scene level (the arranger's button, for agents).
  registry.registerAll(withCategory(arrangementKickTools, 'arrangementKick'), { scope: 'project' });
  // S-062: the LOCAL arrangement's final export (Mix / master / stems / Ableton).
  registry.registerAll(withCategory(arrangementExportTools, 'arrangementExport'), { scope: 'project' });
  // The transitions between the arrangement's scenes, which go into its song file.
  registry.registerAll(withCategory(songTransitionTools, 'songTransition'), { scope: 'project' });
  registry.registerAll(withCategory(songPublishTools, 'songPublish'), { scope: 'project' });
  registry.registerAll(withCategory(songVisualsTools, 'songVisuals'), { scope: 'project' });
  // S-065: the LOCAL arrangements' cloud sync (status, toggle, import a proposal, share).
  registry.registerAll(withCategory(projectDocumentTools, 'projectDocument'), { scope: 'project' });
  registry.registerAll(withCategory(projectIntegrityTools, 'projectIntegrity'), { scope: 'project' });
  registry.registerAll(withCategory(renderCacheTools, 'renderCache'), { scope: 'project' });
  registry.registerAll(withCategory(sampleLibraryTools, 'sampleLibrary'), { scope: 'project' });
  registry.registerAll(withCategory(packTools, 'pack'), { scope: 'project' });
  // User-imported sample packs (Phase 5) — project-scoped like the stock
  // pack tools (the library is project-independent); every tool deferred on
  // its definition, scan/import consent-gated inside their handlers.
  registry.registerAll(withCategory(userSampleTools, 'userSample'), { scope: 'project' });
  registry.registerAll(withCategory(pluginManagementTools, 'pluginManagement'), { scope: 'project' });
  registry.registerAll(withCategory(audioRoutingTools, 'audioRouting'), { scope: 'project' });
  registry.registerAll(withCategory(masterMonitorTools, 'masterMonitor'), { scope: 'project' });
  registry.registerAll(withCategory(metronomeTools, 'transport'), { scope: 'project' });
  registry.registerAll(withCategory(devtoolsTools, 'devtools'), { scope: 'project' });
  // Track reconciliation — deferred (reach via tool_search): a buried recovery
  // capability for ghost engine tracks with no UI row. Pairs with the Settings
  // → Troubleshooting panel + the automatic heal driver.
  registry.registerAll(withCategory(reconcileTools, 'reconcile'), { scope: 'project' });
  // Transition Designer (Phase T) — project scope via PROJECT_SCOPE_OVERRIDES,
  // deferLoading on each definition (chat promotion + tool_search reach them).
  registry.registerAll(applyPolicy(withCategory(transitionDesignerTools, 'transitionDesigner'), 'project'));

  // Capability tools — filesystem + shell. Project-scoped (they operate
  // outside the music app entirely). Every operation gates on
  // `requireConsent()` so the user explicitly approves each call.
  registry.registerAll(withCategory(fsTools, 'fs'), { scope: 'project' });
  registry.registerAll(withCategory(shellTools, 'shell'), { scope: 'project' });
  // Audio analysis — gated by consent like fs/shell since it reads files
  // outside the music-app sandbox. Project-scoped: can analyze any path
  // the user-approved, not bound to an active scene.
  registry.registerAll(withCategory(audioAnalysisTools, 'audioAnalysis'), { scope: 'project' });
  // Stem splitting — same consent model as audio analysis. Decomposes any
  // user-approved audio file into 4 stems via the bundled Demucs binary.
  // Heavy (30s-5min); per-call consent surfaces the cost.
  registry.registerAll(withCategory(stemTools, 'stem'), { scope: 'project' });
  // Project notes — in-DB freeform journal. Project-scoped (per-project body).
  registry.registerAll(withCategory(notesTools, 'notes'), { scope: 'project' });
  // Goal ledger (S-388) — project-scoped (one ledger per project), all deferred:
  // reached through tool_search and the `sas goal …` / `sas memory …` commands.
  registry.registerAll(withCategory(goalTools, 'goal'), { scope: 'project' });
  // S-389 (Chat-to-DAW M0): the judge — sas_measure + sas_verify_outcome. Project-scoped (the CLI /
  // HTTP door is M0's agent door; the in-app chat's scene surface is unchanged), on the default list.
  registry.registerAll(withCategory(measurementTools, 'measurement'), { scope: 'project' });
  // User settings — deferred (reach via tool_search); allowlist enforced
  // inside the handlers.
  registry.registerAll(withCategory([...settingsTools, ...appCareTools], 'settings'), { scope: 'project' });
  // S-390: the visible command layer (ui_* tools perform on screen through the CommandGateway; deferred).
  registry.registerAll(withCategory(uiTools, 'ui'), { scope: 'project' });

  // Read primitives. Tagged scope='scene' for the same reason `tool_search`
  // is — they're always-visible on the chat-plugin's default surface.
  // Semantically they operate above scene scope (db_query and
  // system_get_health are app-wide), but the chat-plugin's scope filter is
  // what gates default visibility; scene-tagging is the "always-on"
  // affordance. Read-only and side-effect-free, so scene-safe.
  registry.registerAll(withCategory(dbTools, 'db'), { scope: 'scene' });
  // S-533: the engine core's plugin host rides in the system group (always visible, like system_get_health).
  // plugin_host_status is read-only; plugin_host_restart is NOT (it respawns the host, refuses a running one without
  // force, and declares its plugin-host:changed): an exception to the read-only note above.
  registry.registerAll(withCategory([...systemTools, ...pluginHostTools], 'system'), { scope: 'scene' });

  // Always-visible discovery tool for deferred capabilities (scene-safe).
  registry.register({ ...toolSearchDefinition, category: 'discovery', scope: 'scene' });

  // Composite tools — scene-scoped by default.
  registry.register({ ...composeSceneTool, category: 'workflow', scope: 'scene' });
  // Two-phase composite: create scene + LLM contract, no tracks. Pairs
  // with add_instrument for the deliberate "contract first, then
  // instruments" flow. Scene-scoped because it makes the new scene the
  // active one (same UX as scene_create via createSceneWithEngine).
  registry.register({ ...composeContractTool, category: 'workflow', scope: 'scene' });
  registry.register({ ...addInstrumentTool, category: 'workflow', scope: 'scene' });
  // generate_track is project-scoped — it auto-creates the scene if one
  // isn't active, so the binding can't be assumed before the call.
  registry.register({ ...generateTrackTool, category: 'workflow', scope: 'project' });
  registry.register({ ...playSceneTool, category: 'workflow', scope: 'scene', autoBindSceneId: true });

  // Phase 5: load-bearing primitives for the inspect → plan → validate
  // → apply → preview → undo loop. All project-scoped — they operate
  // across scenes and are surfaced as the default agent toolkit.
  registry.registerAll(withCategory(inspectTools, 'inspect'), { scope: 'project' });
  registry.registerAll(withCategory(planTools, 'plan'), { scope: 'project' });
  registry.registerAll(withCategory(previewTools, 'preview'), { scope: 'project' });
  // S-487: the core-only document reads ride the history group (hidden and refused on legacy projects).
  // S-573 (D-475): + the contract submit and a panel's add-track on projects made with the new engine (core-only, like
  // the document reads), in the same group
  registry.registerAll(
    // S-577 (D-475): + placing audio on a panel's track (core-only)
    [...withCategory([...historyTools, ...coreDocumentTools], 'history'), ...withCategory([...coreUiParityTools, ...coreSampleTools], 'coreUi'), ...withCategory(panelDuplicateTools, 'track')],
    { scope: 'project' }
  );

  // Phase 5C: creative composites. `make_beat` emits a scene_create plan;
  // `revise_track` / `revise_scene` emit revision plans (the latter
  // eagerly expands into N concrete dsl_generate_midi steps before
  // validation, sidestepping the synthetic scene_revise step type);
  // `summarize_project` is read-only prose.
  //
  // Scope:
  //   - revise_track / revise_scene → 'scene'. These are the chat-plugin's
  //     primary "now change it" entry points; scoping them as 'scene' puts
  //     them on host.listAppTools({scope:'scene'}) without tool_search.
  //     revise_scene defaults sceneId to the active scene in its own
  //     handler, so panel-tools' sceneId injection (which only fills in
  //     when the caller didn't supply one) is safe.
  //   - summarize_project stays 'project' — it's cross-scene by definition.
  //   - make_beat → 'scene' BUT `deferLoading: true`. The chat agent
  //     should reach compose_scene for "make me X" prompts; the unification
  //     mandate (~/.claude/plans/mossy-humming-micali.md) means there is
  //     ONE canonical scene-creation path on the chat surface. make_beat
  //     remains in the registry for CLI / MCP / programmatic callers that
  //     want the plan-as-artifact preview (planOnly mode); it surfaces
  //     via tool_search but is hidden from `listAppTools` and
  //     `/api/v1/actions` by default.
  registry.register({ ...make_beat, category: 'creative', scope: 'scene', deferLoading: true });
  registry.register({ ...revise_track, category: 'creative', scope: 'scene' });
  registry.register({ ...revise_scene, category: 'creative', scope: 'scene' });
  registry.register({ ...summarize_project, category: 'creative', scope: 'project' });

  // S-392: runs + skills (all deferred; one register() per tool keeps the registerAll family count unchanged).
  for (const tool of runTools) registry.register({ ...tool, category: 'run', scope: 'project' });
  for (const tool of skillTools) registry.register({ ...tool, category: 'skill', scope: 'project' });

  console.log(`[ToolRegistry] Registered ${registry.size} tools`);
}
