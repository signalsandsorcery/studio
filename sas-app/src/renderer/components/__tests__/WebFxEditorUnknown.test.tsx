/** The editor of an effect that this version does not have: it says so, and shows no knob. */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { WebFxEditor } from '../WebFxEditor';
import { showFxEditor } from '../../services/browserFxEditor';
import type { PanelFx } from '../../services/browserPanelFx';

function open(fx: PanelFx): void {
  render(<WebFxEditor />);
  act(() => showFxEditor({ read: () => fx, set: async () => false, renew: async () => false, bpm: () => 120 }));
}
afterEach(() => act(() => showFxEditor(null)));

it('says of an effect of a newer version that it is not available here, and shows no knob', () => {
  open({ pluginId: 'web-shimmer-9', enabled: true, params: { size: 3 } });
  expect(screen.getByRole('dialog', { name: 'web-shimmer-9' })).toBeTruthy();
  expect(screen.getByTestId('web-fx-not-available').textContent).toBe('This effect is not available in this version. It is not heard here. It stays in the song with its settings.');
  expect(screen.queryByRole('slider')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByTestId('web-fx-editor')).toBeNull();
});
