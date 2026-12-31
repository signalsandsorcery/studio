/**
 * Rack Operations Tools
 *
 * Plugin and FX rack management via EngineClient.
 * Migrated from src/mcp-server/dsl/tools/rack-operations.ts
 * Rewritten to use EngineClient instead of callLua bridge.
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import * as path from 'path';
import * as fs from 'fs';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { presetMapDir } from '../../shared/paths';
// NOTE: database / prerequisites / track-sound-apply / drum-kit-service are
// imported LAZILY inside dsl_set_instrument_sampler's handler — a top-level
// import here drags better-sqlite3 + project-binding into every suite that
// imports rackTools (the settings-tools precedent: rack-operations.test.ts
// runs without a DB mock and must stay that way).

/** The folders with effect chains in the preset map: what kind of effect, and where. */
export function effectChainFolders(): { category: string; path: string }[] {
  const folders = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name) : []);
  const base = path.join(presetMapDir(), 'FX');
  return folders(base).flatMap((bundle) => folders(path.join(base, bundle)).map((category) => ({ category, path: path.join(base, bundle, category) })));
}

/**
 * Get a random .RfxChain file from a category directory
 */
export async function getRandomPresetFromCategory(category: string): Promise<string | null> {
  try {
    const fxBasePath = path.join(presetMapDir(), 'FX');

    const bundles = fs.readdirSync(fxBasePath, { withFileTypes: true })
      .filter((dirent: fs.Dirent) => dirent.isDirectory())
      .map((dirent: fs.Dirent) => dirent.name);

    const allPresets: string[] = [];

    for (const bundle of bundles) {
      const categoryPath = path.join(fxBasePath, bundle, category);
      if (fs.existsSync(categoryPath) && fs.statSync(categoryPath).isDirectory()) {
        const files = fs.readdirSync(categoryPath)
          .filter((f: string) => f.endsWith('.RfxChain'))
          .map((f: string) => path.join(categoryPath, f));
        allPresets.push(...files);
      }
    }

    if (allPresets.length === 0) {
      console.error(`[RackOps] No presets found for category: ${category}`);
      return null;
    }

    const randomIndex = Math.floor(Math.random() * allPresets.length);
    return allPresets[randomIndex];
  } catch (error) {
    console.error(`[RackOps] Error getting random preset for ${category}:`, error);
    return null;
  }
}

/**
 * Put the built-in synth on a track
 */
export const rack_set_instrument: ToolDefinition = {
  name: 'rack_set_instrument',
  deferLoading: true,
  cli: {
    command: 'rack set-instrument',
    examples: [
      'sas rack set-instrument --track-id Bass --preset "Bass/Sub Bass"',
      'sas run rack_set_instrument -p trackId=Bass -p preset="Bass/Sub Bass"',
    ],
  },
  description: `Load the built-in synth (Simulacrum) onto a track that has no instrument; no plug-in is needed. The track gets the synth — but NOT a preset. The \`presetPath\` parameter is currently a no-op (the engine has no .fxp loader); only the synth is added.

WHEN TO USE: Power-user case where you only want the synth loaded and will set its state via a separate \`setPluginState\` call (rare — typically reached from MCP, not the CLI).
WHEN NOT TO USE: 99% of agent intent is "give this track an instrument preset". For that, use \`add_instrument\` — it picks a preset matching the track's role, applies the preset state, and rolls back if anything fails. Or use \`dsl_generate_midi\` (which also auto-selects a preset as part of generation).
INPUTS: trackGuid="abc-123" (or trackId/track via alias) OR trackIndex=0 — one required. \`presetPath\` is accepted but ignored (kept for API compat).
OUTPUTS: success → { changes: { trackId, presetPath, pluginIndex } }. Failure → { error, suggestion pointing at add_instrument } when the synth can't be loaded, or the track has another instrument.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackGuid: { type: 'string', aliases: ['trackId', 'track'], description: 'Track GUID (also accepts trackId / track from `sas track list` output)' },
      trackIndex: { type: 'number', description: 'Track index (alternative to GUID)' },
      presetPath: { type: 'string', aliases: ['preset'], description: 'Currently a no-op — the engine has no .fxp loader. Accepted for API compat only; the actual preset state must be applied via setPluginState (or use add_instrument for role-driven preset selection).' },
    },
    // presetPath is intentionally NOT required — the handler doesn't use
    // it. Marking required would lie to the agent about what's needed.
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const trackGuid = params.trackGuid as string | undefined;
    const presetPath = (params.presetPath as string | undefined) ?? '';

    try {
      const engine = await getSharedEngine();

      // Determine which track to use
      let trackId = trackGuid;
      if (!trackId) {
        // If no GUID, try to resolve by index
        const trackIndex = params.trackIndex as number | undefined;
        if (trackIndex !== undefined) {
          const listResult = await engine.getTrackList();
          if (listResult.ok && listResult.data) {
            const tracks = listResult.data as Array<{ id: string; index: number }>;
            const track = tracks.find((t: { index: number }) => t.index === trackIndex);
            if (track) {
              trackId = track.id;
            }
          }
        }
      }

      if (!trackId) {
        return {
          success: false,
          action: 'rack_set_instrument',
          message: 'Track identifier required',
          error: 'Either trackGuid or trackIndex must be provided'
        };
      }

      // Load the plugin - use loadPlugin to add Surge XT
      const loadResult = await engine.loadPlugin(trackId, 'Surge XT');
      if (!loadResult.ok) {
        return {
          success: false,
          action: 'rack_set_instrument',
          message: 'Failed to load instrument plugin',
          error: loadResult.error || 'Failed to load Surge XT',
          // Most agents reach this tool wanting "give this track an
          // instrument" — but the underlying load is fragile (Surge XT
          // index/install path), and this tool doesn't actually apply the
          // preset state from `presetPath`. Point them at add_instrument,
          // which handles role→preset selection + applies the preset
          // state via setPluginState().
          suggestion:
            'If you wanted a role-appropriate instrument (not a specific .fxp file), prefer `add_instrument` — it picks a Surge XT preset matching the track role and applies it correctly. Example: `sas add_instrument name="Bass" role="bass" prompt="walking bass"`.',
          remediation: {
            category: 'engine_unreachable',
            reason: `Surge XT failed to load on track ${trackId}: ${loadResult.error || 'unknown'}.`,
            fix: 'Use `add_instrument` for role-based preset selection (handles the load + preset apply chain), OR confirm Surge XT is installed and indexed.',
            cli: 'sas help add_instrument',
          },
        };
      }

      // NOTE: projectSave() removed to avoid blocking audio during playback

      // Be honest about what just happened: only the empty Surge XT
      // shell was loaded. Don't claim a preset was loaded — the
      // `presetPath` argument is a no-op and the plugin state is
      // whatever Surge XT initializes to.
      return {
        success: true,
        action: 'rack_set_instrument',
        message: presetPath
          ? `Loaded empty Surge XT shell on track ${trackId} (presetPath="${path.basename(presetPath)}" was accepted but is currently a no-op — call setPluginState to apply preset state, or use add_instrument)`
          : `Loaded empty Surge XT shell on track ${trackId} (no preset applied — use add_instrument for role-driven preset selection)`,
        changes: { trackId, presetPath, pluginIndex: loadResult.data, presetApplied: false },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        action: 'rack_set_instrument',
        message: 'Rack set instrument error',
        error: `Rack set instrument error: ${msg}`
      };
    }
  }
};

/**
 * Apply random FX presets to all effect slots
 */
export const rack_apply_random_fx: ToolDefinition = {
  name: 'rack_apply_random_fx',
  deferLoading: true,
  cli: {
    command: 'rack random-fx',
    examples: [
      'sas rack random-fx --track-id Bass',
      'sas run rack_apply_random_fx -p trackId=Bass',
    ],
  },
  description: `Apply a random preset from each FX category of the app's preset map (EQ, Distortion, Delay, Reverb, Compression) on a track. One call = full FX chain re-shuffle. The presets come from <userData>/presets/SAS_Preset_Map/FX; with none installed, nothing is loaded.

WHEN TO USE: User wants dramatic FX variation ("randomize effects", "surprise me with FX", "try a wild chain"). Good for exploration — the next shuffle picks different random presets.
WHEN NOT TO USE: For adding ONE specific plugin deterministically, use fx_add_plugin. For loading a specific chain file, use dsl_load_fx_chain.
INPUTS: trackGuid="abc-123" (optional engine id) OR trackIndex=0 (optional index). Defaults to the first track if neither provided.
OUTPUTS: success → { changes: { applied: [{category, presetPath}] } }. Failure → { error } when preset map is missing or the track can't be resolved.`,
  inputSchema: {
    type: 'object',
    properties: {
      trackGuid: { type: 'string', aliases: ['trackId', 'track'], description: 'Track GUID (also accepts trackId / track from `sas track list` output)' },
      trackIndex: { type: 'number', description: 'Track index (alternative to GUID)' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const trackGuid = params.trackGuid as string | undefined;

    try {
      const engine = await getSharedEngine();

      let trackId = trackGuid;
      if (!trackId) {
        const trackIndex = params.trackIndex as number | undefined;
        if (trackIndex !== undefined) {
          const listResult = await engine.getTrackList();
          if (listResult.ok && listResult.data) {
            const tracks = listResult.data as Array<{ id: string; index: number }>;
            const track = tracks.find((t: { index: number }) => t.index === trackIndex);
            if (track) {
              trackId = track.id;
            }
          }
        }
      }

      if (!trackId) {
        return {
          success: false,
          action: 'rack_apply_random_fx',
          message: 'Track identifier required',
          error: 'Either trackGuid or trackIndex must be provided'
        };
      }

      console.log('[RackOps] Applying random FX to all slots...');

      const categories = ['EQ', 'Distortion', 'Delay', 'Reverb', 'Compressor'];
      const loadedFx: string[] = [];

      for (const category of categories) {
        const presetPath = await getRandomPresetFromCategory(category);
        if (presetPath) {
          // Read the RfxChain file content
          try {
            const chainContent = fs.readFileSync(presetPath, 'utf-8');

            // Try to load via engine's plugin.loadRfxChain if available,
            // otherwise fall back to loadPlugin with the FX name
            // For now, we load the chain content directly via the engine
            const fxName = path.basename(presetPath, '.RfxChain');

            // The engine may support loading RfxChain content as plugin state
            // For now, try loading the plugin by name extracted from the chain
            const result = await engine.loadPlugin(trackId!, fxName);
            if (result.ok) {
              loadedFx.push(`${category}: ${fxName}`);
              console.log(`[RackOps] Loaded ${category}: ${fxName}`);
            } else {
              console.warn(`[RackOps] Failed to load ${category} (${fxName}): ${result.error}`);
            }
          } catch (readError) {
            console.error(`[RackOps] Failed to read preset file ${presetPath}:`, readError);
          }
        } else {
          console.warn(`[RackOps] No presets found for ${category}`);
        }
      }

      // NOTE: projectSave() removed to avoid blocking audio during playback

      return {
        success: true,
        action: 'rack_apply_random_fx',
        message: `Applied random FX presets (${loadedFx.length} loaded)`,
        changes: { trackId, loadedFx, fxCount: loadedFx.length }
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        action: 'rack_apply_random_fx',
        message: 'Rack apply random FX error',
        error: `Rack apply random FX error: ${msg}`
      };
    }
  }
};

/**
 * Check if Surge XT synthesizer can be loaded
 */
export const check_surge_xt_loadable: ToolDefinition = {
  name: 'CheckSurgeXTLoadable',
  deferLoading: true,
  cli: {
    command: 'rack check-surge',
    examples: [
      'sas rack check-surge',
      'sas run CheckSurgeXTLoadable',
    ],
  },
  description: `Probe whether the Surge XT VST3 can be loaded by the audio engine. Diagnostic / health check — does not modify any track.

WHEN TO USE: At startup or when the user reports "no sound" / "plugin missing" errors. Also useful before calling rack_set_instrument or shuffle_preset on a fresh install to confirm the default synth is available.
WHEN NOT TO USE: For general synth substitution, use rack_set_instrument with an explicit preset path. For the S&S instrument manifest (which plugins are registered), inspect PluginHost.getAvailableInstruments from a plugin context.
INPUTS: No parameters.
OUTPUTS: success → { changes: { loadable: true, version? } }. Failure → { error, suggestion } pointing at Surge XT installation docs when the plugin is missing.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    try {
      const engine = await getSharedEngine();

      // Scan available plugins and check if Surge XT is among them.
      // rescan:true — this diagnostic is typically called right after an
      // install, so force a directory re-walk rather than trusting the
      // engine's known-list fast path.
      const scanResult = await engine.scanPlugins({ rescan: true });
      if (!scanResult.ok || !scanResult.data) {
        return {
          success: true,
          action: 'check_surge_xt',
          message: 'Could not scan plugins to check Surge XT availability',
          changes: { loadable: false, ret: 0 }
        };
      }

      const plugins = scanResult.data as Array<{ name: string }>;
      const surgeXT = plugins.find((p: { name: string }) =>
        p.name.toLowerCase().includes('surge xt') || p.name.toLowerCase().includes('surge-xt')
      );

      const isLoadable = !!surgeXT;

      return {
        success: true,
        action: 'check_surge_xt',
        message: isLoadable
          ? 'Surge XT is available in the audio engine'
          : 'Surge XT is not available in the audio engine',
        changes: { loadable: isLoadable, ret: isLoadable ? 1 : 0 }
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        action: 'check_surge_xt',
        message: `Error checking Surge XT: ${msg}`,
        error: msg
      };
    }
  }
};

export const list_instruments: ToolDefinition = {
  name: 'list_instruments',
  deferLoading: true,
  cli: {
    command: 'rack list-instruments',
    examples: ['sas run list_instruments', 'sas run list_instruments -p query=piano'],
  },
  description: `List the instrument plugins installed on this machine (VST3/AU synths from the scan cache) — the candidates rack_set_instrument accepts. Read-only.

WHEN TO USE: The user asks "what instruments do I have?", or you need to pick an exact instrument name/id before rack_set_instrument.
WHEN NOT TO USE: For per-track info use sas_inspect_track. For the installed effect (non-instrument) plugins use list_effects; for the effects already on a track, fx_list_plugins. For sampled instruments from the sample library, use the instrument-generator skills instead.
INPUTS: query="piano" (optional case-insensitive filter on name/manufacturer).
OUTPUTS: success → { changes: { instruments: [{ pluginId, name, manufacturer, type }], count, total, notReady } }. Never fails when the scan cache is empty: returns count=0. notReady=true means Studio is still looking for plug-ins, so an empty list says nothing yet: ask again in a moment.`,
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Optional case-insensitive substring filter on instrument name or manufacturer.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'list_instruments';
    const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
    const { pluginScanCache } = await import('../services/plugin-scan-cache');
    const { STILL_LOOKING } = await import('../services/core-first-scan');
    const all = await pluginScanCache.getAvailableInstruments();
    const notReady = pluginScanCache.isCacheValid === false;
    const filtered = query
      ? all.filter(
          (i) =>
            i.name.toLowerCase().includes(query) || i.manufacturer.toLowerCase().includes(query)
        )
      : all;
    return {
      success: true,
      action,
      message:
        filtered.length === 0
          ? notReady
            ? `${STILL_LOOKING} No instruments are listed so far.`
            : query
            ? `No installed instruments match "${query}" (${all.length} installed total)`
            : 'No instrument plugins found in the scan cache'
          : `${filtered.length} instrument${filtered.length === 1 ? '' : 's'} available`,
      changes: {
        instruments: filtered.map((i) => ({
          pluginId: i.pluginId,
          name: i.name,
          manufacturer: i.manufacturer,
          type: i.type,
        })),
        count: filtered.length,
        total: all.length,
        notReady,
      },
      nextSteps:
        filtered.length > 0
          ? [
              {
                description: `Put an instrument on a track (e.g. "${filtered[0].name}")`,
                cli: `sas run rack_set_instrument -p track=<name> -p instrument="${filtered[0].name}"`,
                mcp: {
                  tool: 'rack_set_instrument',
                  args: { track: '<track selector>', instrument: filtered[0].name },
                },
                priority: 'primary',
              },
            ]
          : undefined,
    };
  },
};

export const dsl_set_instrument_sampler: ToolDefinition = {
  name: 'dsl_set_instrument_sampler',
  deferLoading: true,
  emits: ['track:instrument-changed'],
  cli: {
    command: 'track set-instrument-sampler',
    examples: [
      'sas run dsl_set_instrument_sampler --json-body \'{"track":"Keys","name":"Soft Piano","zones":[{"samplePath":"/path/C3.wav","rootKey":48,"minKey":0,"maxKey":59},{"samplePath":"/path/C4.wav","rootKey":60,"minKey":60,"maxKey":127}]}\'',
    ],
  },
  description: `Assign a SPECIFIC pitched multi-zone sampler instrument to a track — each zone maps a WAV to a key range with a root note. The agent twin of the instrument panel's zone editor. MIDI is untouched; only the sound source changes.

WHEN TO USE: You have exact sample files + key ranges (e.g. from user_sample_list or a prior dsl_sound_history snapshot) and the user wants that precise mapping on a track.
WHEN NOT TO USE: For the common "give me a sampled piano/pluck" ask, use the shuffle_instrument skill (random curated pick) or generate_instrument. For one-shot drums use dsl_set_drum_kit. For Surge synth sounds use dsl_set_preset.
INPUTS: track="Keys" (selector), name="Soft Piano" (display name), zones=[{samplePath, rootKey 0-127, minKey 0-127, maxKey 0-127, openEnded?}] — zones must be disjoint and ordered low→high.
OUTPUTS: success → { changes: { track, trackId, name, zoneCount } }. Failure → remediation (bad zones / unknown track / non-generator track / engine failure). Reversible via dsl_sound_history → dsl_sound_restore, except on projects made with the new engine, where this tool appends no sound-history entry (the previous sound is not in the history to restore).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        description: 'Track selector: display name, GUID, or engine track id.',
      },
      name: {
        type: 'string',
        description: 'Display name for the instrument (shown on the track row).',
      },
      zones: {
        type: 'array',
        description:
          'Key zones, disjoint and ordered low→high. Each maps one WAV to a key range.',
        items: {
          type: 'object',
          properties: {
            samplePath: { type: 'string', description: 'Absolute path to the zone WAV.' },
            rootKey: { type: 'number', description: 'MIDI note the sample is pitched at (0-127).' },
            minKey: { type: 'number', description: 'Lowest MIDI note of the zone (0-127).' },
            maxKey: { type: 'number', description: 'Highest MIDI note of the zone (0-127).' },
            openEnded: {
              type: 'boolean',
              description: 'Let the sample ring past note-off (pads/one-shots).',
            },
          },
          required: ['samplePath', 'rootKey', 'minKey', 'maxKey'],
        },
      },
    },
    required: ['track', 'name', 'zones'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_set_instrument_sampler';
    const selector = String(params.track ?? '');
    const name = String(params.name ?? '').trim();

    const { mkRemediation, remediationToSuggestion } = await import(
      '../services/next-steps-engine'
    );
    const invalid = (reason: string, fix: string): OperationResult => {
      const remediation = mkRemediation('validation_failed', { reason, fix });
      return {
        success: false,
        action,
        message: reason,
        error: reason,
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    };

    if (!name) return invalid('name is required.', 'Pass a short display name, e.g. name="Soft Piano".');
    const zonesRaw = params.zones;
    if (!Array.isArray(zonesRaw) || zonesRaw.length === 0) {
      return invalid('zones must contain at least one zone.', 'Pass zones=[{samplePath, rootKey, minKey, maxKey}].');
    }
    // Same fail-fast checks as PluginHost.setTrackInstrumentSampler — clearer
    // errors than an engine round-trip on obviously-bad input.
    let prevMax = -1;
    const zones: Array<{
      samplePath: string;
      rootKey: number;
      minKey: number;
      maxKey: number;
      openEnded?: boolean;
    }> = [];
    for (let i = 0; i < zonesRaw.length; i++) {
      const z = zonesRaw[i] as Record<string, unknown>;
      const samplePath = typeof z?.samplePath === 'string' ? z.samplePath : '';
      const rootKey = Number(z?.rootKey);
      const minKey = Number(z?.minKey);
      const maxKey = Number(z?.maxKey);
      const inRange = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 127;
      if (!samplePath || !inRange(rootKey) || !inRange(minKey) || !inRange(maxKey) || minKey > maxKey) {
        return invalid(
          `zone ${i} has invalid fields.`,
          'Each zone needs samplePath (string) and integer rootKey/minKey/maxKey in 0-127 with minKey <= maxKey.'
        );
      }
      if (minKey <= prevMax) {
        return invalid(
          `zones must be disjoint and ordered low to high (zone ${i} minKey=${minKey} overlaps prevMax=${prevMax}).`,
          'Sort zones by key range and remove overlaps.'
        );
      }
      prevMax = maxKey;
      zones.push({ samplePath, rootKey, minKey, maxKey, openEnded: z?.openEnded === true });
    }
    // Pack-relative sample paths re-root to the installed pack location —
    // same treatment the drum-kit path applies.
    const { reRootSamplePath } = await import('../services/drum-kit-service');
    for (const z of zones) z.samplePath = reRootSamplePath(z.samplePath);

    const { requireProjectAsync, findTrackBySelector } = await import('./lib/prerequisites');
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const projectId = projectGate.project.id;

    const trackGate = await findTrackBySelector(selector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    // The rest of this legacy body (the track's music-DB row, the sampler swap, the restore key) needed the retired
    // music DB (D-672): it answers as getDatabase() did there. Core projects take the core route.
    throw new LegacyDatabaseRetiredError(`${action}: ${trackName} (${engineTrackId}) in ${projectId}`);
  },
};

// -----------------------------------------------------------------------------
// instrument_open_editor / instrument_close_editor — pop the native plugin
// GUI for a track's instrument (host showInstrumentEditor parity):
// "open the Serum UI on the bass".
// -----------------------------------------------------------------------------

/** First non-utility plugin on the rack = the instrument (same filter the
 *  instrument mixin uses). */
function pickInstrumentPlugin(
  plugins: Array<{ name: string; index: number }>,
): { name: string; index: number } | null {
  return (
    plugins.find(
      (p) =>
        !p.name.includes('Volume') &&
        !p.name.includes('Pan') &&
        !p.name.includes('Level') &&
        p.index >= 0,
    ) ?? null
  );
}

export const instrument_open_editor: ToolDefinition = {
  name: 'instrument_open_editor',
  deferLoading: true,
  cli: {
    command: 'rack open-editor',
    examples: ['sas run instrument_open_editor -p track=Bass'],
  },
  description: `Open the native editor window of a track's INSTRUMENT plugin on screen — "open the Serum UI on the bass", "show me the synth". Navigation for the user's eyes/hands; you cannot see or drive the window.

WHEN TO USE: The user wants to tweak an instrument by hand and asks you to take them there.
WHEN NOT TO USE: To change the sound yourself use dsl_set_preset / dsl_shuffle_preset (Surge) or the sampler/kit tools. For a track FX insert's editor use fx_open_editor.
INPUTS: track="Bass" (selector — name, GUID, or engine id).
OUTPUTS: success → { changes: { track, pluginName } }. Failure → remediation (unknown track, no instrument plugin, engine failure).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track selector: display name, GUID, or engine track id.' },
    },
    required: ['track'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'instrument_open_editor';
    const { requireProjectAsync, findTrackBySelector } = await import('./lib/prerequisites');
    const { mkRemediation, remediationToSuggestion } = await import('../services/next-steps-engine');

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    const engine = await getSharedEngine();
    const listResult = await engine.getPluginList(engineTrackId);
    const plugins = listResult.ok && listResult.data ? listResult.data : [];
    const instrument = pickInstrumentPlugin(plugins);
    if (!instrument) {
      const remediation = mkRemediation('track_not_found', {
        reason: `"${trackName}" has no instrument plugin loaded.`,
        fix: 'Put an instrument on it first (rack_set_instrument / add_instrument), then reopen.',
      });
      return {
        success: false,
        action,
        message: `No instrument on "${trackName}"`,
        error: 'no instrument plugin',
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    }

    // #558: the engine core lists a plugin it loaded by app id under its bare class id; the scan names it, for the
    // answer's pluginName and words and for the guard rule below.
    const { scanNameOfClassId } = await import('../services/core-plugin-hosting');
    instrument.name = (await scanNameOfClassId(instrument.name)) ?? instrument.name;
    // Same guard rule as the instrument mixin: third-party instruments reset
    // their patch when the native editor attaches, so the engine arms a
    // snapshot/restore guard; Surge XT never self-resets and opts out.
    const guardEditorReset = !instrument.name.includes('Surge');
    const result = await engine.showPluginEditor(engineTrackId, instrument.index, guardEditorReset);
    // S-164: a frozen (dormant) instrument while the main transport plays — not a failure of the
    // engine: it won't wake the plugin during playback. Say so; it wakes on stop for the next try.
    const { isDeferredUntilStop, deferredEditorOpen, deferredEditorMessage } = await import('../services/dormant-wake-deferral');
    if (isDeferredUntilStop(result)) {
      await deferredEditorOpen(engine, engineTrackId, instrument.name);
      // S-192: only the COMPOSITION's transport blocks the wake (a playing arrangement never does):
      // its Stop is deck_stop loop-a (the UI's Stop — the transport stops with it) or dsl_stop.
      const remediation = mkRemediation('deck_busy', {
        reason: deferredEditorMessage(instrument.name),
        fix: "Stop the composition's playback (deck_stop with deckId loop-a, or dsl_stop), then open the editor again. A playing arrangement doesn't block it.",
        cli: 'sas deck_stop --deck-id loop-a',
        mcp: { tool: 'deck_stop', args: { deckId: 'loop-a' } },
      });
      return {
        success: false,
        action,
        message: deferredEditorMessage(instrument.name),
        error: 'deferred_until_stop',
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    }
    if (!result.ok || !result.data?.success) {
      const remediation = mkRemediation('engine_unreachable', {
        reason: `The engine could not open the editor: ${result.error ?? 'unknown'}`,
      });
      return {
        success: false,
        action,
        message: `Failed to open editor for "${trackName}"`,
        error: result.error ?? 'editor open failed',
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    }
    return {
      success: true,
      action,
      message: `Opened the ${instrument.name} editor for "${trackName}"`,
      changes: { track: trackName, pluginName: instrument.name },
      nextSteps: [
        {
          description: 'Close it again when the user is done',
          cli: `sas run instrument_close_editor -p track="${trackName}"`,
          mcp: { tool: 'instrument_close_editor', args: { track: trackName } },
          priority: 'secondary',
        },
      ],
    };
  },
};

export const instrument_close_editor: ToolDefinition = {
  name: 'instrument_close_editor',
  deferLoading: true,
  cli: {
    command: 'rack close-editor',
    examples: ['sas run instrument_close_editor -p track=Bass'],
  },
  description: `Close the native instrument-editor window opened by instrument_open_editor (or from the panel). Safe no-op when no editor is open.

WHEN TO USE: The user is done hand-tweaking and asks to close/tidy the plugin window ("close that", "get rid of the Serum window").
WHEN NOT TO USE: To open one, use instrument_open_editor. For FX-insert editor windows there is no separate close — the user closes those by hand.
INPUTS: track="Bass" (selector — name, GUID, or engine id).
OUTPUTS: success → { changes: { track } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track selector: display name, GUID, or engine track id.' },
    },
    required: ['track'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'instrument_close_editor';
    const { requireProjectAsync, findTrackBySelector } = await import('./lib/prerequisites');

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    const engine = await getSharedEngine();
    const listResult = await engine.getPluginList(engineTrackId);
    const plugins = listResult.ok && listResult.data ? listResult.data : [];
    const instrument = pickInstrumentPlugin(plugins);
    if (instrument) {
      await engine.hidePluginEditor(engineTrackId, instrument.index);
    }
    return {
      success: true,
      action,
      message: `Closed the instrument editor for "${trackName}"`,
      changes: { track: trackName },
    };
  },
};

/**
 * #527 follow-up (D-499): the installed EFFECT plugins, the list the FX pickers show (the track and panel-bus FX
 * pickers, the master monitor's): the scan cache's pickable FX, no separate scan or filtering rules. Machine-level
 * (nothing of the project is read), so it runs as it is on projects made with the new engine
 * (tool-core-classification.ts).
 */
export const list_effects: ToolDefinition = {
  name: 'list_effects',
  deferLoading: true,
  readOnly: true,
  cli: {
    command: 'rack list-effects',
    examples: ['sas run list_effects', 'sas run list_effects -p query=reverb'],
  },
  description: `List the effect plugins installed on this machine (VST3/AU effects from the scan cache): the same list the FX pickers show, and the candidates fx_add_plugin accepts. Read-only.

WHEN TO USE: The user asks "what effects do I have?", or you need an exact effect name or pluginId before fx_add_plugin.
WHEN NOT TO USE: For the effects already on a track use fx_list_plugins. For instruments (synths) use list_instruments.
INPUTS: query="reverb" (optional case-insensitive filter on name/manufacturer).
OUTPUTS: success → { changes: { effects: [{ pluginId, name, manufacturer, type }], count, total, notReady } }. Never fails when the scan cache is empty: returns count=0. notReady=true means the new engine's first plugin scan has not finished, so an empty list means "not scanned yet", not "no effects installed".
PREREQUISITES: none (works before any project is open, on either engine).`,
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Optional case-insensitive substring filter on effect name or manufacturer.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'list_effects';
    const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
    const { pluginScanCache } = await import('../services/plugin-scan-cache');
    const { STILL_LOOKING } = await import('../services/core-first-scan');
    const { list: all, notReady } = await pluginScanCache.getAvailableFxStatus();
    const filtered = query
      ? all.filter(
          (d) => d.name.toLowerCase().includes(query) || d.manufacturer.toLowerCase().includes(query)
        )
      : all;
    let message: string;
    if (filtered.length > 0) {
      message = `${filtered.length} effect${filtered.length === 1 ? '' : 's'} available`;
    } else if (notReady) {
      message = `${STILL_LOOKING} No effects are listed so far.`;
    } else if (query) {
      message = `No installed effects match "${query}" (${all.length} installed total)`;
    } else {
      message = 'No effect plugins found in the scan cache';
    }
    return {
      success: true,
      action,
      message,
      changes: {
        effects: filtered.map((d) => ({
          pluginId: d.pluginId,
          name: d.name,
          manufacturer: d.manufacturer,
          type: d.type,
        })),
        count: filtered.length,
        total: all.length,
        notReady,
      },
      nextSteps:
        filtered.length > 0
          ? [
              {
                description: `Add an effect to a track (e.g. "${filtered[0].name}")`,
                cli: `sas run fx_add_plugin -p track=<name> -p pluginId="${filtered[0].pluginId}"`,
                mcp: {
                  tool: 'fx_add_plugin',
                  args: { track: '<track selector>', pluginId: filtered[0].pluginId },
                },
                priority: 'primary',
              },
            ]
          : undefined,
    };
  },
};

export const rackTools: ToolDefinition[] = [
  rack_set_instrument,
  rack_apply_random_fx,
  check_surge_xt_loadable,
  list_instruments,
  list_effects,
  dsl_set_instrument_sampler,
  instrument_open_editor,
  instrument_close_editor,
];
