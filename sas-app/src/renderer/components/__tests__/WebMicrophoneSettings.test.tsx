import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WebMicrophoneSettings } from '../WebMicrophoneSettings';

const setInputDevice = jest.fn();
let inputDeviceId = '';
jest.mock('../../contexts/AudioRoutingContext', () => ({ useAudioRouting: () => ({ config: { inputDeviceId }, setInputDevice }) }));

let devices = [{ deviceId: 'default', label: 'Microphone', isDefault: true, channelCount: 1 }];
let changed: () => void;
beforeEach(() => {
  inputDeviceId = '';
  setInputDevice.mockReset();
  (window as unknown as { electronAPI: unknown }).electronAPI = { audioDevice: {
    listInputs: async () => ({ devices }),
    onInputDeviceChanged: (cb: () => void) => { changed = cb; return () => undefined; },
  } };
});

it('chooses a microphone, and shows the real names once the browser gives them', async () => {
  render(<WebMicrophoneSettings />);
  await screen.findByRole('option', { name: 'Microphone' });
  await act(async () => { fireEvent.change(screen.getByLabelText(/Microphone/), { target: { value: 'default' } }); });
  expect(setInputDevice).toHaveBeenCalledWith('default');
  devices = [{ deviceId: 'desk', label: 'Desk microphone', isDefault: true, channelCount: 1 }];
  act(() => changed());
  await screen.findByRole('option', { name: 'Desk microphone' });
});

it('says why a microphone could not be opened', async () => {
  setInputDevice.mockRejectedValue(new Error('Another app is using the microphone.'));
  render(<WebMicrophoneSettings />);
  await screen.findByRole('option', { name: 'Desk microphone' });
  await act(async () => { fireEvent.change(screen.getByLabelText(/Microphone/), { target: { value: 'desk' } }); });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Another app is using the microphone.'));
});

it('shows a chosen microphone that is not connected as such, not as None', async () => {
  inputDeviceId = 'gone';
  render(<WebMicrophoneSettings />);
  await screen.findByRole('option', { name: 'Desk microphone' });
  expect((screen.getByLabelText(/Microphone/) as HTMLSelectElement).selectedOptions[0].textContent).toBe('Not connected');
});
