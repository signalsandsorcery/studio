import { describe, it, expect, jest, afterEach } from '@jest/globals';
import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import Settings from '../Settings';

function makeStore() {
  return configureStore({
    reducer: {
      auth: () => ({
        clerkUser: null,
        isAuthenticating: false,
        needsLoginAttention: false,
      }),
    },
  });
}

describe('Settings dialog Escape & backdrop close', () => {
  const win = window as unknown as Record<string, unknown>;
  const prevElectronAPI = win.electronAPI;

  afterEach(() => {
    win.electronAPI = prevElectronAPI;
  });

  it('renders role="dialog" and calls onClose on Escape keydown and backdrop click', async () => {
    win.electronAPI = {
      __isBrowserShim: true,
      logging: {
        isEnabled: async () => ({ enabled: false }),
        getPath: async () => ({ path: '' }),
      },
      store: {
        get: async () => ({}),
        set: async () => {},
      },
    };
    const onClose = jest.fn();

    await act(async () => {
      render(
        <Provider store={makeStore()}>
          <Settings isOpen={true} onClose={onClose} />
        </Provider>,
      );
    });

    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
