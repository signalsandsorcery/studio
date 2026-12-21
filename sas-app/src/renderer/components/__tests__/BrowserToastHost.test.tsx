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
});
