import { describe, it, expect, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import TitleBar from '../TitleBar';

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

describe('TitleBar & WorkstationPage 390px mobile overflow fix', () => {
  const win = window as unknown as Record<string, unknown>;
  const prevElectronAPI = win.electronAPI;

  afterEach(() => {
    win.electronAPI = prevElectronAPI;
  });

  it('hides Electron window controls in browser mode', () => {
    win.electronAPI = {
      __isBrowserShim: true,
      window: { minimize: jest.fn(), maximize: jest.fn(), close: jest.fn() },
    };
    const { container } = render(
      <Provider store={makeStore()}>
        <TitleBar />
      </Provider>,
    );
    expect(screen.getByText(/Sign up \/ Sign in/i)).toBeTruthy();
    // Only 1 button (Sign up / Sign in); no 3 Electron window control buttons
    expect(container.querySelectorAll('button').length).toBe(1);
  });

  it('keeps Electron window controls in desktop mode', () => {
    win.electronAPI = {
      window: { minimize: jest.fn(), maximize: jest.fn(), close: jest.fn() },
    };
    const { container } = render(
      <Provider store={makeStore()}>
        <TitleBar />
      </Provider>,
    );
    // the menu (Windows and Linux) + 1 auth button + 3 window control buttons
    expect(container.querySelectorAll('button').length).toBe(5);
    expect(container.querySelector('button')!.getAttribute('aria-label')).toBe('Menu');
  });

  it('makes WorkstationPage status bar flex-wrap with compact <sm labels so ConnectionStatus fits 390px', () => {
    const wpPath = path.resolve(__dirname, '../../pages/WorkstationPage.tsx');
    const src = fs.readFileSync(wpPath, 'utf8');
    expect(src).toContain('flex-wrap sm:flex-nowrap items-center justify-between');
    expect(src).toContain('<span className="hidden sm:inline">Settings</span>');
    expect(src).toContain('<span className="hidden sm:inline"> Undo</span>');
    expect(src).toContain('<span className="hidden sm:inline"> Redo</span>');
  });

  it('does not clip the signed-in Account / Logout dropdown with overflow-hidden', () => {
    win.electronAPI = {
      __isBrowserShim: true,
      window: { minimize: jest.fn(), maximize: jest.fn(), close: jest.fn() },
    };
    const signedInStore = configureStore({
      reducer: {
        auth: () => ({
          clerkUser: { email: 'test@example.com', plan: 'free' },
          isAuthenticating: false,
          needsLoginAttention: false,
        }),
      },
    });
    const { container } = render(
      <Provider store={signedInStore}>
        <TitleBar />
      </Provider>,
    );
    const root = container.firstChild as HTMLElement;
    expect(root.className).not.toContain('overflow-hidden');
    fireEvent.click(screen.getByRole('button', { name: /Account menu/i }));
    expect(screen.getByText('Logout')).toBeTruthy();
    expect(screen.getByText('test@example.com')).toBeTruthy();
  });
});
