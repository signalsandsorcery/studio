/**
 * PluginBusyToastListener tests — plugin-editor message-thread isolation (Tier 2).
 *
 * Verifies the listener:
 *   1. subscribes to engine `pluginBusy` on mount (no toast until an event);
 *   2. shows an info toast when a pluginBusy event arrives;
 *   3. unsubscribes on unmount;
 *   4. no-ops safely when the engine API is unavailable (e.g. early boot).
 */

import React from 'react';
import { render } from '@testing-library/react';
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { PluginBusyToastListener } from '../PluginBusyToastListener';

const showToastMock = jest.fn();

jest.mock('../../contexts/ToastContext', () => ({
  useToast: () => ({ showToast: showToastMock }),
}));

type BusyCb = (data: { method?: string; messageThreadStallMs?: number | null }) => void;

let registeredCb: BusyCb | null = null;
const unsubscribeMock = jest.fn();

beforeEach(() => {
  showToastMock.mockClear();
  unsubscribeMock.mockClear();
  registeredCb = null;
  (window as unknown as { electronAPI?: unknown }).electronAPI = {
    engine: {
      onPluginBusy: (cb: BusyCb): (() => void) => {
        registeredCb = cb;
        return unsubscribeMock;
      },
    },
  };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('PluginBusyToastListener', () => {
  it('subscribes on mount and does not toast until an event fires', () => {
    render(<PluginBusyToastListener />);
    expect(registeredCb).toBeInstanceOf(Function);
    expect(showToastMock).not.toHaveBeenCalled();
  });

  it('shows an info toast when a pluginBusy event arrives', () => {
    render(<PluginBusyToastListener />);
    registeredCb?.({ method: 'deck.play', messageThreadStallMs: 30000 });
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'info', title: 'A plugin is loading' })
    );
  });

  it('unsubscribes on unmount', () => {
    const { unmount } = render(<PluginBusyToastListener />);
    unmount();
    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
  });

  it('no-ops safely when the engine API is unavailable', () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    expect(() => render(<PluginBusyToastListener />)).not.toThrow();
    expect(showToastMock).not.toHaveBeenCalled();
  });
});
