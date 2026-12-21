import { describe, it, expect, afterEach } from '@jest/globals';
import React, { useState } from 'react';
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

  function setupElectronApi() {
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
  }

  it('unmounts [role="dialog"] on Escape (key, code, and keyCode 27)', async () => {
    setupElectronApi();

    const Harness: React.FC = () => {
      const [open, setOpen] = useState(true);
      return (
        <Provider store={makeStore()}>
          <Settings isOpen={open} onClose={() => setOpen(false)} />
        </Provider>
      );
    };

    await act(async () => {
      render(<Harness />);
    });

    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
  });

  it('handles CDP-style code="Escape" / keyCode=27 and backdrop click', async () => {
    setupElectronApi();
    const onClose = jest.fn();

    await act(async () => {
      render(
        <Provider store={makeStore()}>
          <Settings isOpen={true} onClose={onClose} />
        </Provider>,
      );
    });

    const dialog = screen.getByRole('dialog', { name: 'Settings' });

    fireEvent.keyDown(window, { code: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(dialog, { keyCode: 27 });
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});
