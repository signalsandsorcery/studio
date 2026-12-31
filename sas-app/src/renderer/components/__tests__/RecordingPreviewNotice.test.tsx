import React from 'react';
import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RecordingPreviewNotice } from '../RecordingPreviewNotice';

describe('RecordingPreviewNotice metronome click reachability', () => {
  it('allows silencing the metronome click when recording is refused', async () => {
    let enabled = true;
    const listeners = new Set<() => void>();
    const host = {
      getMetronome: jest.fn(async () => ({ supported: true, enabled })),
      setMetronome: jest.fn(async (next: boolean) => {
        enabled = next;
        for (const fn of listeners) fn();
        return { supported: true, enabled };
      }),
      onMetronomeChange: jest.fn((cb: () => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      }),
    };

    render(<RecordingPreviewNotice host={host} />);
    const toggle = await screen.findByTestId('recording-preview-metronome-toggle');
    expect(toggle.textContent).toBe('Click: On');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(host.setMetronome).toHaveBeenCalledWith(false);
      expect(toggle.textContent).toBe('Click: Off');
      expect(toggle.getAttribute('aria-pressed')).toBe('false');
    });
  });
});
