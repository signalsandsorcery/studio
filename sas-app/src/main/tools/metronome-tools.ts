/**
 * The metronome's two tools (#683 item 13): `metronome_get` and `metronome_set`. The button in the transport bar calls
 * these same tools (D-499). The click itself is the engine's; see services/metronome.ts.
 */
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation } from '../services/next-steps-engine';
import { METRONOME_SETTING_KEY, MetronomeError, getMetronome, setMetronome } from '../services/metronome';

function refusal(action: string, err: unknown): OperationResult {
  const error = err instanceof MetronomeError ? err.code : 'ENGINE_ERROR';
  const message = err instanceof Error ? err.message : String(err);
  const category = error === 'INVALID_PARAMS' ? 'validation_failed' : error === 'METRONOME_UNAVAILABLE' ? 'engine_feature_unavailable' : 'engine_unreachable';
  return {
    success: false, action, message, error,
    remediation: mkRemediation(category, {
      reason: message,
      retryable: category === 'engine_unreachable',
      fix: category === 'validation_failed' ? 'Pass enabled=true or enabled=false.'
        : category === 'engine_feature_unavailable' ? 'Nothing to do: this audio engine has no metronome. Read metronome_get to see when it has one (supported: true).'
          : 'Read metronome_get to see what the engine is doing before another request.',
    }),
  };
}

export const metronome_get: ToolDefinition = {
  name: 'metronome_get',
  readOnly: true,
  deferLoading: true,
  scope: 'project',
  cli: { command: 'metronome get', examples: ['sas metronome get', 'sas --json metronome get'] },
  description: `Read whether the metronome (a click on every beat of what plays, heard only while monitoring) is on, and whether this audio engine has one.

WHEN TO USE: Before switching the click, or to tell the user why there is none.
WHEN NOT TO USE: For the tempo or the meter the click follows, use dsl_get_tempo_info and scene_get_time_signature.
INPUTS: none.
OUTPUTS: success → { changes: { enabled, supported, reason? } }. supported=false means this engine has no click yet: enabled is then false and reason says so.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'metronome_get';
    try {
      const state = await getMetronome();
      return {
        success: true, action,
        message: !state.supported ? state.reason ?? 'This audio engine has no metronome.' : `The metronome is ${state.enabled ? 'on' : 'off'}.`,
        changes: { ...state },
      };
    } catch (err) {
      return refusal(action, err);
    }
  },
};

export const metronome_set: ToolDefinition = {
  name: 'metronome_set',
  deferLoading: true,
  scope: 'project',
  emits: ['settings:changed'],
  cli: { command: 'metronome set', examples: ['sas run metronome_set -p enabled=true', 'sas run metronome_set -p enabled=false'] },
  description: `Switch the metronome on or off: a click on every beat of what plays, with the first beat of each bar accented, made by the audio engine from the scene's meter and tempo. It is heard while monitoring only: never in a render, an export, a frozen stem or a recording. The setting belongs to this computer, not to the project, and is not an undo step.

WHEN TO USE: The user asks for a click, a metronome or a count to play or record against, or asks to silence it.
WHEN NOT TO USE: To change how fast or in what meter it clicks: set the tempo (dsl_set_tempo) or the scene's meter (scene_set_time_signature); the click follows.
INPUTS: enabled=true or enabled=false (required).
OUTPUTS: success → { changes: { enabled, supported: true } }, the engine's own state after the switch. Failure → { error: METRONOME_UNAVAILABLE } when this engine has no click (nothing changed), INVALID_PARAMS for anything but true or false.`,
  inputSchema: {
    type: 'object',
    properties: { enabled: { type: 'boolean', description: 'true: the click is on. false: off.' } },
    required: ['enabled'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'metronome_set';
    try {
      const state = await setMetronome(params.enabled);
      return {
        success: true, action,
        message: `The metronome is ${state.enabled ? 'on' : 'off'}.`,
        changes: { ...state },
        events: [makeDomainEvent('settings:changed', { key: METRONOME_SETTING_KEY })],
      };
    } catch (err) {
      return refusal(action, err);
    }
  },
};

export const metronomeTools: ToolDefinition[] = [metronome_get, metronome_set];
