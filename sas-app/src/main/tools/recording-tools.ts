import { recordingLatencyResult } from './core/core-recording-latency-handlers';
/**
 * Recording tools (Phase 4.3) — agent access to audio capture, mirroring
 * the engine flows the recorder plugin (`plugin-host-mixins/recording.ts`)
 * and the `audioDevice:*` IPC handlers use.
 *
 * recording_start is `irreversible: true` — recording captures the user's
 * microphone; an agent must not start it silently (the registry's approval
 * gate surfaces an in-chat card / consent modal). Stopping, monitoring and
 * level reads are not gated.
 *
 * Recordings land in `<userData>/agent-recordings/`; recording_stop hands
 * the final WAV path forward with a dsl_sample_add next step so the agent
 * can fold the take into the scene.
 */

import { CORE_RECORDING_READ_HANDLERS } from './core/core-recording-read-handlers';
import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { engineFailureRemediation, mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { getSharedEngine } from '../../audio-engine/engine-client';
import {
  requireProjectAsync,
  requireTransitionNotRendering,
} from './lib/prerequisites';
import {
  autoCalibrateInputGain,
} from '../services/input-calibration-service';
import { CALIBRATE_ABOUT } from '../../shared/latency-calibration';
import { clearCoreRecordingInputClip } from '../services/core-recording-clip-clear';
import { recordingMonitoringResult } from './core/core-recording-monitoring-handlers';
import { recordingClipClearResult } from './core/core-recording-clip-handlers';

async function resolveOutputDir(): Promise<string> {
  const { app } = await import('electron');
  const path = await import('path');
  return path.join(app.getPath('userData'), 'agent-recordings');
}

export const recording_start: ToolDefinition = {
  name: 'recording_start',
  opensInput: true,
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  emits: ['recording:started'],
  cli: {
    command: 'recording start',
    examples: ['sas recording start', 'sas run recording_start -p deviceId=<id>'],
  },
  description: `Start recording from the audio input device (microphone/line-in) into a chunked WAV session. Requires user approval — recording captures the user's input signal.

WHEN TO USE: The user asks to record themselves / an instrument. Pair with recording_stop, then dsl_sample_add to fold the take into the scene.
INPUTS: deviceId (optional — platform default input when omitted).
OUTPUTS: success → { changes: { outputDir, sampleRate, deviceId } }. Refuses while a transition render holds the global lock.`,
  inputSchema: {
    type: 'object',
    properties: {
      deviceId: { type: 'string', description: 'Input device id (platform default when omitted)' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('recording_start');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const lockCheck = await requireTransitionNotRendering('recording_start');
    if (!lockCheck.ok) return lockCheck.errorResult;

    try {
      const engine = await getSharedEngine();
      // Sample-perfect recording: open the recorder at the engine's
      // negotiated sample rate (same logic as the recorder plugin) so the
      // WAV never needs a timing-smearing resample.
      let sampleRate = 48000;
      try {
        const srResult = await engine.getEngineSampleRate();
        if (srResult.ok && srResult.data && srResult.data.sampleRate > 0) {
          sampleRate = srResult.data.sampleRate;
        }
      } catch {
        // default stands
      }
      const outputDir = await resolveOutputDir();
      const deviceId = typeof params.deviceId === 'string' ? params.deviceId : '';
      const result = await engine.startRecording(deviceId, outputDir, {
        channels: 1,
        bitDepth: 16,
        sampleRate,
      });
      if (!result.ok) {
        return {
          success: false,
          action: 'recording_start',
          message: `Engine refused to start recording: ${result.error ?? 'unknown'}`,
          error: result.error ?? 'recording_start_failed',
          remediation: engineFailureRemediation(result),
        };
      }
      return {
        success: true,
        action: 'recording_start',
        message: `Recording started (${sampleRate} Hz) → ${outputDir}`,
        changes: { outputDir, sampleRate, deviceId: deviceId || 'platform-default' },
        events: [
          makeDomainEvent('recording:started', {
            deviceName: deviceId || 'platform-default',
          }),
        ],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'recording_start',
        message: `Failed to start recording: ${msg}`,
        error: msg,
        remediation: mkRemediation('engine_unreachable', { retryable: true }),
      };
    }
  },
};

export const recording_stop: ToolDefinition = {
  name: 'recording_stop',
  scope: 'project',
  deferLoading: true,
  emits: ['recording:stopped'],
  cli: {
    command: 'recording stop',
    examples: ['sas recording stop'],
  },
  description: `Stop the active recording session and wait until the take is written (5 seconds at most).

OUTPUTS: success → { changes: { sessionId, chunks, durationMs, finished } } plus the next steps: recording_sessions to review the take, recording_attach to put a chunk on a track. finished=false: the take is still being written; ask recording_sessions with the sessionId until its state is "stopped". lostFrames, lostAtFrame, lostCount (only when sound is missing in the take): silence stands in its place.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const projectCheck = await requireProjectAsync('recording_stop');
    if (!projectCheck.ok) return projectCheck.errorResult;
    try {
      const engine = await getSharedEngine();
      const result = await engine.stopRecording();
      if (!result.ok || !result.data) {
        return {
          success: false,
          action: 'recording_stop',
          message: `Engine refused to stop recording: ${result.error ?? 'no active session?'}`,
          error: result.error ?? 'recording_stop_failed',
          remediation: engineFailureRemediation(result),
        };
      }
      const { finalChunkPath, durationMs } = result.data;
      return {
        success: true,
        action: 'recording_stop',
        message: `Recording stopped (${Math.round(durationMs / 100) / 10}s) → ${finalChunkPath}`,
        changes: { filePath: finalChunkPath, durationMs },
        events: [
          makeDomainEvent('recording:stopped', { filePath: finalChunkPath, durationMs }),
        ],
        nextSteps: [
          {
            description: 'Add the recorded take to the active scene as a sample track',
            cli: `sas run dsl_sample_add -p filePath="${finalChunkPath}"`,
            mcp: { tool: 'dsl_sample_add', args: { filePath: finalChunkPath } },
            priority: 'primary',
          },
        ],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'recording_stop',
        message: `Failed to stop recording: ${msg}`,
        error: msg,
        remediation: mkRemediation('engine_unreachable', { retryable: true }),
      };
    }
  },
};

export const input_monitoring_start: ToolDefinition = {
  name: 'input_monitoring_start',
  opensInput: true,
  emits: [],
  emitsNone: 'Acknowledges a request to open input metering; it observes no monitoring-state transition and routes no audio, so there is no state change to announce (read it with recording_get_input_level).',
  scope: 'project',
  deferLoading: true,
  cli: { command: 'input monitor-start', examples: ['sas input monitor-start'] },
  description: `Request input metering for the current core project. This opens the input for level readings, not audible input-to-output routing.
INPUTS: deviceId (optional — engine-configured input, then platform default when omitted).
OUTPUTS: success → { changes: { acknowledged: true } }; acknowledgment is not an observed monitoring-state transition.`,
  inputSchema: {
    type: 'object',
    properties: { deviceId: { type: 'string', description: 'Input device id (configured/default input when omitted)' } },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    return recordingMonitoringResult('input_monitoring_start', params);
  },
};

export const input_monitoring_stop: ToolDefinition = {
  name: 'input_monitoring_stop',
  emits: [],
  emitsNone: 'Acknowledges a request to stop input metering (a no-op while recording); it does not assert that monitoring stopped, so there is no state change to announce.',
  scope: 'project',
  deferLoading: true,
  cli: { command: 'input monitor-stop', examples: ['sas input monitor-stop'] },
  description: `Request that input metering stop for the current core project. During active recording the engine acknowledges this as a no-op: capture and its input remain running.
OUTPUTS: success → { changes: { acknowledged: true } }; this does not assert that monitoring stopped.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(params): Promise<OperationResult> {
    return recordingMonitoringResult('input_monitoring_stop', params);
  },
};

export const recording_get_input_level: ToolDefinition = {
  name: 'recording_get_input_level',
  readOnly: true,
  scope: 'project',
  deferLoading: true,
  cli: {
    command: 'input level',
    examples: ['sas input level'],
  },
  description: `Read the live input meter: peak dBFS/linear, clip flag, and whether the meter is active (recording or monitoring running).

WHEN TO USE: "is my mic too hot?", level checks before recording_start.
OUTPUTS: success → { changes: { peakDb, peakLinear, clipped, active } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(params): Promise<OperationResult> {
    return CORE_RECORDING_READ_HANDLERS.recording_get_input_level(params);
  },
};

// ---------------------------------------------------------------------------
// input_set_gain (Phase 4 — auto-calibration; mirrors audioDevice:autoSetInputGain)
// ---------------------------------------------------------------------------

export const input_set_gain: ToolDefinition = {
  name: 'input_set_gain',
  opensInput: true,
  scope: 'project',
  deferLoading: true,
  // Records a short mic probe — like recording_start, an agent must not
  // capture the user's input silently (registry approval gate on chat).
  irreversible: true,
  emits: ['input:gain-changed'],
  cli: {
    command: 'input auto-gain',
    examples: ['sas input auto-gain', 'sas run input_set_gain -p targetDb=-9'],
  },
  description: `AUTO-CALIBRATE the recording input gain: records a short probe (~1.5s) from the input device at unity gain, measures the peak, and sets the gain so that peak lands at the target dBFS (default -6). Requires user approval — the probe captures the user's microphone/line-in. If the input is silent the gain is left unchanged (adjusted=false). On probe failure the previous gain is restored. To set an EXPLICIT dB value without recording anything, use audio_set_input_gain instead.

WHEN TO USE: "set my mic level automatically", "my recordings are too quiet/clipping — fix the gain", before a recording session. Ask the user to make sound at performance level during the probe.
WHEN NOT TO USE: When the user names a dB value — use audio_set_input_gain.
INPUTS: captureMs=<number> (100-10000, optional, default 1500), targetDb=<number> (-24..0, optional, default -6), noiseFloorDb=<number> (-120..0, optional, default -50).
OUTPUTS: success → { changes: { db, measuredPeakDb, adjusted, reason? } }. Refuses while a transition render holds the global lock.`,
  inputSchema: {
    type: 'object',
    properties: {
      captureMs: { type: 'number', description: 'Probe length in ms (100-10000). Default 1500.' },
      targetDb: { type: 'number', description: 'Target peak dBFS (-24..0). Default -6.' },
      noiseFloorDb: {
        type: 'number',
        description: 'Peaks below this dBFS count as silence (-120..0). Default -50.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'input_set_gain';
    const projectCheck = await requireProjectAsync(action);
    if (!projectCheck.ok) return projectCheck.errorResult;
    const lockCheck = await requireTransitionNotRendering(action);
    if (!lockCheck.ok) return lockCheck.errorResult;

    const bounds: Array<[key: 'captureMs' | 'targetDb' | 'noiseFloorDb', min: number, max: number]> = [
      ['captureMs', 100, 10000],
      ['targetDb', -24, 0],
      ['noiseFloorDb', -120, 0],
    ];
    const opts: { captureMs?: number; targetDb?: number; noiseFloorDb?: number } = {};
    for (const [key, min, max] of bounds) {
      if (params[key] === undefined) continue;
      const value = Number(params[key]);
      if (!Number.isFinite(value) || value < min || value > max) {
        const remediation = mkRemediation('validation_failed', {
          reason: `${key} must be between ${min} and ${max} (got ${params[key]}).`,
          fix: `Pass ${key} in ${min}..${max}, or omit it to use the default.`,
        });
        return {
          success: false,
          action,
          message: `${key} out of range`,
          error: `Invalid ${key}`,
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      opts[key] = value;
    }

    try {
      const result = await autoCalibrateInputGain(opts);
      if (result.error) {
        return {
          success: false,
          action,
          message: `Gain probe failed (previous gain restored): ${result.error}`,
          error: result.error,
          remediation: mkRemediation('engine_unreachable', { retryable: true }),
        };
      }
      const message = result.adjusted
        ? `Input gain auto-set to ${result.db} dB (measured peak ${result.measuredPeakDb?.toFixed(1)} dBFS)`
        : `Input looked silent (peak ${result.measuredPeakDb?.toFixed(1)} dBFS) — gain left at ${result.db} dB. Ask the user to make sound during the probe and retry.`;
      return {
        success: true,
        action,
        message,
        changes: {
          db: result.db,
          measuredPeakDb: result.measuredPeakDb,
          adjusted: result.adjusted,
          ...(result.reason ? { reason: result.reason } : {}),
        },
        events: [makeDomainEvent('input:gain-changed', { gainDb: result.db })],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action,
        message: `Failed to auto-set input gain: ${msg}`,
        error: msg,
        remediation: mkRemediation('engine_unreachable', { retryable: true }),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// input_set_latency (audioDevice:setRecordingLatencyOffset + audioRouting:probeMicLatency)
// ---------------------------------------------------------------------------

const measures = (params: Record<string, unknown>): boolean => params.probe === true || params.probe === 'true';

export const input_set_latency: ToolDefinition = {
  name: 'input_set_latency', scope: 'project', deferLoading: true,
  // The measurement is heard and listens; a number that is given does neither.
  irreversible: true,
  irreversibleWhen: measures,
  opensInput: measures,
  emits: ['settings:changed'],
  cli: { command: 'input set-latency', examples: ['sas run input_set_latency -p probe=true', 'sas run input_set_latency -p samples=512'] },
  description: `Set how much earlier new recordings are placed, for this computer, so that they lie on the beat: measured (probe=true) or as a number (samples). Requires an open project.

probe=true: ${CALIBRATE_ABOUT} Three answers have to agree; else nothing is changed and the message says why. It needs the user's approval, stopped playback and a chosen input, and takes a few seconds.
INPUTS: either probe=true, or samples=<integer from 0 through 2147483647>.
OUTPUTS: success → { changes: { samples, mode: 'measured' | 'manual', persisted: true, sampleRate?, uncertaintySamples? } }. Failures: NOT_HEARD, NOT_CLEAR, DEVICE_CHANGED or the engine's refusal, with what to do. For a write whose end is not known, errorDetails says applied/persisted 'unknown': never send it again automatically.`,
  inputSchema: { type: 'object', properties: {
    samples: { type: 'number', description: 'Nonnegative integer sample offset, maximum 2147483647.' },
    probe: { type: 'boolean', description: 'true: measure it with three clicks and save the result.' },
  }, required: [] },
  async handler(params): Promise<OperationResult> { return recordingLatencyResult(params); },
};

export const recording_clear_input_clip_indicator: ToolDefinition = {
  name: 'recording_clear_input_clip_indicator',
  emits: [],
  emitsNone: 'Acknowledges clearing the input meter\'s latched clip flag; the meter is polled (recording_get_input_level), no project or setting changes, so there is no domain event to announce.',
  scope: 'project',
  deferLoading: true,
  cli: { command: 'input clear-clip', examples: ['sas input clear-clip'] },
  description: `Acknowledge clearing the input meter's latched clip indicator. This does not start recording or monitoring, change gain, or guarantee the live signal will stay unclipped.
INPUTS: none.
OUTPUTS: success → { changes: { acknowledged: true } }. Inspect with recording_get_input_level afterward.
PREREQUISITES: project_bound.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    // The new public handler uses core admission itself, even without the registry interceptor.
    return recordingClipClearResult(() => clearCoreRecordingInputClip());
  },
};


/**
 * S-866 A1+A2: the recording store's tools (core-recording-store-handlers.ts serves them on a core project under the
 * store-recording lab switch; off, the registry answers the preview's words). This body runs only off a core project.
 */
function storeOnly(name: string): ToolDefinition['handler'] {
  return async (): Promise<OperationResult> => ({
    success: false,
    action: name,
    message: `${name} works on projects made with the new engine, with its recording store`,
    error: 'UNSUPPORTED_IN_LEGACY_PROJECT',
    remediation: mkRemediation('no_project_bound', { retryable: false }),
  });
}

const SESSION_ID = { type: 'string', description: 'The recording session id (32 hex characters), from recording_stop or recording_sessions' };
const CHUNKS = { type: 'array', items: { type: 'integer', minimum: 1 } };

export const recording_attach: ToolDefinition = {
  name: 'recording_attach',
  scope: 'project',
  deferLoading: true,
  cli: { command: 'recording attach', examples: ['sas run recording_attach -p sessionId=<sid> -p chunkIndex=1 -p trackId=<trackId>'] },
  description: `Place one recorded chunk on a track as a clip (the recording store imports it into the project and records where it went).

WHEN TO USE: after recording_stop, once per chunk you keep. When every chunk of the take is attached, the take leaves the recording store.
INPUTS: sessionId, chunkIndex (from 1), trackId; startFrames (optional, default 0); crossProject (optional: a take recorded in another project).
OUTPUTS: success → { changes: { clipId } }. A refusal names its code (ATTACH_ALREADY_CLAIMED, ATTACH_REFUSED, ...).`,
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: SESSION_ID,
      chunkIndex: { type: 'integer', minimum: 1, description: 'The chunk to attach (from 1)' },
      trackId: { type: 'string', description: 'The track the clip goes on' },
      startFrames: { type: 'integer', minimum: 0, description: 'Where the clip starts, in frames (default 0)' },
      crossProject: { type: 'boolean', description: 'Attach a take recorded in another project' },
    },
    required: ['sessionId', 'chunkIndex', 'trackId'],
  },
  handler: storeOnly('recording_attach'),
};

export const recording_store_status: ToolDefinition = {
  name: 'recording_store_status',
  scope: 'project',
  deferLoading: true,
  readOnly: true,
  cli: { command: 'recording store-status', examples: ['sas run recording_store_status'] },
  description: `Read the recording store's state: ready or blocked (and why), the counts and budgets, free space, owed work and untold chunks.

WHEN TO USE: a recording or attach was refused with storeBlocked / storeFull / noSpace.
OUTPUTS: { changes: { state, blocked?, counts, budgets, free, owedItems, untoldChunks } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  handler: storeOnly('recording_store_status'),
};

export const recording_sessions: ToolDefinition = {
  name: 'recording_sessions',
  scope: 'project',
  deferLoading: true,
  readOnly: true,
  cli: { command: 'recording sessions', examples: ['sas run recording_sessions', 'sas run recording_sessions -p sessionId=<sid>'] },
  description: `List the takes in the recording store (paged), or read one session with its chunks.

WHEN TO USE: to find takes that are not attached or retired yet (they hold space until they are).
INPUTS: sessionId (optional: one session), cursor (optional: the next page).`,
  inputSchema: {
    type: 'object',
    properties: { sessionId: SESSION_ID, cursor: { type: 'string', description: 'The next page, from the previous answer' } },
    required: [],
  },
  handler: storeOnly('recording_sessions'),
};

export const recording_tracks: ToolDefinition = {
  name: 'recording_tracks',
  scope: 'project',
  deferLoading: true,
  readOnly: true,
  cli: { command: 'recording tracks', examples: ['sas run recording_tracks'] },
  description: `List the open project's tracks with how many recorded clips (chunks attached from the recording store) each holds.

WHEN TO USE: to pick a track for recording_attach, or before freezing: a freeze replaces a track's recorded clips with frozen audio, and their takes go back to pending in the recording store.
OUTPUTS: { changes: { tracks: [{ trackId, name, sceneId, sceneName, plugins, recordedClips }] } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  handler: storeOnly('recording_tracks'),
};

export const recording_session_retire: ToolDefinition = {
  name: 'recording_session_retire',
  scope: 'project',
  deferLoading: true,
  cli: { command: 'recording retire', examples: ['sas run recording_session_retire -p sessionId=<sid> -p discard=[2]'] },
  description: `Retire a take from the recording store: every chunk is either attached in the open project (kept) or listed in discard.

WHEN TO USE: a take you are done with. Then recording_audio_delete frees its audio.
INPUTS: sessionId; discard (the chunks to drop); chunks (optional: retire only these, for a take attached into several projects).`,
  inputSchema: {
    type: 'object',
    properties: { sessionId: SESSION_ID, discard: { ...CHUNKS, description: 'Chunks to discard' }, chunks: { ...CHUNKS, description: 'Only these chunks (default: all)' } },
    required: ['sessionId'],
  },
  handler: storeOnly('recording_session_retire'),
};

export const recording_audio_delete: ToolDefinition = {
  name: 'recording_audio_delete',
  scope: 'project',
  deferLoading: true,
  irreversible: true,
  cli: { command: 'recording delete-audio', examples: ['sas run recording_audio_delete -p sessionId=<sid>'] },
  description: `Delete a retired take's recorded audio from the recording store. Requires user approval.

WHEN TO USE: after recording_session_retire. Attached clips keep their audio in the project; the engine refuses when a kept clip is gone from the open project (RETIRE_CLAIM_LOST).`,
  inputSchema: { type: 'object', properties: { sessionId: SESSION_ID }, required: ['sessionId'] },
  handler: storeOnly('recording_audio_delete'),
};

export const recording_store_resolve: ToolDefinition = {
  name: 'recording_store_resolve',
  scope: 'project',
  deferLoading: true,
  cli: { command: 'recording resolve', examples: ['sas run recording_store_resolve -p kind=retry'] },
  description: `Resolve a blocked recording store or session.

INPUTS: kind: retry (replay owed work after a write failure), compact, abandonIntent (operationId: an attach that cannot finish), acceptHashMismatch (sessionId, chunkIndex: keep a chunk whose audio changed after recording).`,
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['retry', 'compact', 'abandonIntent', 'acceptHashMismatch'] },
      sessionId: SESSION_ID,
      chunkIndex: { type: 'integer', minimum: 1 },
      operationId: { type: 'string' },
    },
    required: ['kind'],
  },
  handler: storeOnly('recording_store_resolve'),
};

export const recordingTools: ToolDefinition[] = [
  recording_attach,
  recording_store_status,
  recording_sessions,
  recording_tracks,
  recording_session_retire,
  recording_audio_delete,
  recording_store_resolve,
  recording_clear_input_clip_indicator,
  recording_start,
  recording_stop,
  input_monitoring_start,
  input_monitoring_stop,
  recording_get_input_level,
  input_set_gain,
  input_set_latency,
];
