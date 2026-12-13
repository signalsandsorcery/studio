/**
 * D-825: the output device picker lists the engine's hardware outputs, picks one through the routing context
 * ("System default" follows the OS again), marks a picked device that is not connected, and renders nothing on an
 * engine with no device list.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { parseOutputDeviceListing } from '../../../shared/types/audio-routing.types';

const mockPick = jest.fn<Promise<{ success: boolean; error?: string }>, [string]>(async () => ({ success: true }));
const mockExecute = jest.fn<Promise<unknown>, [string, unknown]>();

jest.mock('../../contexts/AudioRoutingContext', () => ({
  useAudioRouting: () => ({ config: { followSystemDefault: true }, pickOutputDevice: mockPick }),
}));

import { OutputDevicePicker } from '../OutputDevicePicker';

const SPEAKERS = { id: 'spk', name: 'Speakers', isDefault: true, channels: 2, rates: [48000], transport: 'builtIn' };
const USB = { id: 'usb', name: 'USB Audio', isDefault: false, channels: 2, rates: [48000], transport: 'usb' };
const listing = (over: Record<string, unknown> = {}): unknown => ({
  success: true,
  changes: { devices: [SPEAKERS, USB], current: 'spk', saved: null, savedMissing: false, ...over },
});

beforeEach(() => {
  jest.clearAllMocks();
  (window as unknown as { electronAPI: unknown }).electronAPI = { tools: { execute: mockExecute } };
});

async function renderPicker(): Promise<void> {
  await act(async () => {
    render(<OutputDevicePicker />);
  });
}

describe('OutputDevicePicker (D-825)', () => {
  it('lists System default and each output, the system default marked, following by default', async () => {
    mockExecute.mockResolvedValue(listing());
    await renderPicker();
    const select = screen.getByTestId('audio-routing-output-device-select') as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['System default', 'Speakers (system default)', 'USB Audio']);
    expect(select.value).toBe('default');
    expect(mockExecute).toHaveBeenCalledWith('audio_list_output_devices', {});
  });

  it('picks a device through the routing context, then re-reads the list', async () => {
    mockExecute.mockResolvedValue(listing());
    await renderPicker();
    mockExecute.mockResolvedValue(listing({ saved: 'usb', current: 'usb' }));
    await act(async () => {
      fireEvent.change(screen.getByTestId('audio-routing-output-device-select'), { target: { value: 'usb' } });
    });
    expect(mockPick).toHaveBeenCalledWith('usb');
    expect((screen.getByTestId('audio-routing-output-device-select') as HTMLSelectElement).value).toBe('usb');
  });

  it('shows why a pick was refused', async () => {
    mockExecute.mockResolvedValue(listing());
    mockPick.mockResolvedValueOnce({ success: false, error: 'Refused: rate differs' });
    await renderPicker();
    await act(async () => {
      fireEvent.change(screen.getByTestId('audio-routing-output-device-select'), { target: { value: 'usb' } });
    });
    expect(screen.getByTestId('audio-routing-output-device-error').textContent).toBe('Refused: rate differs');
  });

  it('keeps a picked device that is not connected selected and says the default plays', async () => {
    mockExecute.mockResolvedValue(listing({ saved: 'gone', savedMissing: true }));
    await renderPicker();
    const select = screen.getByTestId('audio-routing-output-device-select') as HTMLSelectElement;
    expect(select.value).toBe('gone');
    expect(select.options[select.selectedIndex].textContent).toBe('gone (not connected)');
    expect(screen.getByTestId('audio-routing-output-device-missing').textContent).toContain('the default output plays');
  });

  it('renders nothing on an engine with no device list', async () => {
    mockExecute.mockResolvedValue({ success: false, error: 'METHOD_NOT_FOUND' });
    await renderPicker();
    expect(screen.queryByTestId('audio-routing-output-device')).toBeNull();
  });
});

describe('parseOutputDeviceListing (D-825)', () => {
  it('keeps devices with a string id and name and defaults the rest', () => {
    expect(parseOutputDeviceListing({ devices: [{ id: 'a', name: 'A' }, { id: 7 }, { id: '', name: 'x' }, null], current: 'a' })).toEqual({
      devices: [{ id: 'a', name: 'A', isDefault: false, channels: 0, transport: 'unknown' }],
      current: 'a',
      saved: null,
      savedMissing: false,
    });
    expect(parseOutputDeviceListing(undefined)).toBeNull();
    expect(parseOutputDeviceListing({ devices: 'x' })).toBeNull();
  });
});
