/**
 * D-825: the hardware output device picker (Settings → Audio). Lists the machine's output devices through the tool
 * registry (`audio_list_output_devices`, the engine core's `audio.listOutputDevices`) and picks one
 * (`audio_use_output_device` through the routing context). "System default" follows the OS default output.
 *
 * Renders nothing when the engine has no device list (the classic engine), so the panel keeps its read-only device
 * line there. A picked device that is not connected stays selected, marked, until another is picked.
 *
 * After the output was lost (unplugged) or refused, the engine plays on no device until the musician picks one. The
 * dropdown cannot pick what it already shows, so a button plays on that output again.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { useAudioRouting } from '../contexts/AudioRoutingContext';
import { runTool } from '../utils/run-tool';
import { isOpaqueDeviceId } from '../../shared/constants/audio-buffer';
import { parseOutputDeviceListing, type OutputDeviceListing } from '../../shared/types/audio-routing.types';
import { plainError } from '../../shared/plain-error';

/** The select's value for following the system default. */
export const FOLLOW_DEFAULT_VALUE = 'default';

async function fetchListing(): Promise<OutputDeviceListing | null> {
  try {
    const answer = await runTool('audio_list_output_devices');
    return answer.success ? parseOutputDeviceListing(answer.changes) : null;
  } catch {
    return null;
  }
}

export function OutputDevicePicker(): JSX.Element | null {
  const { config, pickOutputDevice } = useAudioRouting();
  const [listing, setListing] = useState<OutputDeviceListing | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    setListing(await fetchListing());
  }, []);

  // Re-read on mount and whenever follow-system-default changes (the checkbox forgets a pick).
  useEffect(() => {
    void reload();
  }, [reload, config.followSystemDefault]);

  // Settings may stay open while a device is unplugged or comes back.
  useEffect(() => {
    const engine = window.electronAPI.engine;
    const again = (): void => void reload();
    const stops = [engine?.onAudioDevicesChanged?.(again), engine?.onSystemDefaultDeviceChanged?.(again)];
    return () => stops.forEach((stop) => stop?.());
  }, [reload]);

  const onChange = useCallback(
    async (id: string): Promise<void> => {
      setBusy(true);
      setError(null);
      try {
        const r = await pickOutputDevice(id);
        if (!r.success) setError(plainError(r.error, 'The output device was not changed. Check that it is connected, then try again.'));
      } finally {
        setBusy(false);
        await reload();
      }
    },
    [pickOutputDevice, reload]
  );

  if (!listing || listing.devices.length === 0) return null;
  const value = listing.saved ?? FOLLOW_DEFAULT_VALUE;
  const silent = listing.current === null;
  return (
    <div className="output-device-picker" data-testid="audio-routing-output-device">
      <select
        className="channel-select"
        data-testid="audio-routing-output-device-select"
        aria-label="Output device"
        value={value}
        disabled={busy}
        onChange={(e) => void onChange(e.target.value)}
      >
        <option value={FOLLOW_DEFAULT_VALUE}>System default</option>
        {listing.devices.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
            {d.isDefault ? ' (system default)' : ''}
          </option>
        ))}
        {listing.savedMissing && listing.saved && (
          <option value={listing.saved} disabled>
            {listing.savedName ?? (isOpaqueDeviceId(listing.saved) ? 'The chosen output' : listing.saved)} (not connected)
          </option>
        )}
      </select>
      {silent && (
        <span className="output-pair-hint" data-testid="audio-routing-output-device-silent">
          Nothing is heard: the engine plays on no output.{' '}
          <button
            type="button"
            data-testid="audio-routing-output-device-again"
            disabled={busy}
            onClick={() => void onChange(value)}
          >
            Use this output again
          </button>
        </span>
      )}
      {listing.savedMissing && !silent && (
        <span className="output-pair-hint" data-testid="audio-routing-output-device-missing">
          The chosen output is not connected, so the default output plays. It is used again once it is back.
        </span>
      )}
      {error && (
        <span className="output-pair-hint" data-testid="audio-routing-output-device-error">
          {error}
        </span>
      )}
    </div>
  );
}

export default OutputDevicePicker;
