/**
 * Built-in Plugin Registration
 *
 * Registers the built-in plugins programmatically at startup, before the
 * filesystem-based PluginLoader scans for external plugins. Same interface
 * boundary as externals — no packaging overhead during development.
 *
 * Enabled-state precedence:
 *   1. Persisted value in the `plugins` DB table (if a row exists — set
 *      by a previous user toggle).
 *   2. The `defaultEnabled` on each entry below (true for mature plugins
 *      shipped to everyone; false for plugins we want users to opt in to).
 *
 * Setting `defaultEnabled: false` means the plugin registers but does not
 * activate at startup — it appears in the plugins panel toggled off.
 * Once the user toggles it on, the IPC handler persists that choice to the
 * DB and it stays on across restarts (see `plugin-enabled-store.ts`).
 */

import { PluginRegistry } from '../main/services/plugin-registry';
import { PluginHostImpl } from '../main/services/plugin-host-impl';
import { getPersistedEnabled } from '../main/services/plugin-enabled-store';
import { getPersistedSortOrder } from '../main/services/plugin-sort-order-store';
// Every generator plugin lives in its own repo, consumed as an npm package via
// file:../<repo> (same pattern as sas-plugin-sdk). Each exports both its plugin
// class AND its manifest from the package root. (W9 — no in-tree built-ins.)
import { ChatPanelPlugin, chatManifest } from '@signalsandsorcery/chat-plugin';
import { SynthGeneratorPlugin, synthManifest } from '@signalsandsorcery/synth-generator';
import { BassGeneratorPlugin, bassManifest } from '@signalsandsorcery/bass-generator';
import { EnsembleGeneratorPlugin, ensembleManifest } from '@signalsandsorcery/ensemble-generator';
import { Text2VoiceGeneratorPlugin, text2voiceManifest } from '@signalsandsorcery/text2voice-generator';
import { FreesoundPlugin, freesoundManifest } from '@signalsandsorcery/freesound';
import { ArpGeneratorPlugin, arpManifest } from '@signalsandsorcery/arp-generator';
import { PadGeneratorPlugin, padManifest } from '@signalsandsorcery/pad-generator';
import { LoopsPlugin, loopsManifest } from '@signalsandsorcery/loops';
import { Prompt2AudioPlugin, prompt2AudioManifest } from '@signalsandsorcery/prompt2audio';
import { StemsPlugin, stemsManifest } from '@signalsandsorcery/stems';
import { RecorderPlugin, recorderManifest } from '@signalsandsorcery/recorder';
import { DrumGeneratorPlugin, drumManifest } from '@signalsandsorcery/drum-generator';
import { InstrumentGeneratorPlugin, instrumentManifest } from '@signalsandsorcery/instrument-generator';
import { AnimatePlugin, animateManifest } from '@signalsandsorcery/animate';
import { MixAssetsPlugin, mixAssetsManifest } from '@signalsandsorcery/mix-assets';
import { awaitClarification } from '../main/ipc-chat-plugin';
import type { GeneratorPlugin, PluginManifest } from '../shared/types/plugin-sdk.types';

/**
 * Register all built-in plugins with the PluginRegistry.
 * Call this during app startup after the music engine is initialized.
 *
 * @param projectId - The currently bound project ID (if any)
 */
export async function registerBuiltinPlugins(projectId?: string): Promise<void> {
  const registry = PluginRegistry.getInstance();

  const builtins: Array<{
    plugin: InstanceType<
      | typeof StemsPlugin
      | typeof Prompt2AudioPlugin
      | typeof LoopsPlugin
      | typeof SynthGeneratorPlugin
      | typeof BassGeneratorPlugin
      | typeof EnsembleGeneratorPlugin
      | typeof ArpGeneratorPlugin
      | typeof PadGeneratorPlugin
      | typeof DrumGeneratorPlugin
      | typeof InstrumentGeneratorPlugin
      | typeof RecorderPlugin
      | typeof ChatPanelPlugin
      | typeof AnimatePlugin
      | typeof MixAssetsPlugin
      | typeof Text2VoiceGeneratorPlugin
      | typeof FreesoundPlugin
    >;
    manifest: PluginManifest;
    sortOrder: number;
    /** Initial enabled state when no DB row exists yet. */
    defaultEnabled: boolean;
  }> = [
    {
      plugin: new DrumGeneratorPlugin(),
      manifest: drumManifest as PluginManifest,
      sortOrder: 0,
      defaultEnabled: true,
    },
    {
      // Pitched-instrument plugin (Phase 0.6+). Sister to the drum generator
      // but uses the multi-zone sampler path. Ships enabled by default —
      // pairs with the drum generator as the second of the two sample-based
      // generators users see on first launch. When no sample library is
      // present on disk the panel cleanly degrades to an "empty library"
      // state rather than erroring.
      plugin: new InstrumentGeneratorPlugin(),
      manifest: instrumentManifest as PluginManifest,
      sortOrder: 1,
      defaultEnabled: true,
    },
    {
      plugin: new SynthGeneratorPlugin(),
      manifest: synthManifest as PluginManifest,
      sortOrder: 2,
      defaultEnabled: true,
    },
    {
      // Dedicated bassline generator (mechanical multi-voice split — typically
      // 1–3 voices, no upper bound). Sits right after the synth panel it
      // specializes; shares the SDK panel-core.
      plugin: new BassGeneratorPlugin(),
      manifest: bassManifest as PluginManifest,
      sortOrder: 3,
      defaultEnabled: true,
    },
    {
      // Ensemble arranger (counterpoint): ONE schema-forced LLM call composes
      // 2-6 voices together (register + complexity hierarchy), the SDK's
      // ensemble-core validates hard/soft rules. Sits after Bass — the two
      // multi-voice group panels neighbor each other; shares the panel-core.
      plugin: new EnsembleGeneratorPlugin(),
      manifest: ensembleManifest as PluginManifest,
      sortOrder: 4,
      defaultEnabled: true,
    },
    {
      // Multi-voice arpeggiator: ONE schema-forced LLM call designs the
      // repeating cell; the mechanical expander tiles it over the scene's
      // per-bar chords (chord tones only) and splits it vertically (pitch
      // bands) or horizontally (alternating bars) across 1-4 voices. Sits
      // after Ensemble — the third of the multi-voice group panels; shares
      // the panel-core.
      plugin: new ArpGeneratorPlugin(),
      manifest: arpManifest as PluginManifest,
      sortOrder: 5,
      defaultEnabled: true,
    },
    {
      // Pad generator: the scene's chords voiced as sustained pads that
      // ROTATE across 1-4 Surge XT patches (bar 1 → patch A, bar 2 →
      // patch B, …). ONE schema-forced LLM call picks the voicings; a
      // deterministic grid owns all timing (whole/half/rhythmic durations,
      // rests, chord-boundary splits). Sits after Arp — the fourth of the
      // multi-voice group panels; shares the panel-core.
      plugin: new PadGeneratorPlugin(),
      manifest: padManifest as PluginManifest,
      sortOrder: 6,
      defaultEnabled: true,
    },
    {
      // Animate — the control-plane animation panel (12th builtin). Owns NO
      // tracks: it animates OTHER panels' tracks through the capability-gated
      // animate host surface (crossTrackAutomation — the single sanctioned
      // ownership-model exception). Sits after the generator panels it
      // animates, before the opt-in content panels.
      //
      // Ships disabled by default — still under active development, so it
      // rides along in the bundle for opt-in testing rather than greeting
      // every user on first launch. Same DB-override model as loops/stems/
      // recorder below.
      plugin: new AnimatePlugin(),
      manifest: animateManifest as PluginManifest,
      sortOrder: 7,
      defaultEnabled: false,
    },
    {
      // Mix Assets (13th builtin): one-shot palette — hits (downbeat
      // impacts), risers (end-aligned to the loop boundary), shots (misc FX
      // one-shots incl. user imports). Samples rotate per scene; a per-track
      // lock pins a sound while auditioning FX. At arranger push these
      // tracks freeze like any layer and their stems are tagged asset_kind
      // from this plugin's scene data. No LLM, no permissions — but ships
      // off by default; users opt in via the plugins panel.
      plugin: new MixAssetsPlugin(),
      manifest: mixAssetsManifest as PluginManifest,
      sortOrder: 8,
      defaultEnabled: false,
    },
    {
      // Loops ships ENABLED (2026-09-20): the panel is the import surface for
      // third-party loop libraries (Splice etc.) — arbitrary-length loops are
      // padded with silence to the next musical length and tiled on-grid by
      // the host's bars-fit. A persisted DB row (from a previous or new user
      // toggle) still overrides this default, same as the opt-in panels.
      plugin: new LoopsPlugin(),
      manifest: loopsManifest as PluginManifest,
      sortOrder: 9,
      defaultEnabled: true,
    },
    {
      // Lyria 4 prompt-to-audio panel: kept registered in codebase, hidden/default-off until ready.
      plugin: new Prompt2AudioPlugin(),
      manifest: prompt2AudioManifest as PluginManifest,
      sortOrder: 10,
      defaultEnabled: false,
    },
    {
      // Ships disabled by default — users opt in via the plugins panel.
      plugin: new StemsPlugin(),
      manifest: stemsManifest as PluginManifest,
      sortOrder: 11,
      defaultEnabled: false,
    },
    {
      plugin: new RecorderPlugin(),
      manifest: recorderManifest as PluginManifest,
      sortOrder: 12,
      // Ships disabled by default — users opt in via the plugins panel.
      // Microphone permission prompt is intrusive on first launch, and
      // many users won't need recording. Once toggled on, the DB
      // override persists across restarts (see plugin-enabled-store.ts).
      defaultEnabled: false,
    },
    {
      // The clarification callback is wired here so the chat plugin's
      // synthetic `ask_user` tool can suspend on the renderer round-trip.
      // The IPC handler that resolves the Promise is registered separately
      // via `registerChatPluginIpc(getMainWindow)` after the BrowserWindow
      // exists — that's fine because the awaitClarification function just
      // captures the resolver until the renderer ships back a reply.
      //
      // Ships disabled by default — the agent surface is still under active
      // development, so users opt in via the plugins panel. Note the
      // `/errantry/chat` endpoint and the PI Errantry suite need this
      // toggled on (main/index.ts refuses with "not active" otherwise).
      plugin: new ChatPanelPlugin({ awaitClarification }),
      manifest: chatManifest as PluginManifest,
      sortOrder: 13,
      defaultEnabled: false,
    },
    {
      // Text2Voice: paste prose and have it sung. One schema-forced call
      // quotes a phrase from the text and sets it on a syllable grid over the
      // scene's key and chords; each syllable is then spoken by a SYSTEM
      // speech voice (macOS `say` / Windows SAPI) and its pitch forced to its
      // note by `sas-audio-tool vox` (WORLD F0 replacement). Rendering is
      // offline, so each voice lands on an ordinary audio track.
      //
      // HIGHLY EXPERIMENTAL and disabled by default: the voice roster is the
      // operating system's, so a project does not sound identical across
      // machines, and freeze does not apply to its tracks (they already ARE
      // rendered stems). Opt in via the plugins panel.
      plugin: new Text2VoiceGeneratorPlugin(),
      manifest: text2voiceManifest as PluginManifest,
      sortOrder: 14,
      defaultEnabled: false,
    },
    {
      // Freesound (15th builtin): browse freesound.org sounds matching the
      // scene's key/BPM, preview through the cue, one-click add as sampler
      // tracks (mix-assets Route C). BYO credentials — the user's own
      // Freesound API key + optional OAuth connection (SDK 3.7.0 credential
      // surface); manifest network capability is host-gated to freesound.org.
      // Opt-in like the other network/account-dependent panels: needs a
      // Freesound account and talks to a third-party API.
      plugin: new FreesoundPlugin(),
      manifest: freesoundManifest as PluginManifest,
      sortOrder: 15,
      defaultEnabled: false,
    },
    // Synth V (@signalsandsorcery/synthv-generator, sortOrder 15) was removed
    // in S-603. Rows an install still holds for it (plugins, plugin_panel_order,
    // plugin_data) stay untouched and inert: the stores above are read per
    // registered id only, and its tracks take the missing-plugin path.
  ];

  for (const { plugin, manifest, sortOrder, defaultEnabled } of builtins) {
    // Skip if already registered (e.g., hot-reload)
    if (registry.has(plugin.id)) {
      console.log(`[BuiltinPlugins] Already registered: ${plugin.id}`);
      continue;
    }

    // DB state beats the hardcoded default when a row exists. Same for the
    // panel order: a plugin_panel_order row (written when the user reorders
    // in Settings → Plugins) overrides the hardcoded sortOrder above.
    const persisted = getPersistedEnabled(plugin.id);
    const enabled = persisted ?? defaultEnabled;
    const persistedOrder = getPersistedSortOrder(plugin.id);

    registry.register(plugin, manifest, { sortOrder: persistedOrder ?? sortOrder, enabled });

    // Create scoped host and activate. activate() is a no-op for disabled
    // plugins — it sets status to 'disabled' and returns cleanly.
    const host = new PluginHostImpl(plugin.id, {
      projectId,
      generatorType: manifest.generatorType,
      requiresRuntime:
        (plugin as GeneratorPlugin).requiresRuntime ?? manifest.requiresRuntime ?? false,
      // Meter gate (SDK 2.50.0): undeclared = 4/4-only. Same injection
      // pattern as _setCapabilities below.
      supportedTimeSignatures: manifest.supportedTimeSignatures,
    });
    if (manifest.capabilities) {
      host._setCapabilities(manifest.capabilities);
    }
    await registry.activate(plugin.id, host);
  }

  console.log(`[BuiltinPlugins] Registered ${builtins.length} built-in plugins`);
}
