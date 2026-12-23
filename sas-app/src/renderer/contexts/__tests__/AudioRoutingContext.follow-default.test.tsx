/**
 * Tests for AudioRoutingContext follow-system-default behavior.
 *
 * Covers the three entry points of the feature:
 *  1. Boot sync — on mount, when followSystemDefault is enabled (the
 *     default), the context asks the engine to move to the OS default
 *     output before enumerating devices.
 *  2. Engine event — `systemDefaultDeviceChanged` (broadcast by the
 *     engine's CoreAudio watcher) triggers `useSystemDefault` + a
 *     post-switch revalidation (capabilities refresh + re-apply; the
 *     output-pair preference is kept even when the new hardware lacks it).
 *  3. The setFollowSystemDefault toggle — persists the flag and, when
 *     enabling, immediately snaps to the OS default.
 */

import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { AudioRoutingProvider, useAudioRouting } from '../AudioRoutingContext';
import { DEFAULT_AUDIO_ROUTING_CONFIG } from '../../../shared/types/audio-routing.types';
import type { AudioRoutingConfig } from '../../../shared/types/audio-routing.types';

type SystemDefaultChangedCb = (data: { deviceName: string; isCurrent: boolean }) => void;

const FOUR_CHANNEL_CAPS = {
  deviceId: 'pair-1-2',
  name: 'Scarlett 4i4',
  channelCount: 4,
  availablePairs: [
    { left: 1, right: 2 },
    { left: 3, right: 4 },
  ],
};

const TWO_CHANNEL_CAPS = {
  deviceId: 'pair-1-2',
  name: 'MacBook Pro Speakers',
  channelCount: 2,
  availablePairs: [{ left: 1, right: 2 }],
};

describe('AudioRoutingContext follow-system-default', () => {
  let latestSystemDefaultCb: SystemDefaultChangedCb | null;
  let latestDevicesCb: ((data: unknown) => void) | null = null;
  // Typed loosely on purpose: this mirrors only the slice of electronAPI
  // the provider touches, mirroring AudioRoutingContext.test.tsx.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let api: any;

  function buildApi(storedConfig: Partial<AudioRoutingConfig>): void {
    latestSystemDefaultCb = null;
    api = {
      audioRouting: {
        getConfig: jest.fn().mockResolvedValue({
          success: true,
          data: { ...DEFAULT_AUDIO_ROUTING_CONFIG, outputDeviceId: 'pair-1-2', ...storedConfig },
        }),
        applyConfig: jest.fn().mockResolvedValue({ success: true }),
        getDeviceCapabilities: jest.fn().mockResolvedValue({
          success: true,
          data: FOUR_CHANNEL_CAPS,
        }),
        useSystemDefault: jest.fn().mockResolvedValue({
          success: true,
          switched: false,
          deviceName: 'Scarlett 4i4',
        }),
      },
      audioDevice: {
        list: jest.fn().mockResolvedValue({
          devices: [{ id: 'pair-1-2', name: 'Output 1 + 2', isDefault: true }],
        }),
        listInputs: jest.fn().mockResolvedValue({ devices: [] }),
        getCurrentInput: jest.fn().mockResolvedValue({ deviceId: null, label: null }),
        getRecordingLatencyOffset: jest.fn().mockResolvedValue({ samples: 0 }),
        getInputGain: jest.fn().mockResolvedValue({ db: 0 }),
        getInputLevel: jest.fn().mockResolvedValue({
          peakDb: -120,
          peakLinear: 0,
          clipped: false,
          active: false,
        }),
        startInputMonitoring: jest.fn().mockResolvedValue({ success: true }),
        stopInputMonitoring: jest.fn().mockResolvedValue({ success: true }),
      },
      engine: {
        onSystemDefaultDeviceChanged: jest.fn((cb: SystemDefaultChangedCb) => {
          latestSystemDefaultCb = cb;
          return () => {
            // The provider re-subscribes whenever config changes; only
            // forget the callback if it's still the one being cleaned up.
            if (latestSystemDefaultCb === cb) latestSystemDefaultCb = null;
          };
        }),
        onAudioDevicesChanged: jest.fn((cb: (data: unknown) => void) => {
          latestDevicesCb = cb;
          return () => {};
        }),
      },
      toast: {
        show: jest.fn().mockResolvedValue(undefined),
      },
    };
    (window as unknown as { electronAPI: typeof api }).electronAPI = api;
  }

  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <AudioRoutingProvider>{children}</AudioRoutingProvider>
  );

  async function renderLoaded(): Promise<ReturnType<typeof renderHook<ReturnType<typeof useAudioRouting>, unknown>>> {
    const rendered = renderHook(() => useAudioRouting(), { wrapper });
    await waitFor(() => {
      expect(rendered.result.current.isLoading).toBe(false);
    });
    return rendered;
  }

  describe('boot sync', () => {
    it('asks the engine to follow the system default on mount (default-on)', async () => {
      buildApi({});
      await renderLoaded();

      expect(api.audioRouting.useSystemDefault).toHaveBeenCalledTimes(1);
      // Boot alignment happens BEFORE device enumeration so the pair list
      // reflects the right hardware.
      const followOrder = api.audioRouting.useSystemDefault.mock.invocationCallOrder[0];
      const listOrder = api.audioDevice.list.mock.invocationCallOrder[0];
      expect(followOrder).toBeLessThan(listOrder);
    });

    it('skips the boot sync when followSystemDefault is false', async () => {
      buildApi({ followSystemDefault: false });
      await renderLoaded();

      expect(api.audioRouting.useSystemDefault).not.toHaveBeenCalled();
    });

    it('continues loading when useSystemDefault fails', async () => {
      buildApi({});
      api.audioRouting.useSystemDefault.mockRejectedValue(new Error('engine not up'));
      const { result } = await renderLoaded();

      expect(result.current.error).toBeNull();
      expect(result.current.config.outputDeviceId).toBe('pair-1-2');
    });
  });

  describe('systemDefaultDeviceChanged event', () => {
    it('follows the new default and revalidates routing after a switch', async () => {
      buildApi({});
      await renderLoaded();
      expect(latestSystemDefaultCb).not.toBeNull();

      api.audioRouting.useSystemDefault.mockResolvedValueOnce({
        success: true,
        switched: true,
        deviceName: 'MacBook Pro Speakers',
      });

      await act(async () => {
        latestSystemDefaultCb?.({ deviceName: 'MacBook Pro Speakers', isCurrent: false });
      });

      await waitFor(() => {
        // 1 boot call + 1 event-driven call
        expect(api.audioRouting.useSystemDefault).toHaveBeenCalledTimes(2);
        expect(api.toast.show).toHaveBeenCalledWith(
          expect.objectContaining({
            title: 'Audio Output Switched',
            message: expect.stringContaining('MacBook Pro Speakers'),
          })
        );
        // Revalidation re-applies the config against the new hardware.
        expect(api.audioRouting.applyConfig).toHaveBeenCalledWith(
          expect.objectContaining({ outputDeviceId: 'pair-1-2' })
        );
      });
    });

    it('keeps the output-pair preference when the new default lacks it', async () => {
      buildApi({ outputPair: { left: 3, right: 4 } });
      await renderLoaded();

      api.audioRouting.useSystemDefault.mockResolvedValueOnce({
        success: true,
        switched: true,
        deviceName: 'MacBook Pro Speakers',
      });
      // The revalidation's capabilities query sees the new 2-channel device.
      api.audioRouting.getDeviceCapabilities.mockResolvedValueOnce({
        success: true,
        data: TWO_CHANNEL_CAPS,
      });

      await act(async () => {
        latestSystemDefaultCb?.({ deviceName: 'MacBook Pro Speakers', isCurrent: false });
      });

      await waitFor(() => {
        expect(api.audioRouting.getDeviceCapabilities).toHaveBeenCalledTimes(2);
        expect(api.audioRouting.applyConfig).toHaveBeenLastCalledWith(
          expect.objectContaining({ outputPair: { left: 3, right: 4 } })
        );
      });
    });

    it('ignores the event when the engine is already on the new default', async () => {
      buildApi({});
      await renderLoaded();
      const callsAfterBoot = api.audioRouting.useSystemDefault.mock.calls.length;

      await act(async () => {
        latestSystemDefaultCb?.({ deviceName: 'Scarlett 4i4', isCurrent: true });
      });

      expect(api.audioRouting.useSystemDefault).toHaveBeenCalledTimes(callsAfterBoot);
    });

    it('ignores the event when following is disabled', async () => {
      buildApi({ followSystemDefault: false });
      await renderLoaded();

      await act(async () => {
        latestSystemDefaultCb?.({ deviceName: 'MacBook Pro Speakers', isCurrent: false });
      });

      expect(api.audioRouting.useSystemDefault).not.toHaveBeenCalled();
      expect(api.toast.show).not.toHaveBeenCalled();
    });
  });

  it.each([{ reason: 'outputsChanged' }, { reason: 'inputDeviceLost', deviceId: 'mic' }])('says nothing about the output when the engine names no outputs (%j)', async (event) => {
    buildApi({});
    const { result } = await renderLoaded();
    api.audioRouting.applyConfig.mockClear();
    await act(async () => latestDevicesCb?.(event));
    expect(api.toast.show).not.toHaveBeenCalled();
    expect(api.audioRouting.applyConfig).not.toHaveBeenCalled();
    expect(result.current.config.outputDeviceId).toBe('pair-1-2');
  });

  describe('setFollowSystemDefault', () => {
    it('persists the disabled flag', async () => {
      buildApi({});
      const { result } = await renderLoaded();

      await act(async () => {
        await result.current.setFollowSystemDefault(false);
      });

      expect(api.audioRouting.applyConfig).toHaveBeenCalledWith(
        expect.objectContaining({ followSystemDefault: false })
      );
      expect(result.current.config.followSystemDefault).toBe(false);
    });

    it('snaps to the system default when re-enabled', async () => {
      buildApi({ followSystemDefault: false });
      const { result } = await renderLoaded();
      expect(api.audioRouting.useSystemDefault).not.toHaveBeenCalled();

      api.audioRouting.useSystemDefault.mockResolvedValueOnce({
        success: true,
        switched: true,
        deviceName: 'MacBook Pro Speakers',
      });

      await act(async () => {
        await result.current.setFollowSystemDefault(true);
      });

      expect(api.audioRouting.applyConfig).toHaveBeenCalledWith(
        expect.objectContaining({ followSystemDefault: true })
      );
      expect(api.audioRouting.useSystemDefault).toHaveBeenCalledTimes(1);
      expect(api.toast.show).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Audio Output Switched' })
      );
      // Revalidation kept the toggled flag (no stale-closure clobber).
      const applyCalls = api.audioRouting.applyConfig.mock.calls as Array<[AudioRoutingConfig]>;
      const lastApply = applyCalls[applyCalls.length - 1][0];
      expect(lastApply.followSystemDefault).toBe(true);
    });
  });

  describe('choosing an output', () => {
    it('is taken when the engine moved, and following stops', async () => {
      buildApi({ followSystemDefault: true });
      api.tools = { execute: jest.fn().mockResolvedValue({ success: true, result: { success: true, changes: {} } }) };
      const { result } = await renderLoaded();
      let answer: unknown;
      await act(async () => { answer = await result.current.pickOutputDevice('usb'); });
      expect(api.tools.execute).toHaveBeenCalledWith('audio_use_output_device', { id: 'usb' });
      expect(answer).toEqual({ success: true });
      expect(result.current.config.followSystemDefault).toBe(false);
    });

    it('a refused one says why, and the old choice stands', async () => {
      buildApi({ followSystemDefault: true });
      api.tools = { execute: jest.fn().mockResolvedValue({ success: true, result: { success: false, error: 'USB does not support 48000 Hz' } }) };
      const { result } = await renderLoaded();
      let answer: unknown;
      await act(async () => { answer = await result.current.pickOutputDevice('usb'); });
      expect(answer).toEqual({ success: false, error: 'USB does not support 48000 Hz' });
      expect(result.current.config.followSystemDefault).toBe(true);
    });
  });
});
