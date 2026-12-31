/** Settings, Audio In / Out, in a browser: only the microphone. The browser itself chooses the speakers. */
import React, { useCallback, useEffect, useState } from 'react';
import { useAudioRouting } from '../contexts/AudioRoutingContext';

type Input = Awaited<ReturnType<typeof window.electronAPI.audioDevice.listInputs>>['devices'][number];

export function WebMicrophoneSettings(): React.ReactElement {
  const { config, setInputDevice } = useAudioRouting();
  const [inputs, setInputs] = useState<Input[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  const read = useCallback(async (): Promise<void> => {
    const found = await window.electronAPI.audioDevice.listInputs();
    setInputs(found.devices);
    if (found.error) setError(found.error);
  }, []);
  useEffect(() => {
    void read();
    // Permission brings the real names, and a microphone may come or go.
    return window.electronAPI.audioDevice.onInputDeviceChanged(() => void read());
  }, [read]);

  const choose = async (deviceId: string): Promise<void> => {
    setError(null);
    setOpening(true);
    try {
      await setInputDevice(deviceId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setOpening(false);
    }
  };

  const missing = config.inputDeviceId !== '' && !inputs.some((d) => d.deviceId === config.inputDeviceId);
  return (
    <div className="space-y-2" data-testid="web-microphone-settings">
      <label className="block text-xs text-sas-muted">
        Microphone
        <select
          className="mt-1 block w-full rounded border border-sas-border bg-sas-panel px-2 py-1 text-sm text-sas-text"
          data-testid="web-microphone-select"
          value={config.inputDeviceId}
          disabled={opening}
          onChange={(e) => void choose(e.target.value)}
        >
          <option value="">None</option>
          {missing && <option value={config.inputDeviceId}>Not connected</option>}
          {inputs.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label}</option>)}
        </select>
      </label>
      <p className="text-xs text-sas-muted">
        {opening ? 'Waiting for the browser to open the microphone…'
          : 'Your browser asks once before it opens a microphone. Wear headphones, so a take does not record the loop.'}
      </p>
      {error && <p role="alert" className="text-xs text-sas-danger">{error}</p>}
    </div>
  );
}
