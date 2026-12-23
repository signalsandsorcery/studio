/**
 * Jest/RTL tests for BrowserToastHost: verifies dispatched `sas:plugin-toast`
 * CustomEvents render with role="status" and auto-dismiss cleanly.
 */
import React from 'react';
import { describe, it, beforeEach, afterEach, jest } from '@jest/globals';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { BrowserToastHost } from '../BrowserToastHost';

describe('BrowserToastHost', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('renders a dispatched sas:plugin-toast CustomEvent with role="status" and auto-dismisses', () => {
    render(<BrowserToastHost autoDismissMs={3000} />);
    expect(screen.queryByTestId('browser-toast-host')).toBeNull();

    act(() => {
      window.dispatchEvent(
        new CustomEvent('sas:plugin-toast', {
          detail: {
            pluginId: '@signalsandsorcery/drum-generator',
            type: 'success',
            title: 'Track Added',
            message: 'Kick track ready in Scene 1',
          },
        }),
      );
    });

    const item = screen.getByRole('status');
    expect(item.getAttribute('data-toast-type')).toBe('success');
    expect(screen.getByText('Track Added')).toBeTruthy();
    expect(screen.getByText('Kick track ready in Scene 1')).toBeTruthy();

    act(() => {
      jest.advanceTimersByTime(3000);
    });

    expect(screen.queryByRole('status')).toBeNull();
  });

  it('allows manual dismissal before auto-dismiss timer fires', () => {
    render(<BrowserToastHost autoDismissMs={5000} />);

    act(() => {
      window.dispatchEvent(
        new CustomEvent('sas:plugin-toast', {
          detail: {
            pluginId: '@signalsandsorcery/loops',
            type: 'warning',
            title: 'Select SCENE',
            message: 'Pick a scene first',
          },
        }),
      );
    });

    expect(screen.getByRole('status')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Dismiss notification'));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('clears auto-dismiss timers for evicted toasts when >4 toasts arrive', () => {
    render(<BrowserToastHost autoDismissMs={4000} />);

    act(() => {
      for (let i = 1; i <= 5; i++) {
        window.dispatchEvent(
          new CustomEvent('sas:plugin-toast', {
            detail: {
              pluginId: '@signalsandsorcery/loops',
              type: 'info',
              title: `Toast ${i}`,
              message: `Body ${i}`,
            },
          }),
        );
      }
    });

    // Only the newest 4 remain visible and only 4 timers remain active (evicted Toast 1 timer cleared).
    expect(screen.getAllByRole('status')).toHaveLength(4);
    expect(screen.queryByText('Toast 1')).toBeNull();
    expect(screen.getByText('Toast 5')).toBeTruthy();
    expect(jest.getTimerCount()).toBe(4);
  });

  it('deduplicates rapid identical toasts, ignores empty toasts, and uses role="alert" for errors', () => {
    render(<BrowserToastHost autoDismissMs={4000} />);

    act(() => {
      // Empty toast ignored
      window.dispatchEvent(
        new CustomEvent('sas:plugin-toast', {
          detail: { pluginId: '@signalsandsorcery/loops', type: 'info', title: '', message: '' },
        }),
      );
      // Distinct info toast
      window.dispatchEvent(
        new CustomEvent('sas:plugin-toast', {
          detail: { pluginId: '@signalsandsorcery/loops', type: 'info', title: 'Saved', message: 'Project saved' },
        }),
      );
      // 3 rapid identical error toasts -> deduped to 1 alert
      for (let i = 0; i < 3; i++) {
        window.dispatchEvent(
          new CustomEvent('sas:plugin-toast', {
            detail: { pluginId: '@signalsandsorcery/loops', type: 'error', title: 'Export Failed', message: 'Network error' },
          }),
        );
      }
    });

    expect(screen.getAllByTestId('browser-toast-item')).toHaveLength(2);
    expect(jest.getTimerCount()).toBe(2);

    const statusEl = screen.getByRole('status');
    expect(statusEl.getAttribute('aria-live')).toBe('polite');

    const alertEl = screen.getByRole('alert');
    expect(alertEl.getAttribute('aria-live')).toBe('assertive');
    expect(alertEl.className).toContain('overflow-hidden');
    expect(alertEl.className).toContain('max-w-full');
  });

  it('says a failure in plain words, keeps what is a sentence already, and shows it longer than good news', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<BrowserToastHost autoDismissMs={3000} />);
    const tell = (type: string, title: string, message: string): void => {
      window.dispatchEvent(new CustomEvent('sas:plugin-toast', { detail: { pluginId: 'studio', type, title, message } }));
    };
    act(() => {
      tell('error', 'Generation failed', "Cannot read properties of undefined (reading 'notes')");
      tell('error', 'Shuffle failed', 'TypeError: Failed to fetch');
      tell('warning', 'Not saved', 'Your last change was not saved.');
      tell('success', 'Added', 'undefined');
    });
    expect(screen.queryByText(/Cannot read|Failed to fetch/)).toBeNull();
    screen.getByText(/^This did not work\. Try again\./);
    screen.getByText(/^There is no connection to the internet\./);
    screen.getByText('Your last change was not saved.');
    expect(warn).toHaveBeenCalledTimes(2);
    act(() => { jest.advanceTimersByTime(3000); });
    expect(screen.queryByText('Added')).toBeNull();
    screen.getByText('Shuffle failed');
    act(() => { jest.advanceTimersByTime(3000); });
    expect(screen.queryByRole('status')).toBeNull();
    warn.mockRestore();
  });
});
