/**
 * dsl_sweep — shaped phrase automation for builds and drops: sweep any FX
 * parameter from → to over N bars (linear or exponential-feel progress).
 *
 * The agent names a musical gesture; the tool converts bars → seconds at the
 * scene's BPM/meter and pushes an AutomationCurve via
 * plugin.setParameterAutomation — the exact mechanism transition fades use
 * (track.setVolumeAutomation), generalized to every automatable parameter.
 * Deliberately SHAPED, not a raw point-list API (the ledger precedent on
 * setTrackVolumeAutomation).
 *
 * Contracts worth knowing:
 *  - Curves are seconds-based and authored from edit time 0 (where scene
 *    renders start): they bake into bounces and re-read on loop wrap. A BPM
 *    change stretches them out of musical time — re-run the sweep after
 *    tempo changes (the fade-builder discipline; fades share it).
 *  - Values are in the parameter's OWN range (the dsl_fx_set_param domain);
 *    the engine clamps to the parameter's min/max.
 *  - A sweep is a sound edit: frozen tracks auto-unfreeze via the selector
 *    gate ('dsl_sweep' in SOUND_EDIT_TOOL_ACTIONS).
 */

import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import type { PluginParamAutomationPoint } from '../../audio-engine/bridge-interface';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { findFxBySelector, requireActiveSceneAsync, requireProjectAsync } from './lib/prerequisites';
import { engineFailureRemediation, mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';

const SWEEP_POINTS = 17; // dense enough for exp curves; linear pairs interpolate anyway

function buildSweepPoints(
  from: number,
  to: number,
  totalSeconds: number,
  curve: 'lin' | 'exp'
): PluginParamAutomationPoint[] {
  const points: PluginParamAutomationPoint[] = [];
  for (let i = 0; i < SWEEP_POINTS; i++) {
    const p = i / (SWEEP_POINTS - 1);
    const shaped = curve === 'exp' ? p * p : p;
    points.push({
      timeSeconds: p * totalSeconds,
      value: from + (to - from) * shaped,
      curve: 0,
    });
  }
  return points;
}

const dsl_sweep: ToolDefinition = {
  name: 'dsl_sweep',
  cli: {
    command: 'sweep',
    examples: [
      'sas sweep --track pads --fx reverb --param-name "wet" --from 0.1 --to 0.6 --bars 8',
      'sas run dsl_sweep -p track=lead -p fx="Surge XT" -p paramName=cutoff -p from=0.2 -p to=0.9 -p bars=8 -p curve=exp',
      'sas run dsl_sweep -p track=pads -p fx=reverb -p paramName=wet -p clear=true',
    ],
  },
  description: `Sweep one FX (or instrument) parameter from a start value to an end value over N bars — the classic build/drop gesture (filter opens, reverb swells, brightness rises into a transition). Writes a real automation curve in the engine: it plays live, bakes into every bounce, and re-reads each loop pass.

WHEN TO USE: "open the filter over 8 bars", "swell the reverb into the drop", "sweep the lead's cutoff up across the scene", "clear the sweep on the pads' reverb". For a tempo-synced repeating wobble/gate use dsl_bus_motion instead — sweeps are one phrase-length trajectory, not an LFO.
INPUTS: track + fx selectors (same resolution as dsl_fx_set_param), AND paramIndex OR paramName (case-insensitive substring). from/to = values in the parameter's own range (see dsl_fx_set_param; the engine clamps). bars = sweep length (defaults to the scene's full loop). curve = lin | exp (exp starts slow, finishes fast — right for frequency-ish params). clear=true removes the parameter's automation instead (static value returns).
CAVEAT: curves are authored at the CURRENT tempo — after a BPM change, re-run the sweep to re-fit it to musical time.
OUTPUTS: success → { changes: { trackId, fxName, paramIndex, paramName, from, to, bars, seconds, curve } }. Failure → 'no_project_bound', 'track_not_found', 'clarification_needed', 'validation_failed', 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', aliases: ['trackId'] },
      fx: { type: 'string', aliases: ['fxId', 'pluginId'] },
      paramIndex: { type: 'number', description: '0-based parameter index. Preferred when known.' },
      paramName: {
        type: 'string',
        description: 'Parameter name (case-insensitive substring match). Use when paramIndex is unknown.',
      },
      from: { type: 'number', description: 'Start value, in the parameter\'s own range.' },
      to: { type: 'number', description: 'End value, in the parameter\'s own range.' },
      bars: { type: 'number', description: 'Sweep length in bars (default: the scene\'s loop length).' },
      curve: { type: 'string', enum: ['lin', 'exp'], description: 'Progress shape (default lin).' },
      clear: { type: 'boolean', description: 'true = remove this parameter\'s automation instead of sweeping.' },
    },
    required: ['track', 'fx'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_sweep';
    const trackSelector = String(params.track ?? '');
    const fxSelector = String(params.fx ?? '');
    const clear = params.clear === true;

    const invalid = (reason: string): OperationResult => {
      const base = mkRemediation('validation_failed', { reason });
      return {
        success: false,
        action,
        message: reason,
        error: 'Invalid input',
        remediation: base,
        suggestion: remediationToSuggestion(base),
      };
    };

    const hasIndex = typeof params.paramIndex === 'number' && Number.isInteger(params.paramIndex);
    const hasName = typeof params.paramName === 'string' && (params.paramName as string).trim().length > 0;
    if (!hasIndex && !hasName) {
      return invalid('Pass either `paramIndex` (integer) or `paramName` (string).');
    }

    const from = params.from;
    const to = params.to;
    if (!clear) {
      if (typeof from !== 'number' || !Number.isFinite(from)) return invalid('`from` must be a finite number.');
      if (typeof to !== 'number' || !Number.isFinite(to)) return invalid('`to` must be a finite number.');
    }
    const curve = params.curve === 'exp' ? 'exp' : 'lin';
    if (params.curve !== undefined && params.curve !== 'lin' && params.curve !== 'exp') {
      return invalid(`Unknown curve "${String(params.curve)}" (lin | exp).`);
    }

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const sceneGate = await requireActiveSceneAsync(action);
    if (!sceneGate.ok) return sceneGate.errorResult;

    const fxGate = await findFxBySelector(trackSelector, fxSelector, action);
    if (!fxGate.ok) return fxGate.errorResult;

    try {
      const engine = await getSharedEngine();

      // paramName → index (the dsl_fx_set_param resolution, verbatim).
      let resolvedIndex = hasIndex ? (params.paramIndex as number) : -1;
      let resolvedName: string | undefined;
      if (!hasIndex) {
        const listResult = await engine.listPluginParameters(fxGate.trackId, fxGate.fxIndex);
        if (!listResult.ok || !listResult.data) {
          const base = engineFailureRemediation(listResult, {
            reason: `Could not enumerate parameters on ${fxGate.fxName}: ${listResult.error ?? 'unknown'}.`,
          });
          return {
            success: false,
            action,
            message: 'Failed to enumerate plugin parameters',
            error: listResult.error ?? 'engine error',
            remediation: base,
            suggestion: remediationToSuggestion(base),
          };
        }
        const needle = (params.paramName as string).toLowerCase();
        const hit = listResult.data.find((p) => (p.name ?? '').toLowerCase().includes(needle));
        if (!hit) {
          const available = listResult.data.map((p) => p.name).filter(Boolean).join(', ');
          const base = mkRemediation('validation_failed', {
            reason: `Parameter '${String(params.paramName)}' not found on ${fxGate.fxName}.`,
            fix: `Available parameters: ${available || '(none)'}.`,
          });
          return {
            success: false,
            action,
            message: `Parameter '${String(params.paramName)}' not found on ${fxGate.fxName}`,
            error: 'Parameter not found',
            remediation: base,
            suggestion: remediationToSuggestion(base),
            changes: {
              availableParameters: listResult.data.map((p, i) => ({ index: i, name: p.name ?? null })),
            },
          };
        }
        resolvedIndex = listResult.data.indexOf(hit);
        resolvedName = hit.name;
      }

      if (clear) {
        const clearResult = await engine.setPluginParameterAutomation(
          fxGate.trackId, fxGate.fxIndex, resolvedIndex, []
        );
        if (!clearResult.ok) {
          const base = engineFailureRemediation(clearResult, {
            reason: `Engine rejected the clear: ${clearResult.error ?? 'unknown'}.`,
          });
          return {
            success: false,
            action,
            message: 'Failed to clear parameter automation',
            error: clearResult.error ?? 'engine error',
            remediation: base,
            suggestion: remediationToSuggestion(base),
          };
        }
        return {
          success: true,
          action,
          message: `Cleared the sweep on ${resolvedName ?? `param[${resolvedIndex}]`} (${fxGate.fxName}, ${fxGate.trackName}); the static value is back in charge.`,
          changes: {
            trackId: fxGate.trackId,
            trackName: fxGate.trackName,
            fxName: fxGate.fxName,
            paramIndex: resolvedIndex,
            paramName: resolvedName ?? null,
            cleared: true,
          },
        };
      }

      // bars → seconds at the scene's BPM + meter.
      const bpmResult = await engine.transportGetBPM();
      const bpm = bpmResult.ok && typeof bpmResult.data === 'number' && bpmResult.data > 0
        ? bpmResult.data
        : 120;
      const barQn = 4;
      const sceneBars = 0;
      // The scene's bar shape was the retired music DB's (D-672), whose read threw: explicit bars, 4/4 bar length.

      const bars = typeof params.bars === 'number' && params.bars > 0 ? params.bars : sceneBars;
      if (!bars || bars <= 0) {
        return invalid('`bars` is required when the scene has no bar count yet.');
      }
      const seconds = bars * barQn * (60 / bpm);
      const points = buildSweepPoints(from as number, to as number, seconds, curve);

      const setResult = await engine.setPluginParameterAutomation(
        fxGate.trackId, fxGate.fxIndex, resolvedIndex, points
      );
      if (!setResult.ok) {
        const base = engineFailureRemediation(setResult, {
          reason: `Engine rejected the sweep: ${setResult.error ?? 'unknown'}.`,
        });
        return {
          success: false,
          action,
          message: 'Failed to write the sweep',
          error: setResult.error ?? 'engine error',
          remediation: base,
          suggestion: remediationToSuggestion(base),
        };
      }

      return {
        success: true,
        action,
        message: `Sweeping ${resolvedName ?? `param[${resolvedIndex}]`} on ${fxGate.fxName} (${fxGate.trackName}) ${from} → ${to} over ${bars} bar${bars === 1 ? '' : 's'} (${curve}, ${seconds.toFixed(1)}s at ${Math.round(bpm)} BPM). Bakes into bounces; re-run after BPM changes.`,
        changes: {
          trackId: fxGate.trackId,
          trackName: fxGate.trackName,
          fxName: fxGate.fxName,
          paramIndex: resolvedIndex,
          paramName: resolvedName ?? null,
          from,
          to,
          bars,
          seconds,
          curve,
        },
        nextSteps: [
          {
            description: 'Clear the sweep (static value returns)',
            cli: `sas run dsl_sweep -p track=${JSON.stringify(fxGate.trackName)} -p fx=${JSON.stringify(fxGate.fxName)} -p paramIndex=${resolvedIndex} -p clear=true`,
            mcp: {
              tool: 'dsl_sweep',
              args: { track: fxGate.trackName, fx: fxGate.fxName, paramIndex: resolvedIndex, clear: true },
            },
            priority: 'secondary',
          },
        ],
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const base = engineFailureRemediation(err, { reason: msg });
      return {
        success: false,
        action,
        message: `Sweep failed: ${msg}`,
        error: msg,
        remediation: base,
        suggestion: remediationToSuggestion(base),
      };
    }
  },
};

export const sweepTools: ToolDefinition[] = [dsl_sweep];
