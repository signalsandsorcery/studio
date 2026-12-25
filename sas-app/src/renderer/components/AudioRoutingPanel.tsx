/**
 * AudioRoutingPanel - Simplified audio output configuration
 *
 * Provides UI for:
 * - Current audio device display (read-only)
 * - Link to open System Preferences for device switching
 * - Output channels: ONE stereo pair everything plays on (a dropdown only
 *   when the device has more than one pair, e.g. an interface's 3-4)
 */

import React, { useState, useCallback, useEffect } from 'react';
import { useAudioRouting } from '../contexts/AudioRoutingContext';
import { OutputDevicePicker } from './OutputDevicePicker';
import type { ChannelPair } from '../../shared/types/audio-routing.types';
import {
  channelPairsEqual,
  formatChannelPair,
  resolveOutputPairForDevice,
} from '../../shared/types/audio-routing.types';
import { BUFFER_SIZE_NOT_YET } from '../../shared/constants/audio-buffer';
import { CALIBRATE_ABOUT, LATENCY_MEASURE_AGAIN, LATENCY_OTHER_DEVICES } from '../../shared/latency-calibration';
import { recordingOffMessage, storeRecordingLabInRenderer } from './RecordingPreviewNotice';
import { runTool } from '../utils/run-tool';
import { plainError } from '../../shared/plain-error';

/** The page opens the input for its meter; whoever sees the system's microphone light finds the reason here. */
export const INPUT_OPEN_FOR_LEVEL = 'Your input is open while its level is shown here. Nothing is recorded.';

export function AudioRoutingPanel(): JSX.Element {
  const {
    config,
    isLoading,
    error,
    notice,
    deviceCapabilities,
    setOutputPair,
    setFollowSystemDefault,
    inputDevices,
    setInputDevice,
    inputLevelDb,
    inputClipped,
    staleLatency,
    isCalibratingLatency,
    runLatencyCalibration,
    isAutoSettingGain,
    setRecordingInputGainDb,
    runAutoSetInputGain,
    clearInputClipIndicator,
    subscribeInputMeter,
  } = useAudioRouting();

  // S-228: the input level is polled only while this meter is mounted (Settings open, section expanded).
  useEffect((): (() => void) => subscribeInputMeter(), [subscribeInputMeter]);

  const [localError, setLocalError] = useState<string | null>(null);
  const [measured, setMeasured] = useState<{ text: string; failed: boolean } | null>(null);
  const records = storeRecordingLabInRenderer();

  // The size the engine plays with, as it says itself; null while it has not said one.
  const [bufferSize, setBufferSize] = useState<number | null>(null);
  useEffect(() => {
    let gone = false;
    void runTool('system_get_health').then((answer) => {
      const size = (answer.changes as { audio?: { bufferSizeSamples?: unknown } | null } | undefined)?.audio?.bufferSizeSamples;
      if (!gone && typeof size === 'number' && size > 0) setBufferSize(size);
    });
    return () => {
      gone = true;
    };
  }, []);

  // The system's sound settings, per OS (main: services/sound-settings.ts).
  const platform = window.electronAPI.setup?.platform ?? 'darwin';
  const openSoundPreferences = useCallback(async (): Promise<void> => {
    try {
      const open = window.electronAPI.setup?.openSoundSettings;
      if (open) {
        const r = await open();
        if (!r.opened) setLocalError(plainError(r.error, 'The sound settings did not open. Open them in the system settings.'));
        return;
      }
      await window.electronAPI.shell.openExternal('x-apple.systempreferences:com.apple.preference.sound');
    } catch (err) {
      console.error('[AudioRoutingPanel] Error opening the sound settings:', err);
      setLocalError('The sound settings did not open. Open them in the system settings.');
    }
  }, []);

  const handleOutputPairChange = useCallback(async (pairIndex: number): Promise<void> => {
    if (!deviceCapabilities) return;
    const pair = deviceCapabilities.availablePairs[pairIndex];
    if (pair) {
      try {
        setLocalError(null);
        await setOutputPair(pair);
      } catch (err) {
        setLocalError(plainError(err));
      }
    }
  }, [deviceCapabilities, setOutputPair]);

  const getCurrentPairIndex = (pair: ChannelPair): number => {
    if (!deviceCapabilities) return 0;
    const idx = deviceCapabilities.availablePairs.findIndex(
      (p) => p.left === pair.left && p.right === pair.right
    );
    return idx >= 0 ? idx : 0;
  };

  if (isLoading) {
    return (
      <div className="audio-routing-panel loading">
        <span>Loading audio routing...</span>
      </div>
    );
  }

  // The answer to the last press: an older one of the audio setup must not stand in its place.
  const showError = localError || error;
  const hasMultiplePairs = !!deviceCapabilities && deviceCapabilities.availablePairs.length > 1;
  // The stored pair is a preference kept across device switches; on a device
  // without it the engine plays on its fallback (1-2), so show what is
  // actually in effect and say that the preference comes back.
  const effectivePair: ChannelPair = deviceCapabilities
    ? resolveOutputPairForDevice(config.outputPair, deviceCapabilities.availablePairs)
    : config.outputPair;
  const preferredPairUnavailable = !channelPairsEqual(effectivePair, config.outputPair);

  return (
    <div className="audio-routing-panel">
      {/* Current Device Display (Read-Only) */}
      <div className="device-section">
        <label className="section-label">Output Device</label>
        <div className="device-display">
          <span className="device-name">
            {deviceCapabilities?.name || 'No device detected'}
          </span>
          {deviceCapabilities && (
            <span className="device-channels">
              {deviceCapabilities.channelCount} channels
            </span>
          )}
        </div>
        {/* D-825: pick a hardware output by name (renders nothing on an engine without a device list) */}
        <OutputDevicePicker />
        <label className="follow-default-row" data-testid="audio-routing-follow-default">
          <input
            type="checkbox"
            className="follow-default-checkbox"
            data-testid="audio-routing-follow-default-checkbox"
            checked={config.followSystemDefault !== false}
            onChange={async (e) => {
              try {
                setLocalError(null);
                await setFollowSystemDefault(e.target.checked);
              } catch (err) {
                setLocalError(plainError(err));
              }
            }}
          />
          <span className="follow-default-text">
            Follow system output device
            <span className="follow-default-hint">
              {platform === 'darwin'
                ? 'Switch automatically when the macOS default output changes'
                : "Switch automatically when the system's default output changes"}
            </span>
          </span>
        </label>
        <button
          className="change-device-link"
          onClick={openSoundPreferences}
          type="button"
        >
          {platform === 'darwin' ? 'Change device in System Preferences' : 'Open the sound settings'}
        </button>
      </div>

      {/* Output channels — one stereo pair for everything */}
      {deviceCapabilities && (
        <div className="channel-section" data-testid="audio-routing-output-section">
          <label className="section-label">Output Channels</label>
          {hasMultiplePairs ? (
            <select
              className="channel-select"
              data-testid="audio-routing-output-pair"
              aria-label="Output channels"
              value={getCurrentPairIndex(effectivePair)}
              onChange={(e) => handleOutputPairChange(Number(e.target.value))}
            >
              {deviceCapabilities.availablePairs.map((pair, idx) => (
                <option key={idx} value={idx}>
                  Channels {formatChannelPair(pair)}
                </option>
              ))}
            </select>
          ) : (
            <span className="output-pair-static" data-testid="audio-routing-output-pair-static">
              Outputs {formatChannelPair(effectivePair)}
            </span>
          )}
          {preferredPairUnavailable && (
            <span className="output-pair-hint" data-testid="audio-routing-output-pair-hint">
              Channels {formatChannelPair(config.outputPair)} will be used again when a device
              that has them is connected.
            </span>
          )}
        </div>
      )}

      <div className="channel-section" data-testid="audio-routing-buffer-section">
        <label className="section-label">Buffer Size (latency)</label>
        <select className="channel-select" data-testid="audio-routing-buffer-select" aria-label="Buffer size" disabled>
          <option>{bufferSize === null ? 'Set by the output device' : `${bufferSize} samples`}</option>
        </select>
        <span className="buffer-hint">{BUFFER_SIZE_NOT_YET}</span>
      </div>

      {/* Input device + latency calibration (Phase 8.3) */}
      <div className="device-section" data-testid="audio-routing-input-section">
        <label className="section-label">Input Device</label>
        <select
          className="channel-select"
          data-testid="audio-routing-input-select"
          aria-label="Input device"
          value={config.inputDeviceId}
          onChange={async (e) => {
            try {
              setLocalError(null);
              await setInputDevice(e.target.value);
            } catch (err) {
              setLocalError(plainError(err));
            }
          }}
        >
          <option value="">— select an input —</option>
          {inputDevices.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label}
              {d.isDefault ? ' (default)' : ''}
            </option>
          ))}
        </select>

        <div className="latency-row">
          <span className="latency-display" data-testid="audio-routing-latency-display">
            Latency:{' '}
            {config.recordingLatencyOffsetSamples > 0
              ? `${config.recordingLatencyOffsetSamples} samples`
              : 'uncalibrated'}
          </span>
          <button
            type="button"
            className="calibrate-button"
            data-testid="audio-routing-calibrate-button"
            disabled={!records || !config.inputDeviceId || isCalibratingLatency}
            aria-describedby="latency-calibration-about"
            onClick={async () => {
              setMeasured(null);
              try {
                setMeasured({ text: await runLatencyCalibration(), failed: false });
              } catch (err) {
                setMeasured({ text: plainError(err), failed: true });
              }
            }}
          >
            {isCalibratingLatency ? 'Listening…' : 'Calibrate'}
          </button>
        </div>
        {measured && (
          <span className="buffer-hint" role={measured.failed ? 'alert' : 'status'} data-testid="audio-routing-calibrate-result">{measured.text}</span>
        )}
        {staleLatency && (
          <span className="buffer-hint" role="note" data-testid="audio-routing-latency-old">
            {staleLatency === 'oldEngine' ? LATENCY_MEASURE_AGAIN : LATENCY_OTHER_DEVICES}
          </span>
        )}
        <span id="latency-calibration-about" className="buffer-hint" data-testid="audio-routing-calibrate-about">
          {!records ? recordingOffMessage() : config.inputDeviceId ? CALIBRATE_ABOUT : `Choose an input device first. ${CALIBRATE_ABOUT}`}
        </span>

        {/* Phase 8.8 — input gain slider + level meter + Auto-set */}
        <div className="gain-section">
          <div className="gain-slider-row">
            <label className="gain-label" htmlFor="audio-routing-gain-slider">
              Gain: <span className="gain-value">
                {config.recordingInputGainDb > 0 ? '+' : ''}
                {config.recordingInputGainDb.toFixed(1)} dB
              </span>
            </label>
            <input
              id="audio-routing-gain-slider"
              data-testid="audio-routing-gain-slider"
              type="range"
              min={-24}
              max={24}
              step={0.5}
              value={config.recordingInputGainDb}
              onChange={async (e) => {
                try {
                  setLocalError(null);
                  await setRecordingInputGainDb(Number(e.target.value));
                } catch (err) {
                  setLocalError(plainError(err));
                }
              }}
              className="gain-slider"
            />
            <button
              type="button"
              className="calibrate-button"
              data-testid="audio-routing-auto-gain-button"
              disabled={!config.inputDeviceId || isAutoSettingGain}
              onClick={async () => {
                try {
                  setLocalError(null);
                  const result = await runAutoSetInputGain();
                  if (!result.adjusted) {
                    setLocalError(
                      result.reason === 'silent input'
                        ? 'No signal detected — speak/play into the mic and try again'
                        : 'Could not auto-set gain'
                    );
                  }
                } catch (err) {
                  setLocalError(plainError(err));
                }
              }}
              title="Capture a brief sample and set gain so the peak lands at -6dBFS"
            >
              {isAutoSettingGain ? 'Probing…' : 'Auto-set'}
            </button>
          </div>

          {/* Level meter — always rendered; only animates when the
              engine is capturing. */}
          <div
            className="level-meter-row"
            data-testid="audio-routing-level-meter"
            onClick={inputClipped ? () => clearInputClipIndicator() : undefined}
            title={inputClipped ? 'Clipped — click to clear' : 'Input level (dBFS)'}
          >
            <div className="meter-track">
              {/* Width as a function of dBFS: -60dB → 0%, 0dB → 100%. */}
              <div
                className="meter-fill"
                style={{
                  width: `${Math.max(0, Math.min(100, ((inputLevelDb + 60) / 60) * 100))}%`,
                  background:
                    inputLevelDb > -3
                      ? '#dc3545'
                      : inputLevelDb > -12
                        ? '#ffc107'
                        : '#28a745',
                }}
              />
              {/* -6dBFS target marker */}
              <div className="meter-marker" style={{ left: '90%' }} title="-6dBFS target" />
            </div>
            <span className="level-readout">
              {inputLevelDb > -120 ? `${inputLevelDb.toFixed(1)} dB` : '— dB'}
            </span>
            {inputClipped && (
              <span className="clip-indicator" data-testid="audio-routing-clip-indicator">
                CLIP
              </span>
            )}
          </div>
          {config.inputDeviceId && (
            <span className="buffer-hint" data-testid="audio-routing-input-open">{INPUT_OPEN_FOR_LEVEL}</span>
          )}
        </div>
      </div>

      {/* Error Display */}
      {showError && <div className="routing-error">{showError}</div>}
      {notice && !showError && (
        <div className="routing-notice" data-testid="routing-notice">
          {notice}
        </div>
      )}

      <style>{`
        .audio-routing-panel {
          padding: 12px;
          background: var(--bg-secondary, #1e1e1e);
          border-radius: 8px;
          display: flex;
          flex-direction: column;
          gap: 12px;
        }

        .section-label {
          display: block;
          font-size: 11px;
          color: var(--text-secondary, #888);
          margin-bottom: 4px;
          text-transform: uppercase;
          letter-spacing: 0.5px;
        }

        .device-display {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 12px;
          background: var(--bg-tertiary, #2a2a2a);
          border: 1px solid var(--border-color, #444);
          border-radius: 4px;
        }

        .device-name {
          font-size: 13px;
          color: var(--text-primary, #fff);
          font-weight: 500;
        }

        .device-channels {
          font-size: 11px;
          color: var(--text-secondary, #888);
          background: var(--bg-secondary, #1e1e1e);
          padding: 2px 8px;
          border-radius: 10px;
        }

        .follow-default-row {
          display: flex;
          align-items: flex-start;
          gap: 8px;
          margin-top: 8px;
          cursor: pointer;
        }

        .follow-default-checkbox {
          margin: 2px 0 0;
          accent-color: var(--accent-color, #6AF2C5);
          cursor: pointer;
        }

        .follow-default-text {
          display: flex;
          flex-direction: column;
          font-size: 12px;
          color: var(--text-primary, #fff);
        }

        .follow-default-hint {
          font-size: 11px;
          color: var(--text-secondary, #888);
        }

        .change-device-link {
          display: block;
          width: 100%;
          margin-top: 6px;
          padding: 0;
          background: none;
          border: none;
          color: var(--accent-color, #6AF2C5);
          font-size: 12px;
          text-align: left;
          cursor: pointer;
          opacity: 0.8;
          transition: opacity 0.15s;
        }

        .change-device-link:hover {
          opacity: 1;
          text-decoration: underline;
        }

        .channel-select {
          width: 100%;
          padding: 8px;
          background: var(--bg-tertiary, #2a2a2a);
          border: 1px solid var(--border-color, #444);
          color: var(--text-primary, #fff);
          border-radius: 4px;
          font-size: 13px;
        }

        .channel-section {
          display: flex;
          flex-direction: column;
        }

        .output-pair-static {
          color: var(--text-secondary, #888);
          font-size: 13px;
        }

        .output-pair-hint {
          margin-top: 4px;
          color: var(--text-secondary, #888);
          font-size: 11px;
        }

        .routing-notice {
          padding: 8px 12px;
          margin-bottom: 12px;
          border-radius: 4px;
          font-size: 13px;
          color: var(--text-secondary, #9ca3af);
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.1);
        }

        .routing-error {
          padding: 8px;
          background: var(--error-bg, rgba(255, 0, 0, 0.1));
          border: 1px solid var(--error-color, #dc3545);
          border-radius: 4px;
          color: var(--error-color, #dc3545);
          font-size: 12px;
        }

        .audio-routing-panel.loading {
          opacity: 0.7;
          pointer-events: none;
        }

        .latency-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          margin-top: 6px;
        }

        .latency-display {
          font-size: 11px;
          color: var(--text-secondary, #888);
        }

        .calibrate-button {
          padding: 4px 10px;
          font-size: 11px;
          background: var(--bg-tertiary, #2a2a2a);
          border: 1px solid var(--border-color, #444);
          border-radius: 4px;
          color: var(--text-primary, #ddd);
          cursor: pointer;
        }

        .calibrate-button:hover:not(:disabled) {
          border-color: var(--accent-color, #6af2c5);
          color: var(--accent-color, #6af2c5);
        }

        .calibrate-button:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }

        /* Phase 8.8 — gain section + level meter */
        .gain-section {
          display: flex;
          flex-direction: column;
          gap: 6px;
          margin-top: 8px;
          padding-top: 8px;
          border-top: 1px solid var(--border-color, #333);
        }

        .gain-slider-row {
          display: flex;
          align-items: center;
          gap: 8px;
        }

        .gain-label {
          flex: 0 0 auto;
          font-size: 11px;
          color: var(--text-secondary, #888);
          min-width: 90px;
        }

        .gain-value {
          color: var(--text-primary, #ddd);
          font-variant-numeric: tabular-nums;
        }

        .gain-slider {
          flex: 1;
          accent-color: var(--accent-color, #6af2c5);
        }

        .level-meter-row {
          display: flex;
          align-items: center;
          gap: 8px;
          cursor: default;
        }

        .meter-track {
          position: relative;
          flex: 1;
          height: 8px;
          background: var(--bg-tertiary, #2a2a2a);
          border: 1px solid var(--border-color, #444);
          border-radius: 2px;
          overflow: hidden;
        }

        .meter-fill {
          height: 100%;
          transition: width 30ms linear, background 100ms linear;
        }

        .meter-marker {
          position: absolute;
          top: -2px;
          bottom: -2px;
          width: 1px;
          background: rgba(255, 255, 255, 0.5);
        }

        .level-readout {
          font-size: 10px;
          color: var(--text-secondary, #888);
          font-variant-numeric: tabular-nums;
          min-width: 56px;
          text-align: right;
        }

        .clip-indicator {
          padding: 1px 6px;
          font-size: 9px;
          font-weight: bold;
          background: var(--error-color, #dc3545);
          color: white;
          border-radius: 2px;
          cursor: pointer;
        }

        .buffer-hint {
          font-size: 11px;
          color: var(--text-secondary, #888);
          margin-top: 4px;
          line-height: 1.4;
        }
      `}</style>
    </div>
  );
}

export default AudioRoutingPanel;
