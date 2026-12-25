/**
 * Audio routing tools — agent-facing CRUD on the audio device + routing
 * surface. Phase 5 of the CLI/PI-Agent coverage plan.
 *
 * Wraps the engine methods that ipc.ts already calls so the same paths
 * work whether the user clicks the AudioRoutingPanel or invokes the CLI:
 *
 *   audio_list_devices            — output devices
 *   audio_list_input_devices      — input devices
 *   audio_get_current_device      — currently selected output
 *   audio_set_output_device       — pick output by id
 *   audio_set_input_device        — pick input by id
 *   audio_set_input_gain          — set gain (dB; sane range)
 *   audio_get_routing_config      — stored AudioRoutingConfig (device + output pair)
 *
 * Phase 4 of the chat/UI parity plan adds the heavy end of the surface,
 * mirroring the audioRouting:* / audio:testTone IPC handlers exactly:
 *
 *   audio_get_device_capabilities   — channel count + stereo pairs per device
 *   audio_apply_routing_config      — output device + output pair apply (store-first)
 *   audio_use_system_default_device — snap to the macOS default output
 *   audio_test_tone                 — ToneGenerator + transport play (MAKES SOUND)
 */

import { CORE_RECORDING_READ_HANDLERS } from './core/core-recording-read-handlers';
import { getSharedEngine } from '../../audio-engine/engine-client';
import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import { requireProjectAsync } from './lib/prerequisites';
import { outputLossFollow } from '../services/output-loss-follow';
import { engineFailureRemediation, mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { playRefusalRemediation } from './lib/play-takeover-remediation';
import { makeDomainEvent } from '../../shared/types/domain-events';
import {
  ALLOWED_BUFFER_SIZES,
  BUFFER_SIZE_STORE_KEY,
  OUTPUT_DEVICE_STORE_KEY,
  RECOMMENDED_BUFFER_SIZE,
  isUsableOutputDeviceId,
  isAllowedBufferSize,
} from '../../shared/constants/audio-buffer';
import {
  formatChannelPair,
  isChannelPair,
  normalizeAudioRoutingConfig,
  type AudioRoutingConfig,
} from '../../shared/types/audio-routing.types';
import {
  persistAndApplyAudioRoutingConfig,
  readAudioRoutingConfig,
} from '../services/audio-routing-service';
import { invalidateEngineSampleRateCache } from '../services/engine-sample-rate';
import { isEngineFeatureAbsent } from '../../audio-engine/engine-feature-absent';
import {
  forgetPickedOutputDevice,
  notePickedOutputDeviceName,
  readPickedOutputDevice,
  readPickedOutputDeviceName,
  savePickedOutputDevice,
} from '../services/output-device-choice';

// ---------------------------------------------------------------------------
// audio_list_devices
// ---------------------------------------------------------------------------

export const audio_list_devices: ToolDefinition = {
  name: 'audio_list_devices',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: false,
  cli: {
    command: 'audio devices',
    examples: ['sas audio_list_devices', 'sas audio devices'],
  },
  description: `List every audio output device the engine knows about. Used to discover the deviceId before audio_set_output_device.

WHEN TO USE: Before changing the output device, or to surface available choices to the user.
WHEN NOT TO USE: For input devices, use audio_list_input_devices.
INPUTS: none.
OUTPUTS: success → { changes: { devices: [{id, name, channels}] } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'audio_list_devices';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    try {
      const engine = await getSharedEngine();
      const result = await engine.listAudioDevices();
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to list audio devices',
          error: result.error || 'Unknown engine error',
        };
      }
      return {
        success: true,
        action,
        message: 'Listed audio devices',
        changes: { devices: result.data ?? [] },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to list audio devices',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// audio_list_input_devices
// ---------------------------------------------------------------------------

export const audio_list_input_devices: ToolDefinition = {
  name: 'audio_list_input_devices',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'audio input-devices',
    examples: ['sas audio_list_input_devices'],
  },
  description: `List every audio INPUT device. Mirrors audio_list_devices but for capture devices (microphones, line-ins, ASIO inputs).

WHEN TO USE: Before changing the input device for recording, or to surface available choices.
WHEN NOT TO USE: For output devices, use audio_list_devices.
INPUTS: none.
OUTPUTS: success → { changes: { devices: [{id, name, channels}] } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(params): Promise<OperationResult> {
    return CORE_RECORDING_READ_HANDLERS.audio_list_input_devices(params);
  },
};

// ---------------------------------------------------------------------------
// audio_get_current_device
// ---------------------------------------------------------------------------

export const audio_get_current_device: ToolDefinition = {
  name: 'audio_get_current_device',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'audio current-device',
    examples: ['sas audio_get_current_device'],
  },
  description: `Get the currently selected audio output device.

WHEN TO USE: To check what's active before changing routing.
INPUTS: none.
OUTPUTS: success → { changes: { device: {id, name} } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'audio_get_current_device';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    try {
      const engine = await getSharedEngine();
      const result = await engine.getCurrentAudioDevice();
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to get current device',
          error: result.error || 'Unknown engine error',
        };
      }
      return {
        success: true,
        action,
        message: 'Read current audio device',
        changes: { device: result.data ?? null },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to get current device',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// audio_set_output_device
// ---------------------------------------------------------------------------

export const audio_set_output_device: ToolDefinition = {
  name: 'audio_set_output_device',
  deferLoading: true,
  cli: {
    command: 'audio set-output-device',
    examples: [
      'sas audio_set_output_device --device-id "default"',
      'sas audio_set_output_device --device-id "Built-in Output"',
    ],
  },
  description: `Switch to a specific audio output device. Pass an id from audio_list_devices.

WHEN TO USE: User asks to change the output ("use the headphones", "switch to the interface"). Audio playback may glitch briefly during the switch.
WHEN NOT TO USE: To pick WHICH channels of a multi-channel interface to play on (e.g. outputs 3-4), use audio_apply_routing_config.
INPUTS: deviceId="<string>" (required).
OUTPUTS: success → { changes: { deviceId, switched: true } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      deviceId: { type: 'string', description: 'Device id from audio_list_devices' },
    },
    required: ['deviceId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'audio_set_output_device';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const deviceId = String(params.deviceId ?? '');
    if (!deviceId) {
      return {
        success: false,
        action,
        message: 'deviceId required',
        error: 'Missing deviceId',
        remediation: mkRemediation('validation_failed', {
          reason: 'set_audio_output_device requires a deviceId; the agent likely skipped device discovery.',
          fix: 'List the available audio output devices and pass one of their ids.',
          cli: 'sas audio devices',
          mcp: { tool: 'audio_list_devices', args: {} },
        }),
      };
    }
    try {
      const engine = await getSharedEngine();
      const result = await engine.setAudioOutputDevice(deviceId);
      if (!result.ok) {
        const remediation = mkRemediation('validation_failed', {
          reason: result.error ?? 'Failed to set output device.',
          fix: 'Pass a deviceId from audio_list_devices.',
          cli: 'sas audio devices',
          mcp: { tool: 'audio_list_devices', args: {} },
        });
        return {
          success: false,
          action,
          message: 'Failed to set output device',
          error: result.error || 'Unknown engine error',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      return {
        success: true,
        action,
        message: `Switched to '${deviceId}'`,
        changes: { deviceId, switched: true },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set output device',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// audio_set_input_device
// ---------------------------------------------------------------------------

export const audio_set_input_device: ToolDefinition = {
  name: 'audio_set_input_device',
  deferLoading: true,
  cli: {
    command: 'audio set-input-device',
    examples: ['sas audio_set_input_device --device-id "Built-in Microphone"'],
  },
  description: `Switch the audio INPUT device.

WHEN TO USE: User asks to change recording input ("use the USB mic", "switch to line-in").
INPUTS: deviceId="<string>" (required).
OUTPUTS: success → { changes: { deviceId, switched: true } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      deviceId: { type: 'string', description: 'Input device id' },
    },
    required: ['deviceId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'audio_set_input_device';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const deviceId = String(params.deviceId ?? '');
    if (!deviceId) {
      return {
        success: false,
        action,
        message: 'deviceId required',
        error: 'Missing deviceId',
        remediation: mkRemediation('validation_failed', {
          reason: 'set_audio_input_device requires a deviceId; the agent likely skipped device discovery.',
          fix: 'List the available audio input devices and pass one of their ids.',
          cli: 'sas audio devices',
          mcp: { tool: 'audio_list_devices', args: {} },
        }),
      };
    }
    try {
      const engine = await getSharedEngine();
      type InputCapable = {
        setAudioInputDevice?: (id: string) => Promise<{ ok: boolean; error?: string; data?: unknown }>;
      };
      const fn = (engine as unknown as InputCapable).setAudioInputDevice;
      const result = fn
        ? await fn.call(engine, deviceId)
        : { ok: false, error: 'setAudioInputDevice not available on this engine build' };
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to set input device',
          error: result.error || 'Unknown engine error',
        };
      }
      return {
        success: true,
        action,
        message: `Switched input to '${deviceId}'`,
        changes: { deviceId, switched: true },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set input device',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// audio_set_input_gain
// ---------------------------------------------------------------------------

export const audio_set_input_gain: ToolDefinition = {
  name: 'audio_set_input_gain',
  deferLoading: true,
  cli: {
    command: 'audio set-input-gain',
    examples: ['sas audio_set_input_gain --db 6'],
  },
  description: `Set the input gain in dB to an EXPLICIT value you already know. Sane range is -60 to +24. Higher values risk clipping. To have the app MEASURE the right gain instead (records a short mic probe and lands the peak at -6 dBFS), use input_set_gain.

WHEN TO USE: User asks to make the input louder/quieter ("boost the mic", "drop the input gain") with a known amount.
INPUTS: db=<number> (-60..+24, required).
OUTPUTS: success → { changes: { db } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      db: { type: 'number', description: 'Input gain in dB (-60 to +24)' },
    },
    required: ['db'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'audio_set_input_gain';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const db = Number(params.db);
    if (!Number.isFinite(db) || db < -60 || db > 24) {
      const remediation = mkRemediation('validation_failed', {
        reason: `Input gain must be between -60 and +24 dB (got ${params.db}).`,
        fix: 'Pick a gain value in -60..+24 dB.',
      });
      return {
        success: false,
        action,
        message: 'db out of range',
        error: 'Invalid db',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }
    try {
      const engine = await getSharedEngine();
      // S-468 (S-462): the real wrapper. This used to look up `engine.setInputGain`, which does not
      // exist, so the tool always failed with "not available on this engine build".
      const result = await engine.setRecordingInputGainDb(db);
      if (!result.ok || result.data?.success === false) {
        const remediation = engineFailureRemediation(result, {
          reason: `The engine did not set the input gain: ${result.error ?? 'it answered success:false'}.`,
        });
        return {
          success: false,
          action,
          message: 'Failed to set input gain',
          error: result.error || 'Unknown engine error',
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      // The settings panel's IPC path (audioDevice:setInputGain) remembers the gain in this store key;
      // do the same so the panel and the agent agree. Best-effort: the engine already holds the gain.
      try {
        const { store } = await import('../config-store');
        store.set('audioDevice.recordingInputGainDb', db);
      } catch (err) {
        console.warn('[audio_set_input_gain] could not store the gain:', err instanceof Error ? err.message : String(err));
      }
      return {
        success: true,
        action,
        message: `Set input gain to ${db} dB`,
        changes: { db },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set input gain',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// audio_get_routing_config
// ---------------------------------------------------------------------------

export const audio_get_routing_config: ToolDefinition = {
  name: 'audio_get_routing_config',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'audio routing-config',
    examples: ['sas audio_get_routing_config'],
  },
  description: `Get the stored audio routing config: the output device and the ONE stereo output pair everything plays on (both decks, sample preview, master monitor chain), plus input device / recording latency / input gain.

WHEN TO USE: To answer "which output / which channels is the app playing on?", or to read the config before modifying it with audio_apply_routing_config.
INPUTS: none.
OUTPUTS: success → { changes: { config: { outputDeviceId, outputPair: {left, right}, inputDeviceId, recordingLatencyOffsetSamples, recordingInputGainDb, followSystemDefault } } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'audio_get_routing_config';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    try {
      const config = await readAudioRoutingConfig();
      return {
        success: true,
        action,
        message: `Audio output: channels ${formatChannelPair(config.outputPair)} on ${config.outputDeviceId || 'the current device'}`,
        changes: { config },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to read routing config',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// audio_set_buffer_size
// ---------------------------------------------------------------------------

export const audio_set_buffer_size: ToolDefinition = {
  name: 'audio_set_buffer_size',
  deferLoading: true,
  emits: ['settings:changed'],
  cli: {
    command: 'audio set-buffer-size',
    examples: ['sas audio_set_buffer_size --samples 1024'],
  },
  description: `Set the audio buffer (block) size in samples. Allowed: ${ALLOWED_BUFFER_SIZES.join(', ')}; ${RECOMMENDED_BUFFER_SIZE} is the recommended sweet spot. Larger buffers add CPU-spike headroom that prevents crackle/dropouts on synth-heavy projects; 4096 maximizes headroom but makes play/mute/deck actions respond noticeably later. BOOT-TIME setting — persisted now, applied when the audio engine next starts (restart the engine/app to apply immediately).

WHEN TO USE: User reports crackle/stutter/dropouts on a heavy project, or asks to make playback more stable / raise the buffer.
INPUTS: samples=<number> (one of ${ALLOWED_BUFFER_SIZES.join(', ')}, required).
OUTPUTS: success → { changes: { bufferSizeSamples, restartRequired: true } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      samples: {
        type: 'number',
        description: `Audio buffer size in samples (one of ${ALLOWED_BUFFER_SIZES.join(', ')})`,
      },
    },
    required: ['samples'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'audio_set_buffer_size';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const samples = Number(params.samples);
    if (!isAllowedBufferSize(samples)) {
      const remediation = mkRemediation('validation_failed', {
        reason: `Buffer size must be one of ${ALLOWED_BUFFER_SIZES.join(', ')} samples (got ${params.samples}).`,
        fix: `Pick one of: ${ALLOWED_BUFFER_SIZES.join(', ')}.`,
      });
      return {
        success: false,
        action,
        message: 'samples out of range',
        error: 'Invalid buffer size',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }
    try {
      // Boot-time setting: persist only. The engine reads it as --buffer-size on its
      // next launch (AudioEngineManager); no live engine RPC. Lazy-import electron-store
      // to avoid a load-time cycle through main/index and to stay Jest-safe.
      const { default: Store } = await import('electron-store');
      const store = new Store();
      store.set(BUFFER_SIZE_STORE_KEY, samples);
      return {
        success: true,
        action,
        message: `Set audio buffer size to ${samples} samples. Restart the audio engine (or app) to apply.`,
        changes: { bufferSizeSamples: samples, restartRequired: true },
        events: [makeDomainEvent('settings:changed', { key: BUFFER_SIZE_STORE_KEY })],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set buffer size',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// audio_get_device_capabilities (Phase 4 — mirrors audioRouting:getDeviceCapabilities)
// ---------------------------------------------------------------------------

export const audio_get_device_capabilities: ToolDefinition = {
  name: 'audio_get_device_capabilities',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'audio device-capabilities',
    examples: ['sas audio_get_device_capabilities --device-id "MacBook Pro Speakers"'],
  },
  description: `Get an output device's capabilities: total channel count and the stereo channel pairs it exposes (a 2-channel device has only 1-2; an interface may also offer 3-4, 5-6 …).

WHEN TO USE: Before audio_apply_routing_config, to learn which channel pairs the target device actually has. Get deviceId values from audio_list_devices first.
WHEN NOT TO USE: To read the CURRENT routing, use audio_get_routing_config.
INPUTS: deviceId="<string>" (required — an id from audio_list_devices).
OUTPUTS: success → { changes: { capabilities: { deviceId, name, channelCount, availablePairs: [{left, right}] } } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      deviceId: { type: 'string', description: 'Device id from audio_list_devices' },
    },
    required: ['deviceId'],
  },
  async handler(params): Promise<OperationResult> {
    return CORE_RECORDING_READ_HANDLERS.audio_get_device_capabilities(params);
  },
};

// ---------------------------------------------------------------------------
// audio_apply_routing_config (Phase 4 — mirrors audioRouting:applyConfig)
// ---------------------------------------------------------------------------

/**
 * Shape-check a raw params value against AudioRoutingConfig. Returns the
 * normalized config or a list of human-readable problems (each becomes part
 * of the validation_failed remediation). Keys from the retired cue/main
 * shape (mode, soloOutputPair, …) are ignored.
 */
function validateRoutingConfig(
  raw: unknown
): { ok: true; config: AudioRoutingConfig } | { ok: false; problems: string[] } {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return { ok: false, problems: ['config is a string but not valid JSON'] };
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, problems: ['config must be an object (AudioRoutingConfig)'] };
  }
  const c = value as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof c.outputDeviceId !== 'string') {
    problems.push('outputDeviceId must be a string (may be "" for the current device)');
  }
  if (!isChannelPair(c.outputPair)) {
    problems.push('outputPair must be { left, right } with 1-based integer channel numbers (e.g. {"left":1,"right":2})');
  }
  if (typeof c.inputDeviceId !== 'string') {
    problems.push('inputDeviceId must be a string (may be "" for no input)');
  }
  if (
    typeof c.recordingLatencyOffsetSamples !== 'number' ||
    !Number.isFinite(c.recordingLatencyOffsetSamples) ||
    c.recordingLatencyOffsetSamples < 0
  ) {
    problems.push('recordingLatencyOffsetSamples must be a number >= 0');
  }
  if (typeof c.recordingInputGainDb !== 'number' || !Number.isFinite(c.recordingInputGainDb)) {
    problems.push('recordingInputGainDb must be a finite number');
  }
  if (c.followSystemDefault !== undefined && typeof c.followSystemDefault !== 'boolean') {
    problems.push('followSystemDefault must be a boolean when present');
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, config: normalizeAudioRoutingConfig(value) };
}

export const audio_apply_routing_config: ToolDefinition = {
  name: 'audio_apply_routing_config',
  deferLoading: true,
  emits: ['audio-routing:applied'],
  cli: {
    command: 'audio apply-routing-config',
    examples: [
      'sas run audio_apply_routing_config -p config=\'{"outputDeviceId":"Interface","outputPair":{"left":3,"right":4},"inputDeviceId":"","recordingLatencyOffsetSamples":0,"recordingInputGainDb":0}\'',
    ],
  },
  description: `Apply the audio routing configuration: the output device plus the ONE stereo output pair everything plays on (both decks, sample preview, master monitor chain). The negotiated sample rate may change with the device. Read audio_get_routing_config (current state) and audio_get_device_capabilities (which pairs the device has) FIRST, then send the modified config back.

The config is persisted BEFORE the engine applies it (same as the settings panel), so store + UI stay in sync even if the engine call fails. The previous config is returned in changes.previous — to roll back, call this tool again with that object.

WHEN TO USE: Play on different channels of a multi-channel interface ("use outputs 3-4"), or change device + channels together.
WHEN NOT TO USE: To just switch the output device, use audio_set_output_device (lighter).
INPUTS: config=<AudioRoutingConfig object> (required — outputDeviceId, outputPair ({left,right}, 1-based), inputDeviceId, recordingLatencyOffsetSamples, recordingInputGainDb, followSystemDefault?).
OUTPUTS: success → { changes: { applied: true, outputPair, previous } } and emits audio-routing:applied. Failure after persist → { changes: { persisted: true, previous } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      config: {
        type: 'object',
        description:
          'Full AudioRoutingConfig. Start from audio_get_routing_config output and modify.',
      },
    },
    required: ['config'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'audio_apply_routing_config';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const validated = validateRoutingConfig(params.config);
    if (!validated.ok) {
      const remediation = mkRemediation('validation_failed', {
        reason: `config failed AudioRoutingConfig shape-check: ${validated.problems.join('; ')}.`,
        fix: 'Read the current config, modify only the fields you need, and pass the full object back.',
        cli: 'sas audio routing-config',
        mcp: { tool: 'audio_get_routing_config', args: {} },
      });
      return {
        success: false,
        action,
        message: 'Invalid routing config',
        error: 'Invalid AudioRoutingConfig',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    const result = await persistAndApplyAudioRoutingConfig(validated.config, getSharedEngine);
    if (!result.ok) {
      const remediation = engineFailureRemediation(result, {
        reason: result.error ?? 'Engine rejected the routing config.',
      });
      return {
        success: false,
        action,
        message: result.persisted
          ? 'Engine failed to apply the routing config (config was persisted; UI matches stored config)'
          : 'Failed to apply routing config',
        error: result.error || 'Unknown engine error',
        changes: { persisted: result.persisted, previous: result.previous },
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    const { outputPair } = result.config;
    return {
      success: true,
      action,
      message: `Applied audio routing config (output channels ${formatChannelPair(outputPair)})`,
      changes: { applied: true, outputPair, previous: result.previous },
      events: [makeDomainEvent('audio-routing:applied', { outputPair })],
      nextSteps: [
        {
          description: 'Verify the applied routing config',
          cli: 'sas audio routing-config',
          mcp: { tool: 'audio_get_routing_config', args: {} },
          priority: 'primary',
        },
      ],
    };
  },
};

// ---------------------------------------------------------------------------
// audio_use_system_default_device (Phase 4 — mirrors audioRouting:useSystemDefault)
// ---------------------------------------------------------------------------

export const audio_use_system_default_device: ToolDefinition = {
  name: 'audio_use_system_default_device',
  deferLoading: true,
  emits: ['audio-device:changed'],
  cli: {
    command: 'audio use-system-default',
    examples: ['sas audio_use_system_default_device'],
  },
  description: `Switch the engine's hardware output to the macOS system-default output device (the one selected in System Settings / the menu-bar sound picker). WARNING: new hardware can renegotiate the sample rate mid-session (e.g. internal speakers @ 48 kHz vs an interface @ 44.1 kHz); the engine's cached rate is invalidated automatically when a switch happens. switched=false means the engine was already on the default device.

WHEN TO USE: "use my Mac's default output", or after the user changed the system output and wants S&S to follow.
WHEN NOT TO USE: To pick a SPECIFIC device by id, use audio_set_output_device.
INPUTS: none.
OUTPUTS: success → { changes: { switched, deviceName } }.
PREREQUISITES: project_bound. Refused when a virtual/dummy device is active or on non-macOS platforms.`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'audio_use_system_default_device';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    try {
      const engine = await getSharedEngine();
      const result = await engine.useSystemDefaultAudioDevice();
      if (!result.ok || !result.data?.success) {
        const error =
          (!result.ok ? result.error : result.data?.error) ?? 'Engine refused device switch';
        return {
          success: false,
          action,
          message: 'Failed to switch to the system-default device',
          error,
        };
      }
      // D-825: on the system default by the user's choice: a picked device is forgotten (follow is on again).
      if ((await readPickedOutputDevice()) !== null) await forgetPickedOutputDevice();
      const switched = result.data.switched ?? false;
      if (switched) {
        // New hardware = possibly a new negotiated sample rate; the cached
        // engine rate is stale (same invalidation the IPC handler does).
        invalidateEngineSampleRateCache();
      }
      return {
        success: true,
        action,
        message: switched
          ? `Switched to system-default device '${result.data.deviceName ?? 'unknown'}'`
          : 'Already on the system-default device',
        changes: { switched, deviceName: result.data.deviceName },
        events: [
          makeDomainEvent('audio-device:changed', {
            deviceName: result.data.deviceName,
            switched,
          }),
        ],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to switch to the system-default device',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// D-825: the hardware output device (list + pick), served by the engine core on macOS and Linux alike
// ---------------------------------------------------------------------------

/** The words for an engine that cannot list or pick a hardware device (the C++ engine: METHOD_NOT_FOUND). */
const NO_OUTPUT_DEVICE_PICKING =
  'This engine cannot list or pick an output device; use audio_use_system_default_device (the new engine can).';

export const audio_list_output_devices: ToolDefinition = {
  name: 'audio_list_output_devices',
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'audio list-output-devices',
    examples: ['sas audio_list_output_devices'],
  },
  description: `List the machine's hardware audio OUTPUT devices (speakers, headphones, interfaces, HDMI) the engine can play on, with the one it plays on now and the one saved in settings.

WHEN TO USE: "which outputs do I have?", "play through my interface", before audio_use_output_device (it takes an id from here).
WHEN NOT TO USE: For the output channel PAIR on the current device, use audio_list_devices.
INPUTS: none.
OUTPUTS: success → { changes: { devices: [{ id, name, isDefault, channels, rates, transport }], current, saved, savedMissing } }. current = the id played on (null: the silent virtual device); saved = the id kept in settings (null: follow the system default); savedMissing = the saved device is not connected (the engine plays on the default meanwhile).
PREREQUISITES: none. Needs the new engine (the classic engine has no device list).`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'audio_list_output_devices';
    try {
      const engine = await getSharedEngine();
      const result = await engine.listOutputDevices();
      if (isEngineFeatureAbsent(result)) {
        return { success: false, action, message: NO_OUTPUT_DEVICE_PICKING, error: 'METHOD_NOT_FOUND' };
      }
      if (!result.ok || !result.data) {
        return { success: false, action, message: 'Failed to list the output devices', error: result.error ?? 'Engine refused the device list' };
      }
      const { devices, current } = result.data;
      const saved = await readPickedOutputDevice();
      const savedDevice = devices.find((d) => d.id === saved);
      const savedMissing = saved !== null && !savedDevice;
      if (savedDevice) await notePickedOutputDeviceName(savedDevice.name);
      const savedName = saved === null ? null : (savedDevice?.name ?? (await readPickedOutputDeviceName()));
      const playing = devices.find((d) => d.id === current);
      return {
        success: true,
        action,
        message: `${devices.length} output device${devices.length === 1 ? '' : 's'}; playing on ${playing ? `'${playing.name}'` : 'the virtual device'}${savedMissing ? ` (the saved device '${savedName ?? saved}' is not connected)` : ''}`,
        changes: { devices, current, saved, savedMissing, ...(savedName ? { savedName } : {}) },
      };
    } catch (err) {
      return { success: false, action, message: 'Failed to list the output devices', error: err instanceof Error ? err.message : String(err) };
    }
  },
};

export const audio_use_output_device: ToolDefinition = {
  name: 'audio_use_output_device',
  deferLoading: true,
  emits: ['audio-device:changed', 'settings:changed'],
  cli: {
    command: 'audio use-output-device',
    examples: ['sas audio_use_output_device --id <id>', 'sas audio_use_output_device --id default'],
  },
  description: `Play through a specific hardware output device, now (the running engine moves to it, also while playing) and at every launch (the choice is saved). id comes from audio_list_output_devices; id "default" forgets the choice and follows the system default output. If a saved device is unplugged, the engine plays on the default meanwhile and keeps the choice. WARNING: a device at another sample rate is refused rather than resampled.

WHEN TO USE: "play through my USB interface", "use my headphones", "go back to the default output".
WHEN NOT TO USE: For the output channel pair on the current device, use audio_set_output_device.
INPUTS: id=<device id from audio_list_output_devices, or "default"> (required).
OUTPUTS: success → { changes: { id, switched, deviceName, saved } }.
PREREQUISITES: none. Needs the new engine. Refused while recording, on the virtual device, or for an id no connected device has.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The output device id (audio_list_output_devices), or "default" for the system default' },
    },
    required: ['id'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'audio_use_output_device';
    const id = typeof params.id === 'string' ? params.id.trim() : '';
    const toDefault = id === 'default';
    if (!toDefault && !isUsableOutputDeviceId(id)) {
      const remediation = mkRemediation('validation_failed', {
        reason: `id must be a device id from audio_list_output_devices, or "default" (got ${JSON.stringify(params.id)}).`,
        fix: 'Call audio_list_output_devices and pass one of its ids.',
      });
      return { success: false, action, message: 'Invalid output device id', error: 'Invalid id', remediation, suggestion: remediationToSuggestion(remediation) };
    }
    try {
      const engine = await getSharedEngine();
      // The default goes through the system-default switch (both engines serve it); a device by id needs the core.
      const result = toDefault ? await engine.useSystemDefaultAudioDevice() : await engine.useOutputDevice(id);
      if (isEngineFeatureAbsent(result)) {
        return { success: false, action, message: NO_OUTPUT_DEVICE_PICKING, error: 'METHOD_NOT_FOUND' };
      }
      if (!result.ok || !result.data?.success) {
        const reason = result.ok ? (result.data as { reason?: string } | undefined)?.reason : undefined;
        const pickedName = reason === 'noSuchDevice' && id === (await readPickedOutputDevice()) ? await readPickedOutputDeviceName() : null;
        const error = pickedName ? `"${pickedName}" is not connected` : ((!result.ok ? result.error : result.data?.error) ?? 'Engine refused the device switch');
        const remediation =
          reason === 'noSuchDevice'
            ? mkRemediation('validation_failed', {
                reason: `No connected output device has the id '${id}'.`,
                fix: 'Call audio_list_output_devices and pick one of its ids (is the device plugged in?).',
              })
            : undefined;
        return {
          success: false,
          action,
          message: `Failed to switch to the output device '${id}'`,
          error,
          ...(remediation ? { remediation, suggestion: remediationToSuggestion(remediation) } : {}),
        };
      }
      // Saved only once the engine took it, so a refused id never becomes the launch choice. A pick stops
      // follow-system-default; the default forgets the pick (output-device-choice.ts: one rule).
      if (toDefault) await forgetPickedOutputDevice();
      else await savePickedOutputDevice(id, result.data.deviceName);
      const switched = result.data.switched ?? false;
      if (switched) invalidateEngineSampleRateCache();
      const deviceName = result.data.deviceName;
      outputLossFollow().chosen(deviceName);
      return {
        success: true,
        action,
        message: switched
          ? `Switched to '${deviceName ?? id}'${toDefault ? ' (the system default; following it from now on)' : ' (saved for the next launch)'}`
          : `Already on '${deviceName ?? id}'${toDefault ? '; following the system default from now on' : '; saved for the next launch'}`,
        changes: { id: toDefault ? null : id, switched, deviceName, saved: toDefault ? null : id },
        events: [
          makeDomainEvent('audio-device:changed', { deviceName, switched }),
          makeDomainEvent('settings:changed', { key: OUTPUT_DEVICE_STORE_KEY }),
        ],
      };
    } catch (err) {
      return { success: false, action, message: `Failed to switch to the output device '${id}'`, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

// ---------------------------------------------------------------------------
// audio_test_tone (Phase 4 — mirrors audio:testTone)
// ---------------------------------------------------------------------------

const TEST_TONE_MIN_FREQ = 20;
const TEST_TONE_MAX_FREQ = 20000;
const TEST_TONE_DEFAULT_FREQ = 440;
/**
 * Conservative default level for an AGENT-triggered audible tone. Matches
 * the engine default (0.5) — kept as an explicit constant so a future
 * engine-side default bump can't silently make agent-triggered tones louder.
 */
const TEST_TONE_DEFAULT_LEVEL = 0.5;

export const audio_test_tone: ToolDefinition = {
  name: 'audio_test_tone',
  deferLoading: true,
  emits: ['transport:play'],
  cli: {
    command: 'audio test-tone',
    examples: ['sas audio_test_tone', 'sas run audio_test_tone -p frequency=1000 -p level=0.2'],
  },
  description: `Play a test tone to verify audio output. THIS MAKES SOUND IMMEDIATELY on the current output device: it loads a ToneGenerator plugin onto the first track (creating a "Test Tone Track" if the project has none) and starts transport playback. The tone plays CONTINUOUSLY until the transport is stopped — call dsl_stop to silence it. The ToneGenerator plugin stays on that track afterward (remove it via rack tools if unwanted). Level defaults to a conservative ${TEST_TONE_DEFAULT_LEVEL} because the user may be wearing headphones; only raise it if they ask.

WHEN TO USE: "I can't hear anything", verifying a device/routing change actually reaches speakers, or the user explicitly asks for a test tone.
WHEN NOT TO USE: To audition musical content, use play_scene.
INPUTS: frequency=<number> (Hz, ${TEST_TONE_MIN_FREQ}-${TEST_TONE_MAX_FREQ}, optional, default ${TEST_TONE_DEFAULT_FREQ}), level=<number> (0..1, optional, default ${TEST_TONE_DEFAULT_LEVEL}).
OUTPUTS: success → { changes: { trackId, frequency, level } }. Stop with dsl_stop.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      frequency: {
        type: 'number',
        description: `Tone frequency in Hz (${TEST_TONE_MIN_FREQ}-${TEST_TONE_MAX_FREQ}). Default ${TEST_TONE_DEFAULT_FREQ}.`,
      },
      level: {
        type: 'number',
        description: `Output level 0..1. Default ${TEST_TONE_DEFAULT_LEVEL} (conservative — this is audible output).`,
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'audio_test_tone';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const frequency =
      params.frequency === undefined ? TEST_TONE_DEFAULT_FREQ : Number(params.frequency);
    if (
      !Number.isFinite(frequency) ||
      frequency < TEST_TONE_MIN_FREQ ||
      frequency > TEST_TONE_MAX_FREQ
    ) {
      const remediation = mkRemediation('validation_failed', {
        reason: `frequency must be ${TEST_TONE_MIN_FREQ}-${TEST_TONE_MAX_FREQ} Hz (got ${params.frequency}).`,
        fix: `Pick a frequency in ${TEST_TONE_MIN_FREQ}..${TEST_TONE_MAX_FREQ} Hz (440 = concert A).`,
      });
      return {
        success: false,
        action,
        message: 'frequency out of range',
        error: 'Invalid frequency',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }
    const level = params.level === undefined ? TEST_TONE_DEFAULT_LEVEL : Number(params.level);
    if (!Number.isFinite(level) || level < 0 || level > 1) {
      const remediation = mkRemediation('validation_failed', {
        reason: `level must be 0..1 (got ${params.level}).`,
        fix: 'Pick a level between 0 and 1 — keep it at or below 0.5 unless the user asks for louder.',
      });
      return {
        success: false,
        action,
        message: 'level out of range',
        error: 'Invalid level',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    try {
      const engine = await getSharedEngine();
      const result = await engine.testTone(frequency, level);
      if (!result.success) {
        // S-333: refused while audio renders / a plugin loads — busy, not unreachable.
        const remediation =
          playRefusalRemediation(result.errorCode) ??
          engineFailureRemediation(result, {
            reason: result.error ?? 'Engine failed to start the test tone.',
          });
        return {
          success: false,
          action,
          message: 'Failed to start test tone',
          error: result.errorCode ?? (result.error || 'Unknown engine error'),
          remediation,
          suggestion: remediationToSuggestion(remediation),
        };
      }
      return {
        success: true,
        action,
        message: `Test tone playing at ${result.frequency ?? frequency} Hz, level ${result.level ?? level}. Call dsl_stop to silence it.`,
        changes: {
          trackId: result.trackId,
          frequency: result.frequency ?? frequency,
          level: result.level ?? level,
        },
        events: [makeDomainEvent('transport:play', {})],
        nextSteps: [
          {
            description: 'Stop the test tone (stops transport playback)',
            cli: 'sas stop',
            mcp: { tool: 'dsl_stop', args: {} },
            priority: 'primary',
          },
        ],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to start test tone',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export const audioRoutingTools: ToolDefinition[] = [
  audio_list_devices,
  audio_list_input_devices,
  audio_get_current_device,
  audio_set_output_device,
  audio_set_input_device,
  audio_set_input_gain,
  audio_set_buffer_size,
  audio_get_routing_config,
  audio_get_device_capabilities,
  audio_apply_routing_config,
  audio_use_system_default_device,
  audio_list_output_devices,
  audio_use_output_device,
  audio_test_tone,
];
