/**
 * Panel mix-bus tools (docs/panel-bus.md §13) — the agent twins of the SDK
 * PanelMasterStrip: dsl_bus_inspect (read), dsl_bus_volume (mixer), and
 * dsl_bus_set_fx (chain add/remove/enable/bypass/clear).
 *
 * PARITY BY CONSTRUCTION: every handler routes through
 * `invokePluginHostMethod` — the SAME per-plugin serialized chain + prelude
 * the renderer IPC path uses — so agents execute the identical
 * `PluginHostImpl` bus methods the panels call (adopt-first ensure, blob
 * persistence, engine-index FX entries) and never race a panel's own calls.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type {
  PanelBusFxEntry,
  PanelBusMotionState,
  PanelBusMotionUpdate,
  PanelBusSidechainState,
  PanelBusState,
} from '../../shared/types/plugin-sdk.types';
import type { InstrumentDescriptor } from '../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation } from '../services/next-steps-engine';
import { requireProjectAsync, requireActiveSceneAsync } from './lib/prerequisites';

/**
 * Panel selector → generator plugin id. Keys are the agent-facing panel
 * names (matching the Ableton-layer vocabulary plus `bass`); raw plugin ids
 * (`@scope/...`) pass through untouched so new panels work without a map
 * entry.
 */
const PANEL_PLUGIN_IDS: Readonly<Record<string, string>> = {
  drums: '@signalsandsorcery/drum-generator',
  instruments: '@signalsandsorcery/instrument-generator',
  synths: '@signalsandsorcery/synth-generator',
  bass: '@signalsandsorcery/bass-generator',
  ensemble: '@signalsandsorcery/ensemble-generator',
  arps: '@signalsandsorcery/arp-generator',
  pads: '@signalsandsorcery/pad-generator',
  // S-027: the loops panel's bus sums every loop (sample) track in the scene.
  loops: '@signalsandsorcery/loops',
};

/** Singular/casual forms agents actually type. */
const PANEL_ALIASES: Readonly<Record<string, string>> = {
  drum: 'drums',
  kit: 'drums',
  instrument: 'instruments',
  keys: 'instruments',
  synth: 'synths',
  lead: 'synths',
  ensembles: 'ensemble',
  arp: 'arps',
  arpeggiator: 'arps',
  pad: 'pads',
  loop: 'loops',
  samples: 'loops',
  sample: 'loops',
};

/** S-572: shared with the core handlers (core/core-api-gap-handlers.ts). */
export function resolvePanel(
  raw: unknown,
  action: string
): { ok: true; panel: string; pluginId: string } | { ok: false; errorResult: OperationResult } {
  const text = String(raw ?? '').trim().toLowerCase();
  if (text.startsWith('@')) {
    return { ok: true, panel: text, pluginId: String(raw).trim() };
  }
  const canonical = PANEL_PLUGIN_IDS[text] ? text : PANEL_ALIASES[text];
  if (canonical && PANEL_PLUGIN_IDS[canonical]) {
    return { ok: true, panel: canonical, pluginId: PANEL_PLUGIN_IDS[canonical] };
  }
  return {
    ok: false,
    errorResult: {
      success: false,
      action,
      message: `Unknown panel "${String(raw)}". Valid panels: ${Object.keys(PANEL_PLUGIN_IDS).join(', ')} (or a generator plugin id like @signalsandsorcery/synth-generator).`,
      error: 'unknown_panel',
      remediation: mkRemediation('unsupported_value', { retryable: false }),
    },
  };
}

/** Route through the plugin host's serialized invoke chain (UI parity). */
async function invokeBusHostMethod<T>(
  pluginId: string,
  method: string,
  args: unknown[],
  sceneId: string
): Promise<T> {
  const { invokePluginHostMethod } = await import('../ipc-plugin-host');
  return (await invokePluginHostMethod(pluginId, method, args, sceneId)) as T;
}

function hostFailure(action: string, panel: string, err: unknown): OperationResult {
  const msg = err instanceof Error ? err.message : String(err);
  const inactive = msg.includes('No active PluginHost');
  return {
    success: false,
    action,
    message: inactive
      ? `The ${panel} panel's plugin is not active (app still starting, or the plugin is disabled in Settings → Plugins).`
      : `Panel bus operation failed: ${msg}`,
    error: inactive ? 'panel_not_active' : msg,
    remediation: mkRemediation('engine_unreachable', { retryable: true }),
  };
}

function stateChanges(panel: string, sceneId: string, state: PanelBusState): Record<string, unknown> {
  return {
    panel,
    sceneId,
    engaged: state.engaged,
    volumeDb: state.volume,
    muted: state.muted,
    soloed: state.soloed,
    fx: state.fx.map((f: PanelBusFxEntry) => ({
      index: f.index,
      name: f.name,
      pluginId: f.pluginId,
      enabled: f.enabled,
    })),
  };
}

// ---------------------------------------------------------------------------
// dsl_bus_inspect
// ---------------------------------------------------------------------------

const dsl_bus_inspect: ToolDefinition = {
  name: 'dsl_bus_inspect',
  cli: {
    command: 'bus inspect',
    examples: ['sas bus inspect --panel drums', 'sas run dsl_bus_inspect -p panel=synths'],
  },
  description: `Read a panel's mix-bus state in the active scene: engaged, master volume (dB), mute/solo, and the FX chain (each entry carries the engine index used by dsl_bus_set_fx).

WHEN TO USE: Before changing a bus ("what's on the drum bus?"), or to confirm a dsl_bus_volume / dsl_bus_set_fx change landed. engaged:false means the panel routes flat (no bus) — that is a normal state, not an error.
INPUTS: panel="drums" | "instruments" | "synths" | "bass" | "pads" | "arps" | "ensemble" | "loops" (or a generator plugin id). "loops" is the loops panel's bus, which sums every loop (sample) track in the scene.
OUTPUTS: success → { changes: { panel, sceneId, engaged, volumeDb, muted, soloed, fx[] } }. Failure → 'no_project_bound', 'unsupported_value' (unknown panel), or 'engine_unreachable' (panel plugin not active).`,
  inputSchema: {
    type: 'object',
    properties: {
      panel: {
        type: 'string',
        description: 'Which panel\'s bus: drums | instruments | synths | bass | pads | arps | ensemble | loops (or a generator plugin id)',
      },
    },
    required: ['panel'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_bus_inspect';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    const sceneCheck = await requireActiveSceneAsync(action);
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const panelCheck = resolvePanel(params.panel, action);
    if (!panelCheck.ok) return panelCheck.errorResult;

    try {
      const state = await invokeBusHostMethod<PanelBusState>(
        panelCheck.pluginId,
        'getPanelBusState',
        [sceneCheck.sceneId],
        sceneCheck.sceneId
      );
      // Sidechain is part of the bus picture; older hosts lack the method.
      let sidechain: PanelBusSidechainState | null = null;
      try {
        sidechain = await invokeBusHostMethod<PanelBusSidechainState>(
          panelCheck.pluginId,
          'getPanelBusSidechain',
          [sceneCheck.sceneId],
          sceneCheck.sceneId
        );
      } catch {
        // pre-sidechain host — omit the section
      }
      // Motion (wobble/sweep) likewise; older hosts lack the method.
      let motion: PanelBusMotionState | null = null;
      try {
        motion = await invokeBusHostMethod<PanelBusMotionState>(
          panelCheck.pluginId,
          'getPanelBusMotion',
          [sceneCheck.sceneId],
          sceneCheck.sceneId
        );
      } catch {
        // pre-motion host — omit the section
      }
      return {
        success: true,
        action,
        message: state.engaged
          ? `${panelCheck.panel} bus: ${state.volume.toFixed(1)} dB${state.muted ? ', muted' : ''}${state.soloed ? ', soloed' : ''}, ${state.fx.length} FX${sidechain?.engaged && sidechain.amount > 0 ? `, sidechain ${Math.round(sidechain.amount * 100)}% ${sidechain.presetId}` : ''}${motion?.engaged && motion.amount > 0 ? `, motion ${motionSummary(motion)}` : ''}`
          : `${panelCheck.panel} panel has no bus in this scene (flat routing).`,
        changes: {
          ...stateChanges(panelCheck.panel, sceneCheck.sceneId, state),
          ...(sidechain
            ? {
                sidechain: {
                  engaged: sidechain.engaged,
                  amount: sidechain.amount,
                  preset: sidechain.presetId,
                  source: sidechain.source ?? 'kicks',
                  length: sidechain.length ?? 'preset',
                  kickOnsetCount: sidechain.kickOnsetCount,
                },
              }
            : {}),
          ...(motion
            ? {
                motion: {
                  engaged: motion.engaged,
                  amount: motion.amount,
                  mode: motion.mode,
                  shape: motion.shape,
                  filter: motion.filter,
                  rate: qnToRateLabel(motion.rateQn ?? 0.5),
                  pattern: (motion.patternQn ?? []).map(qnToRateLabel),
                },
              }
            : {}),
        },
        nextSteps: [
          {
            description: 'Set bus volume / mute / solo',
            cli: `sas run dsl_bus_volume -p panel=${panelCheck.panel} -p volumeDb=-6`,
            mcp: { tool: 'dsl_bus_volume', args: { panel: panelCheck.panel, volumeDb: -6 } },
            priority: 'primary',
          },
          {
            description: 'Add an FX to the bus by name',
            cli: `sas run dsl_bus_set_fx -p panel=${panelCheck.panel} -p action=add -p fx="compressor"`,
            mcp: { tool: 'dsl_bus_set_fx', args: { panel: panelCheck.panel, action: 'add', fx: 'compressor' } },
            priority: 'secondary',
          },
        ],
      };
    } catch (err: unknown) {
      return hostFailure(action, panelCheck.panel, err);
    }
  },
};

// ---------------------------------------------------------------------------
// dsl_bus_volume
// ---------------------------------------------------------------------------

const dsl_bus_volume: ToolDefinition = {
  name: 'dsl_bus_volume',
  cli: {
    command: 'bus volume',
    examples: [
      'sas bus volume --panel drums --volumeDb -6',
      'sas run dsl_bus_volume -p panel=synths -p soloed=true',
    ],
  },
  description: `Set a panel bus's master volume (dB), mute, and/or solo in the active scene. Engages the bus on first use (the panel's tracks get routed through a summing bus). Equivalent to the BUS strip's fader and M/S buttons in the panel UI.

WHEN TO USE: "turn the whole drum kit down 6 dB", "mute all the synths", "solo the drums". This moves the PANEL's summed output — for one track use dsl_track_volume/dsl_track_mute instead.
INPUTS: panel (required); at least one of volumeDb (number, clamped -60..+6), muted (boolean), soloed (boolean).
OUTPUTS: success → the updated bus state in changes, and a bus:updated event. Failure → 'no_project_bound', 'unsupported_value' (unknown panel / no fields given), or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      panel: {
        type: 'string',
        description: 'Which panel\'s bus: drums | instruments | synths | bass | pads | arps | ensemble | loops (or a generator plugin id)',
      },
      volumeDb: { type: 'number', description: 'Master fader in dB (0 = unity; clamped -60..+6)' },
      muted: { type: 'boolean', description: 'Mute the whole panel bus' },
      soloed: { type: 'boolean', description: 'Solo the panel (composes with track solo)' },
    },
    required: ['panel'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_bus_volume';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    const sceneCheck = await requireActiveSceneAsync(action);
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const panelCheck = resolvePanel(params.panel, action);
    if (!panelCheck.ok) return panelCheck.errorResult;

    const hasVolume = typeof params.volumeDb === 'number';
    const hasMuted = typeof params.muted === 'boolean';
    const hasSoloed = typeof params.soloed === 'boolean';
    if (!hasVolume && !hasMuted && !hasSoloed) {
      return {
        success: false,
        action,
        message: 'Nothing to set — provide at least one of volumeDb, muted, soloed.',
        error: 'missing_fields',
        remediation: mkRemediation('unsupported_value', { retryable: false }),
      };
    }

    const sceneId = sceneCheck.sceneId;
    try {
      if (hasVolume) {
        await invokeBusHostMethod<void>(panelCheck.pluginId, 'setPanelBusVolume', [sceneId, params.volumeDb], sceneId);
      }
      if (hasMuted) {
        await invokeBusHostMethod<void>(panelCheck.pluginId, 'setPanelBusMute', [sceneId, params.muted], sceneId);
      }
      if (hasSoloed) {
        await invokeBusHostMethod<void>(panelCheck.pluginId, 'setPanelBusSolo', [sceneId, params.soloed], sceneId);
      }
      const state = await invokeBusHostMethod<PanelBusState>(
        panelCheck.pluginId, 'getPanelBusState', [sceneId], sceneId
      );
      return {
        success: true,
        action,
        message: `${panelCheck.panel} bus updated: ${state.volume.toFixed(1)} dB${state.muted ? ', muted' : ''}${state.soloed ? ', soloed' : ''}.`,
        changes: stateChanges(panelCheck.panel, sceneId, state),
        events: [
          makeDomainEvent('bus:updated', { panel: panelCheck.panel, sceneId, op: 'mixer' }),
        ],
      };
    } catch (err: unknown) {
      return hostFailure(action, panelCheck.panel, err);
    }
  },
};

// ---------------------------------------------------------------------------
// dsl_bus_set_fx
// ---------------------------------------------------------------------------

const dsl_bus_set_fx: ToolDefinition = {
  name: 'dsl_bus_set_fx',
  cli: {
    command: 'bus set-fx',
    examples: [
      'sas bus set-fx --panel drums --action add --fx "compressor"',
      'sas run dsl_bus_set_fx -p panel=drums -p action=bypass -p fx=compressor',
      'sas run dsl_bus_set_fx -p panel=synths -p action=clear',
    ],
  },
  description: `Manage a panel bus's FX chain in the active scene: add a scanned FX plugin by name, remove/enable/bypass/move an existing bus FX, or clear (disengage the bus entirely — FX removed, tracks return to flat routing).

WHEN TO USE: "put a glue compressor on the drums", "bypass the bus reverb", "remove the compressor from the synth bus", "put the bus compressor before the reverb" (move), "get rid of the drum bus". Instruments are rejected — a bus is FX-only.
INPUTS: panel (required); action = add | remove | enable | bypass | move | clear (required). For add: fx = plugin display name (matched against the scanned FX list). For remove/enable/bypass/move: fx (name matched against the current chain) or index (the engine index from dsl_bus_inspect). For move additionally: toIndex = the chain index the FX lands AT (splice semantics; must be one of the chain's current indices from dsl_bus_inspect).
OUTPUTS: success → updated bus state in changes + bus:updated event. Failure → 'unsupported_value' (unknown panel/action, FX name not found — the message lists close matches), 'clarification_needed' (FX name matched several plugins), or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      panel: {
        type: 'string',
        description: 'Which panel\'s bus: drums | instruments | synths | bass | pads | arps | ensemble | loops (or a generator plugin id)',
      },
      action: {
        type: 'string',
        enum: ['add', 'remove', 'enable', 'bypass', 'move', 'clear'],
        description: 'add (new FX by name) | remove | enable | bypass | move (existing FX) | clear (disengage the whole bus)',
      },
      fx: { type: 'string', description: 'FX plugin display name (add: scanned list; remove/enable/bypass/move: current chain)' },
      index: { type: 'number', description: 'Engine chain index from dsl_bus_inspect (alternative to fx for remove/enable/bypass/move)' },
      toIndex: { type: 'number', description: 'move only: the chain index the FX lands AT (splice semantics)' },
    },
    required: ['panel', 'action'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_bus_set_fx';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    const sceneCheck = await requireActiveSceneAsync(action);
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const panelCheck = resolvePanel(params.panel, action);
    if (!panelCheck.ok) return panelCheck.errorResult;
    const sceneId = sceneCheck.sceneId;
    const verb = String(params.action ?? '').toLowerCase();

    try {
      if (verb === 'clear') {
        await invokeBusHostMethod<void>(panelCheck.pluginId, 'disengagePanelBus', [sceneId], sceneId);
        return {
          success: true,
          action,
          message: `${panelCheck.panel} bus disengaged — FX removed, tracks back to flat routing.`,
          changes: { panel: panelCheck.panel, sceneId, engaged: false },
          events: [makeDomainEvent('bus:updated', { panel: panelCheck.panel, sceneId, op: 'clear' })],
        };
      }

      if (verb === 'add') {
        const query = String(params.fx ?? '').trim();
        if (!query) {
          return {
            success: false,
            action,
            message: 'action=add requires fx=<plugin display name> (e.g. fx="compressor").',
            error: 'missing_fx',
            remediation: mkRemediation('unsupported_value', { retryable: false }),
          };
        }
        const { pluginScanCache } = await import('../services/plugin-scan-cache');
        const available = await pluginScanCache.getAvailableFx();
        const q = query.toLowerCase();
        const exact = available.filter((d: InstrumentDescriptor) => d.name.toLowerCase() === q);
        const partial = exact.length > 0
          ? exact
          : available.filter((d: InstrumentDescriptor) => d.name.toLowerCase().includes(q));

        if (partial.length === 0) {
          const sample = available.slice(0, 8).map((d: InstrumentDescriptor) => d.name).join(', ');
          return {
            success: false,
            action,
            message: `No scanned FX plugin matches "${query}". Available FX include: ${sample || '(none scanned)'}.`,
            error: 'fx_not_found',
            remediation: mkRemediation('unsupported_value', { retryable: false }),
          };
        }
        if (partial.length > 1) {
          return {
            success: false,
            action,
            message: `"${query}" matches ${partial.length} FX plugins: ${partial
              .slice(0, 6)
              .map((d: InstrumentDescriptor) => d.name)
              .join(', ')}. Repeat with the exact name.`,
            error: 'fx_ambiguous',
            remediation: mkRemediation('clarification_needed', { retryable: true }),
          };
        }

        const entry = await invokeBusHostMethod<PanelBusFxEntry>(
          panelCheck.pluginId, 'loadPanelBusFx', [sceneId, partial[0].pluginId], sceneId
        );
        const state = await invokeBusHostMethod<PanelBusState>(
          panelCheck.pluginId, 'getPanelBusState', [sceneId], sceneId
        );
        return {
          success: true,
          action,
          message: `Added ${entry.name} to the ${panelCheck.panel} bus (index ${entry.index}).`,
          changes: stateChanges(panelCheck.panel, sceneId, state),
          events: [makeDomainEvent('bus:updated', { panel: panelCheck.panel, sceneId, op: 'addFx' })],
        };
      }

      if (verb !== 'remove' && verb !== 'enable' && verb !== 'bypass' && verb !== 'move') {
        return {
          success: false,
          action,
          message: `Unknown action "${String(params.action)}". Valid: add | remove | enable | bypass | move | clear.`,
          error: 'unknown_action',
          remediation: mkRemediation('unsupported_value', { retryable: false }),
        };
      }

      // remove/enable/bypass/move need an existing chain entry.
      const current = await invokeBusHostMethod<PanelBusState>(
        panelCheck.pluginId, 'getPanelBusState', [sceneId], sceneId
      );
      let target: PanelBusFxEntry | undefined;
      if (typeof params.index === 'number') {
        target = current.fx.find((f: PanelBusFxEntry) => f.index === params.index);
      } else if (params.fx) {
        const q = String(params.fx).trim().toLowerCase();
        const matches = current.fx.filter((f: PanelBusFxEntry) => f.name.toLowerCase().includes(q));
        if (matches.length > 1) {
          return {
            success: false,
            action,
            message: `"${String(params.fx)}" matches ${matches.length} FX on the ${panelCheck.panel} bus: ${matches
              .map((f: PanelBusFxEntry) => `${f.name} (index ${f.index})`)
              .join(', ')}. Repeat with index=<n>.`,
            error: 'fx_ambiguous',
            remediation: mkRemediation('clarification_needed', { retryable: true }),
          };
        }
        target = matches[0];
      }
      if (!target) {
        const chain = current.fx.map((f: PanelBusFxEntry) => `${f.name} (index ${f.index})`).join(', ');
        return {
          success: false,
          action,
          message: `No matching FX on the ${panelCheck.panel} bus. Current chain: ${chain || '(empty)'}.`,
          error: 'fx_not_found',
          remediation: mkRemediation('unsupported_value', { retryable: false }),
        };
      }

      if (verb === 'move') {
        const toIndex = Number(params.toIndex);
        const validSlots = current.fx.map((f: PanelBusFxEntry) => f.index);
        if (!Number.isInteger(toIndex) || !validSlots.includes(toIndex)) {
          return {
            success: false,
            action,
            message: `action=move requires toIndex=<chain index the FX lands at>. Valid slots on the ${panelCheck.panel} bus: ${validSlots.join(', ') || '(empty)'}.`,
            error: 'invalid_to_index',
            remediation: mkRemediation('unsupported_value', { retryable: true }),
          };
        }
        await invokeBusHostMethod<void>(
          panelCheck.pluginId, 'movePanelBusFx', [sceneId, target.index, toIndex], sceneId
        );
        const state = await invokeBusHostMethod<PanelBusState>(
          panelCheck.pluginId, 'getPanelBusState', [sceneId], sceneId
        );
        return {
          success: true,
          action,
          message: `Moved ${target.name} to slot ${toIndex} on the ${panelCheck.panel} bus.`,
          changes: stateChanges(panelCheck.panel, sceneId, state),
          events: [makeDomainEvent('bus:updated', { panel: panelCheck.panel, sceneId, op: 'moveFx' })],
        };
      }

      if (verb === 'remove') {
        await invokeBusHostMethod<void>(panelCheck.pluginId, 'removePanelBusFx', [sceneId, target.index], sceneId);
      } else {
        await invokeBusHostMethod<void>(
          panelCheck.pluginId, 'setPanelBusFxEnabled', [sceneId, target.index, verb === 'enable'], sceneId
        );
      }
      const state = await invokeBusHostMethod<PanelBusState>(
        panelCheck.pluginId, 'getPanelBusState', [sceneId], sceneId
      );
      return {
        success: true,
        action,
        message: `${verb === 'remove' ? 'Removed' : verb === 'enable' ? 'Enabled' : 'Bypassed'} ${target.name} on the ${panelCheck.panel} bus.`,
        changes: stateChanges(panelCheck.panel, sceneId, state),
        events: [makeDomainEvent('bus:updated', { panel: panelCheck.panel, sceneId, op: verb })],
      };
    } catch (err: unknown) {
      return hostFailure(action, panelCheck.panel, err);
    }
  },
};

// ---------------------------------------------------------------------------
// dsl_bus_sidechain
// ---------------------------------------------------------------------------

/** Duck-length tokens accepted by the tool — mirrors PanelBusDuckLength. */
const DUCK_LENGTH_TOKENS: readonly string[] = ['preset', '1/8', '1/4', '1/2', 'bar'];

const dsl_bus_sidechain: ToolDefinition = {
  name: 'dsl_bus_sidechain',
  cli: {
    command: 'bus sidechain',
    examples: [
      'sas bus sidechain --panel bass --amount 0.6',
      'sas run dsl_bus_sidechain -p panel=bass -p amount=0.8 -p preset=hard',
      'sas run dsl_bus_sidechain -p panel=bass -p length=1/4',
      'sas run dsl_bus_sidechain -p panel=bass',
    ],
  },
  description: `Set (or read) a panel bus's SIDECHAIN — the classic EDM kick→bass duck: the panel's summed output dips on every kick in the scene and pumps back between hits. The duck envelope is derived from the scene's kick MIDI onsets (kicks/drums/808s roles), NOT from audio: muting the kicks does not stop the ducking, bounces bake it in, and adding or regenerating kicks reshapes the pump automatically.

WHEN TO USE: "sidechain the bass to the kick", "make the bass pump", "duck the bass harder", "turn off the sidechain" (amount=0). Ships on the bass panel; any panel with a bus accepts it, loops included ("pump the loops"). Loop audio is never a duck SOURCE: only kick MIDI triggers the duck.
INPUTS: panel (required). amount = 0..1 duck depth (0 = off; ~0.4 subtle glue, ~0.6 classic pump, 1 = full preset depth). preset = subtle | classic | hard (dip depth + recovery curve; default classic). source = kicks (default — pump follows the scene's kick MIDI) | four-floor (GHOST grid: pump on every beat even with no kicks) | eighths (ghost grid every 8th). length = how long each dip lasts: preset (default — the curve's own span) | 1/8 | 1/4 | 1/2 | bar; shorter = tighter pump, longer = slower breathing. With NO amount/preset/source/length the tool just reads the current state.
OUTPUTS: success → { changes: { panel, sceneId, engaged, amount, preset, source, length, kickTrackCount, kickOnsetCount } } + bus:updated event on mutation. kickOnsetCount 0 with amount > 0 means the duck is armed but the scene has no kicks to pump against — add kicks with dsl_generate_drums. Failure → 'no_project_bound', 'unsupported_value', or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      panel: {
        type: 'string',
        description: 'Which panel\'s bus: bass (typical) | drums | instruments | synths | loops | ... (or a generator plugin id)',
      },
      amount: {
        type: 'number',
        description: 'Duck depth 0..1 (0 = off). Omit with preset to change the curve only.',
      },
      preset: {
        type: 'string',
        enum: ['subtle', 'classic', 'hard'],
        description: 'Duck curve: subtle (~3 dB glue) | classic (~7 dB pump) | hard (~12 dB exaggerated)',
      },
      source: {
        type: 'string',
        enum: ['kicks', 'four-floor', 'eighths'],
        description: 'Onset source: kicks (scene kick MIDI) | four-floor / eighths (synthetic ghost grid — pump without kicks)',
      },
      length: {
        type: 'string',
        enum: ['preset', '1/8', '1/4', '1/2', 'bar'],
        description: 'How long each dip lasts: preset (the curve\'s own span) | 1/8 | 1/4 | 1/2 | bar. Shorter = tighter pump.',
      },
    },
    required: ['panel'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_bus_sidechain';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    const sceneCheck = await requireActiveSceneAsync(action);
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const panelCheck = resolvePanel(params.panel, action);
    if (!panelCheck.ok) return panelCheck.errorResult;

    return runBusSidechain(action, params, panelCheck, sceneCheck.sceneId);
  },
};

/**
 * The tool's body after its prerequisites (S-573: shared with the core route, core/core-ui-parity-handlers.ts, which
 * resolves the active scene from the project document): the panel's sidechain host methods on `sceneId`.
 */
export async function runBusSidechain(
  action: string,
  params: Record<string, unknown>,
  panelCheck: { panel: string; pluginId: string },
  sceneId: string
): Promise<OperationResult> {
  const hasAmount = typeof params.amount === 'number';
  const hasPreset = typeof params.preset === 'string';
  const hasSource = typeof params.source === 'string';
  const hasLength = typeof params.length === 'string';
  if (hasLength && !DUCK_LENGTH_TOKENS.includes(params.length as string)) {
    return {
      success: false,
      action,
      message: `Unknown duck length "${String(params.length)}". Valid lengths: ${DUCK_LENGTH_TOKENS.join(', ')}.`,
      error: 'unsupported_value',
      remediation: mkRemediation('unsupported_value', { retryable: false }),
    };
  }
  if (hasSource && !['kicks', 'four-floor', 'eighths'].includes(params.source as string)) {
    return {
      success: false,
      action,
      message: `Unknown sidechain source "${String(params.source)}". Valid sources: kicks, four-floor, eighths.`,
      error: 'unsupported_value',
      remediation: mkRemediation('unsupported_value', { retryable: false }),
    };
  }
  if (hasPreset && !['subtle', 'classic', 'hard'].includes(params.preset as string)) {
    return {
      success: false,
      action,
      message: `Unknown sidechain preset "${String(params.preset)}". Valid presets: subtle, classic, hard.`,
      error: 'unsupported_value',
      remediation: mkRemediation('unsupported_value', { retryable: false }),
    };
  }

  // (sceneId: the active scene, resolved by the caller)
  try {
    const current = await invokeBusHostMethod<PanelBusSidechainState>(
      panelCheck.pluginId, 'getPanelBusSidechain', [sceneId], sceneId
    );

    const mutating = hasAmount || hasPreset || hasSource || hasLength;
    let state = current;
    if (mutating) {
      const amount = hasAmount ? (params.amount as number) : current.amount;
      const preset = (hasPreset ? params.preset : current.presetId) as PanelBusSidechainState['presetId'];
      const source = (hasSource ? params.source : current.source ?? 'kicks') as PanelBusSidechainState['source'];
      const length = (hasLength ? params.length : current.length ?? 'preset') as PanelBusSidechainState['length'];
      await invokeBusHostMethod<void>(
        panelCheck.pluginId, 'setPanelBusSidechain', [sceneId, amount, preset, source, length], sceneId
      );
      state = await invokeBusHostMethod<PanelBusSidechainState>(
        panelCheck.pluginId, 'getPanelBusSidechain', [sceneId], sceneId
      );
    }

    const length = state.length ?? 'preset';
    const depthLabel =
      state.amount > 0
        ? `${Math.round(state.amount * 100)}% ${state.presetId}` +
          (length === 'preset' ? '' : ` over ${length === 'bar' ? 'a bar' : length}`)
        : 'off';
    const source = state.source ?? 'kicks';
    const kickLabel =
      source !== 'kicks'
        ? `ghost grid (${source}) — pumps regardless of kicks`
        : state.kickOnsetCount > 0
          ? `${state.kickOnsetCount} kick onsets from ${state.kickTrackCount} track${state.kickTrackCount === 1 ? '' : 's'}`
          : 'NO kicks in this scene — the duck has nothing to pump against (add kicks with dsl_generate_drums, or switch source=four-floor for a ghost pump)';
    return {
      success: true,
      action,
      message: mutating
        ? `${panelCheck.panel} bus sidechain set to ${depthLabel}; ${kickLabel}.`
        : `${panelCheck.panel} bus sidechain is ${state.engaged ? depthLabel : 'not configured'}; ${kickLabel}.`,
      changes: {
        panel: panelCheck.panel,
        sceneId,
        engaged: state.engaged,
        amount: state.amount,
        preset: state.presetId,
        source,
        length,
        kickTrackCount: state.kickTrackCount,
        kickOnsetCount: state.kickOnsetCount,
      },
      events: mutating
        ? [makeDomainEvent('bus:updated', { panel: panelCheck.panel, sceneId, op: 'sidechain' })]
        : undefined,
    };
  } catch (err: unknown) {
    return hostFailure(action, panelCheck.panel, err);
  }
}

// ---------------------------------------------------------------------------
// dsl_bus_motion
// ---------------------------------------------------------------------------

/** Note-value token → quarter-note period. Tokens are meter-independent.
 *  Exported for the animate tools so both surfaces share one vocabulary. */
export const RATE_TOKEN_QN: Readonly<Record<string, number>> = {
  '1/1': 4,
  bar: 4,
  '1/2': 2,
  '1/2T': 4 / 3,
  '1/4': 1,
  '1/4T': 2 / 3,
  '1/8': 0.5,
  '1/8T': 1 / 3,
  '1/16': 0.25,
  '1/16T': 1 / 6,
  '1/32': 0.125,
};

export function rateTokenToQn(raw: unknown): number | null {
  const token = String(raw ?? '').trim();
  return RATE_TOKEN_QN[token] ?? RATE_TOKEN_QN[token.toUpperCase()] ?? null;
}

function qnToRateLabel(qn: number): string {
  for (const [token, value] of Object.entries(RATE_TOKEN_QN)) {
    if (Math.abs(value - qn) < 1e-6 && token !== 'bar') return token;
  }
  return `${qn}qn`;
}

/** Musical starting points; explicit fields overlay on top. */
const MOTION_PRESETS: Readonly<Record<string, PanelBusMotionUpdate>> = {
  'wobble-1/4': { target: 'filter', mode: 'lfo', shape: 'sine', filter: 'lp', rateQn: 1, patternQn: [] },
  'wobble-1/8': { target: 'filter', mode: 'lfo', shape: 'sine', filter: 'lp', rateQn: 0.5, patternQn: [] },
  'wobble-1/8T': { target: 'filter', mode: 'lfo', shape: 'sine', filter: 'lp', rateQn: 1 / 3, patternQn: [] },
  'wobble-1/16': { target: 'filter', mode: 'lfo', shape: 'sine', filter: 'lp', rateQn: 0.25, patternQn: [] },
  'gate-1/8': { target: 'amp', mode: 'lfo', shape: 'square', rateQn: 0.5, patternQn: [] },
  'gate-1/16': { target: 'amp', mode: 'lfo', shape: 'square', rateQn: 0.25, patternQn: [] },
  'sweep-up': { target: 'filter', mode: 'sweep', filter: 'lp', sweepFromHz: 200, sweepToHz: 16000, sweepCurve: 'exp' },
  'sweep-down': { target: 'filter', mode: 'sweep', filter: 'lp', sweepFromHz: 16000, sweepToHz: 200, sweepCurve: 'lin' },
  'pan-1/2': { target: 'pan', mode: 'lfo', shape: 'sine', rateQn: 2, patternQn: [] },
  'pan-1/4': { target: 'pan', mode: 'lfo', shape: 'sine', rateQn: 1, patternQn: [] },
  'trem-1/8': { target: 'amp', mode: 'lfo', shape: 'sine', rateQn: 0.5, patternQn: [] },
  'random-1/16': { target: 'filter', mode: 'lfo', shape: 'random', filter: 'lp', rateQn: 0.25, patternQn: [] },
  off: { amount: 0 },
};

function motionSummary(state: PanelBusMotionState): string {
  if (!state.engaged || state.amount <= 0) return 'off';
  const depth = `${Math.round(state.amount * 100)}%`;
  if (state.target === 'amp') {
    const pattern = state.patternQn ?? [];
    const rate =
      pattern.length > 0
        ? `pattern ${pattern.map(qnToRateLabel).join('·')} per bar`
        : qnToRateLabel(state.rateQn ?? 0.5);
    return state.mode === 'sweep'
      ? `level ride across the loop at ${depth}`
      : `${state.shape} ${rate} amp gate at ${depth}`;
  }
  if (state.target === 'pan') {
    const pattern = state.patternQn ?? [];
    const rate =
      pattern.length > 0
        ? `pattern ${pattern.map(qnToRateLabel).join('·')} per bar`
        : qnToRateLabel(state.rateQn ?? 0.5);
    return state.mode === 'sweep'
      ? `pan ride left→right across the loop at ${depth}`
      : `${state.shape} ${rate} auto-pan at ${depth}`;
  }
  if (state.mode === 'sweep') {
    return `sweep ${Math.round(state.sweepFromHz)}→${Math.round(state.sweepToHz)} Hz (${state.sweepCurve}, ${state.filter}) at ${depth} over the scene loop`;
  }
  // Tolerate partial shapes from older hosts (tool-boundary defensiveness).
  const pattern = state.patternQn ?? [];
  const rate =
    pattern.length > 0
      ? `pattern ${pattern.map(qnToRateLabel).join('·')} per bar`
      : qnToRateLabel(state.rateQn ?? 0.5);
  return `${state.shape} ${rate} wobble (${state.filter}, res ${Math.round((state.resonance01 ?? 0.35) * 100)}%) at ${depth}`;
}

const dsl_bus_motion: ToolDefinition = {
  name: 'dsl_bus_motion',
  cli: {
    command: 'bus motion',
    examples: [
      'sas bus motion --panel bass --preset wobble-1/8 --amount 0.8',
      'sas run dsl_bus_motion -p panel=bass -p pattern=\'["1/4","1/4","1/8","1/8T"]\' -p amount=0.9',
      'sas run dsl_bus_motion -p panel=synths -p preset=sweep-up',
      'sas run dsl_bus_motion -p panel=bass',
    ],
  },
  description: `Set (or read) a panel bus's MOTION — a tempo-locked filter that moves: dubstep/riddim wobble (LFO on a resonant low-pass), trance-style gate chops (square LFO), or a build sweep across the scene loop. Rendered per-sample in the engine against the scene tempo, so live playback and bounces sound identical; BPM/bars/meter changes re-lock automatically.

WHEN TO USE: "make the bass wobble", "1/8 wobble on the bass", "wobble pattern 1/4 1/4 1/8 1/8-triplet", "gate the synths", "auto-pan the pads", "tremolo on the keys", "random filter steps" (S&H acid squelch), "filter sweep into the drop", "turn off the wobble" (preset=off). Works on any panel with a bus; bass is the classic wobble target, pads the classic auto-pan target.
INPUTS: panel (required). preset = wobble-1/4 | wobble-1/8 | wobble-1/8T | wobble-1/16 | gate-1/8 | gate-1/16 (TRUE amp gates — level chop, no filter) | pan-1/2 | pan-1/4 (auto-pan — stereo swing, level-neutral) | trem-1/8 (tremolo — sine amp) | random-1/16 (S&H — a deterministic random filter level per 1/16, repeats with the loop) | sweep-up | sweep-down | off (musical starting points; applying a musical preset when motion was off also raises amount to 0.8 unless you pass amount). target = filter (cutoff motion, default) | amp (the envelope drives LEVEL — trance gate / chop) | pan (the envelope swings a balance-law auto-pan). amount = 0..1 motion depth (0 = off; on pan it is the swing width). rate = note value for the LFO period: 1/2 | 1/4 | 1/4T | 1/8 | 1/8T | 1/16 | 1/16T | 1/32 | bar (setting rate clears any pattern). pattern = array of those note values, one per bar, cycling — the riddim gesture (phase restarts at each bar line). shape = sine | triangle | saw | square | random (S&H step per cycle). filter = lp | hp | bp. resonance = 0..1 (squelch). depthOct = 1..8 octaves of cutoff travel. With ONLY panel given the tool just reads the current state.
OUTPUTS: success → { changes: { panel, sceneId, engaged, amount, mode, shape, filter, rate, pattern, resonance, depthOct, sweep } } + bus:updated event on mutation. Failure → 'no_project_bound', 'unsupported_value', or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      panel: {
        type: 'string',
        description: 'Which panel\'s bus: bass (typical) | drums | synths | pads | loops | ... (or a generator plugin id)',
      },
      preset: {
        type: 'string',
        enum: Object.keys(MOTION_PRESETS),
        description: 'Musical starting point; explicit fields below overlay on top. "off" zeroes the amount.',
      },
      amount: { type: 'number', description: 'Motion depth 0..1 (0 = off).' },
      rate: {
        type: 'string',
        description: 'LFO period as a note value (1/4, 1/8, 1/8T, 1/16, ...). Clears any pattern.',
      },
      pattern: {
        type: 'array',
        items: { type: 'string' },
        description: 'Per-bar note values cycling bar by bar, e.g. ["1/4","1/4","1/8","1/8T"]. Empty array clears.',
      },
      target: { type: 'string', enum: ['filter', 'amp', 'pan'], description: 'What the envelope drives: filter cutoff (default), amp/level (trance gate), or pan (auto-pan).' },
      shape: { type: 'string', enum: ['sine', 'triangle', 'saw', 'square', 'random'], description: 'LFO waveform (random = deterministic S&H step per cycle).' },
      filter: { type: 'string', enum: ['lp', 'hp', 'bp'], description: 'Filter type (default lp).' },
      resonance: { type: 'number', description: 'Filter resonance 0..1 (default 0.35).' },
      depthOct: { type: 'number', description: 'Octaves of cutoff travel 1..8 (default 4).' },
    },
    required: ['panel'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_bus_motion';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    const sceneCheck = await requireActiveSceneAsync(action);
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const panelCheck = resolvePanel(params.panel, action);
    if (!panelCheck.ok) return panelCheck.errorResult;

    return runBusMotion(action, params, panelCheck, sceneCheck.sceneId);
  },
};

/** The tool's body after its prerequisites (S-573: shared with the core route, as runBusSidechain). */
export async function runBusMotion(
  action: string,
  params: Record<string, unknown>,
  panelCheck: { panel: string; pluginId: string },
  sceneId: string
): Promise<OperationResult> {
  const unsupported = (message: string): OperationResult => ({
    success: false,
    action,
    message,
    error: 'unsupported_value',
    remediation: mkRemediation('unsupported_value', { retryable: false }),
  });

  // Build the update: preset first, explicit fields overlay.
  const update: PanelBusMotionUpdate = {};
  const presetGiven = typeof params.preset === 'string';
  if (presetGiven) {
    const preset = MOTION_PRESETS[params.preset as string];
    if (!preset) {
      return unsupported(
        `Unknown motion preset "${String(params.preset)}". Valid presets: ${Object.keys(MOTION_PRESETS).join(', ')}.`
      );
    }
    Object.assign(update, preset);
  }
  if (typeof params.amount === 'number') update.amount = params.amount;
  if (params.rate !== undefined) {
    const qn = rateTokenToQn(params.rate);
    if (qn === null) {
      return unsupported(
        `Unknown rate "${String(params.rate)}". Valid note values: ${Object.keys(RATE_TOKEN_QN).join(', ')}.`
      );
    }
    update.rateQn = qn;
    update.patternQn = []; // a single rate replaces any per-bar pattern
    update.mode = update.mode ?? 'lfo';
  }
  if (params.pattern !== undefined) {
    if (!Array.isArray(params.pattern)) {
      return unsupported('pattern must be an array of note values, e.g. ["1/4","1/8"].');
    }
    const patternQn: number[] = [];
    for (const token of params.pattern) {
      const qn = rateTokenToQn(token);
      if (qn === null) {
        return unsupported(
          `Unknown pattern entry "${String(token)}". Valid note values: ${Object.keys(RATE_TOKEN_QN).join(', ')}.`
        );
      }
      patternQn.push(qn);
    }
    update.patternQn = patternQn;
    update.mode = update.mode ?? 'lfo';
  }
  if (params.target !== undefined) {
    if (params.target !== 'filter' && params.target !== 'amp' && params.target !== 'pan') {
      return unsupported(`Unknown target "${String(params.target)}" (filter | amp | pan).`);
    }
    update.target = params.target;
  }
  if (params.shape !== undefined) update.shape = params.shape as PanelBusMotionUpdate['shape'];
  if (params.filter !== undefined) update.filter = params.filter as PanelBusMotionUpdate['filter'];
  if (typeof params.resonance === 'number') update.resonance01 = params.resonance;
  if (typeof params.depthOct === 'number') update.depthOct = params.depthOct;

  const mutating = Object.keys(update).length > 0;
  // (sceneId: the active scene, resolved by the caller)
  try {
    const current = await invokeBusHostMethod<PanelBusMotionState>(
      panelCheck.pluginId, 'getPanelBusMotion', [sceneId], sceneId
    );

    let state = current;
    if (mutating) {
      // A musical preset with no explicit amount, applied while motion is
      // silent, would be inaudible — give it a working depth.
      if (
        presetGiven &&
        params.preset !== 'off' &&
        update.amount === undefined &&
        current.amount <= 0
      ) {
        update.amount = 0.8;
      }
      await invokeBusHostMethod<void>(
        panelCheck.pluginId, 'setPanelBusMotion', [sceneId, update], sceneId
      );
      state = await invokeBusHostMethod<PanelBusMotionState>(
        panelCheck.pluginId, 'getPanelBusMotion', [sceneId], sceneId
      );
    }

    const summary = motionSummary(state);
    return {
      success: true,
      action,
      message: mutating
        ? `${panelCheck.panel} bus motion set: ${summary}.`
        : `${panelCheck.panel} bus motion is ${state.engaged ? summary : 'not configured'}.`,
      changes: {
        panel: panelCheck.panel,
        sceneId,
        engaged: state.engaged,
        amount: state.amount,
        target: state.target ?? 'filter',
        mode: state.mode,
        shape: state.shape,
        filter: state.filter,
        rate: qnToRateLabel(state.rateQn ?? 0.5),
        pattern: (state.patternQn ?? []).map(qnToRateLabel),
        resonance: state.resonance01,
        depthOct: state.depthOct,
        sweep: {
          fromHz: state.sweepFromHz,
          toHz: state.sweepToHz,
          curve: state.sweepCurve,
        },
      },
      events: mutating
        ? [makeDomainEvent('bus:updated', { panel: panelCheck.panel, sceneId, op: 'motion' })]
        : undefined,
    };
  } catch (err: unknown) {
    return hostFailure(action, panelCheck.panel, err);
  }
}

export const busTools: ToolDefinition[] = [dsl_bus_inspect, dsl_bus_volume, dsl_bus_set_fx, dsl_bus_sidechain, dsl_bus_motion];
