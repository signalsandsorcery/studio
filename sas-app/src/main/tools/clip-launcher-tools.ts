/**
 * Clip-launcher tools (Phase 3): the engine's clip-launcher mode flag and its launch quantisation (session-only
 * engine state).
 *
 * D-674: these lived in deck-queue-tools.ts beside the loop-b queue tools (deck_queue_scene, deck_clear_queue,
 * deck_get_queue), which were retired with Deck B; the clip-launcher tools stay.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import type { LaunchQuantisationType } from '../../shared/types/deck.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation } from '../services/next-steps-engine';
import { nothingHeard } from './lib/nothing-heard';
import { requireProjectAsync } from './lib/prerequisites';

// ---------------------------------------------------------------------------
// Clip-launcher controls (Phase 3)
// ---------------------------------------------------------------------------

/**
 * Exhaustive value set for `LaunchQuantisationType`. The `satisfies
 * Record<LaunchQuantisationType, true>` check fails to compile if the union
 * in deck.types.ts gains/loses a literal, so the schema enum cannot drift.
 * (Deliberately NOT `LAUNCH_QUANTISATION_OPTIONS`, which is a curated UI
 * display list that omits 'thirtysecond'.)
 */
const LAUNCH_QUANTISATION_VALUE_SET = {
  none: true,
  bar: true,
  twoBar: true,
  fourBar: true,
  eightBar: true,
  beat: true,
  half: true,
  quarter: true,
  eighth: true,
  sixteenth: true,
  thirtysecond: true,
} as const satisfies Record<LaunchQuantisationType, true>;

const LAUNCH_QUANTISATION_VALUES = Object.keys(
  LAUNCH_QUANTISATION_VALUE_SET
) as LaunchQuantisationType[];

export const clip_launcher_set_enabled: ToolDefinition = {
  name: 'clip_launcher_set_enabled',
  scope: 'project',
  deferLoading: true,
  emits: ['clip-launcher:enabled-changed'],
  cli: {
    command: 'clip-launcher set-enabled',
    examples: [
      'sas clip_launcher_set_enabled --enabled',
      'sas run clip_launcher_set_enabled -p enabled=false',
    ],
  },
  description: `Turn the engine's clip-launcher mode flag on or off. Changing it STOPS both decks (turning it off also rewinds them to the start); setting the value it already has does nothing. It does not change how deck_play or scene_activate play: those use the deck clocks in either mode. Session-only: not saved with the project and not an undo step.

WHEN TO USE: The user explicitly asks to switch clip-launcher mode on or off.
WHEN NOT TO USE: Routine playback (deck_play works the same either way), and never mid-performance without being asked: a change stops playback.
INPUTS: enabled=true|false (required).
OUTPUTS: success → { changes: { enabled }, events: [clip-launcher:enabled-changed] }.
PREREQUISITES: project_bound.`,
  inputSchema: {
    type: 'object',
    properties: {
      enabled: {
        type: 'boolean',
        description: 'true = clip-launcher mode on, false = off (a change stops both decks)',
      },
    },
    required: ['enabled'],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('clip_launcher_set_enabled');
    if (!projectCheck.ok) return projectCheck.errorResult;
    if (typeof params.enabled !== 'boolean') {
      return {
        success: false,
        action: 'clip_launcher_set_enabled',
        message: 'enabled must be a boolean',
        error: 'Invalid enabled',
        remediation: mkRemediation('validation_failed', {
          reason: `enabled must be true or false (got ${String(params.enabled)}).`,
          fix: 'Pass enabled=true or enabled=false.',
        }),
      };
    }

    try {
      const { getSharedEngine } = await import('../../audio-engine/engine-client');
      const engine = await getSharedEngine();
      const result = await engine.clipLauncherSetEnabled(params.enabled);
      if (!result.ok) {
        return {
          success: false,
          action: 'clip_launcher_set_enabled',
          message: `Failed to ${params.enabled ? 'enable' : 'disable'} clip launcher: ${result.error}`,
          error: result.error,
          remediation: mkRemediation('engine_unreachable', { retryable: true }),
        };
      }
      return {
        success: true,
        action: 'clip_launcher_set_enabled',
        message: `Clip launcher ${params.enabled ? 'enabled' : 'disabled'}`,
        changes: { enabled: params.enabled },
        events: [
          makeDomainEvent('clip-launcher:enabled-changed', {
            enabled: params.enabled,
          }),
        ],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'clip_launcher_set_enabled',
        message: `Failed to set clip-launcher mode: ${msg}`,
        error: msg,
        remediation: mkRemediation('engine_unreachable', { retryable: true }),
      };
    }
  },
};

export const clip_launcher_set_quantisation: ToolDefinition = {
  name: 'clip_launcher_set_quantisation',
  scope: 'project',
  notOffered: true,
  cli: {
    command: 'clip-launcher set-quantisation',
    examples: [
      'sas clip_launcher_set_quantisation --type bar',
      'sas run clip_launcher_set_quantisation -p type=fourBar',
    ],
  },
  description: `Changes nothing that is heard: no deck reads a launch quantisation. deck_play and scene_activate keep their own timing.

INPUTS: type — one of: ${LAUNCH_QUANTISATION_VALUES.join(', ')} (required).
OUTPUTS: success → a message that nothing was changed. Invalid type → unsupported_value listing the allowed values.`,
  inputSchema: {
    type: 'object',
    properties: {
      type: {
        type: 'string',
        description: 'Launch quantisation grid',
        enum: [...LAUNCH_QUANTISATION_VALUES],
      },
    },
    required: ['type'],
  },
  async handler(params): Promise<OperationResult> {
    const rawType = String(params.type ?? '');
    if (!(LAUNCH_QUANTISATION_VALUES as string[]).includes(rawType)) {
      return {
        success: false,
        action: 'clip_launcher_set_quantisation',
        message: 'Unsupported quantisation type',
        error: 'Invalid type',
        remediation: mkRemediation('unsupported_value', {
          reason: `type must be one of ${LAUNCH_QUANTISATION_VALUES.join(', ')} (got ${String(params.type)}).`,
          fix: "Pick one of the listed quantisation grids, e.g. type='bar'.",
        }),
      };
    }
    return nothingHeard('clip_launcher_set_quantisation', 'no deck reads this setting. deck_play and scene_activate keep their own timing.');
  },
};

export const clipLauncherTools: ToolDefinition[] = [
  clip_launcher_set_enabled,
  clip_launcher_set_quantisation,
];
