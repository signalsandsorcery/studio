/** The controls of an effect on the master, opened as the master's drawer does. */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { showFxEditor } from '../../services/browserFxEditor';
import { BrowserMasterFxStore } from '../../services/browserMasterFx';
import { WebFxEditor } from '../WebFxEditor';

it('turns a knob, says what the newer effect means here, and closes when the effect is removed', async () => {
  const kept = new Map<string, string>();
  const store = new BrowserMasterFxStore({ getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value), removeItem: (key) => void kept.delete(key) });
  store.onChanged(() => { window.dispatchEvent(new Event('sas:master-fx-changed')); }); // as browserElectronApiShim.ts does
  store.loadFx('web-limiter');
  render(<WebFxEditor />);
  act(() => showFxEditor(store.editorOf(0, () => 120)));
  expect(screen.getByTestId('web-fx-newer').textContent).not.toMatch(/song|Undo/);
  await act(async () => { fireEvent.click(screen.getByTestId('web-fx-renew')); });
  expect(screen.queryByTestId('web-fx-newer')).toBeNull();
  await act(async () => { fireEvent.change(screen.getByLabelText('Ceiling'), { target: { value: '-6' } }); });
  expect(store.listFx().fx).toMatchObject([{ pluginId: 'web-limiter-2', params: { ceilingDb: -6 } }]);
  act(() => { store.removeFx(0); });
  expect(screen.queryByTestId('web-fx-editor')).toBeNull();
});

it('says of an effect of a newer version that it stays on the master, not in a song, and offers no new one', () => {
  const store = new BrowserMasterFxStore({ getItem: () => JSON.stringify({ version: 1, fx: [{ pluginId: 'web-limiter-9', enabled: true, params: { x: 1 } }] }), setItem: () => undefined, removeItem: () => undefined });
  render(<WebFxEditor />);
  act(() => showFxEditor(store.editorOf(0, () => 120)));
  expect(screen.getByTestId('web-fx-not-available').textContent).toBe('This effect is not available in this version. It is not heard here. It stays on the master with its settings.');
  expect(screen.queryByTestId('web-fx-renew')).toBeNull();
  act(() => showFxEditor(null));
});
