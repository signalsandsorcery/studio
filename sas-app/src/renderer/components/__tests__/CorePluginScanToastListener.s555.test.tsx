/**
 * S-555: the new engine's first plugin scan as ONE persistent toast: shown by the first active view, updated in
 * place, taken away by `active: false`; Cancel invokes pluginScan:cancel once and says it is stopping.
 */

import React from 'react';
import { render } from '@testing-library/react';
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { CorePluginScanToastListener, CANCEL_LABEL, CANCELLING_MESSAGE, type PluginScanView } from '../CorePluginScanToastListener';

type ShownToast = { type?: string; title: string; message?: string; duration?: number; action?: { label: string; onClick: () => void } };

const showToastMock = jest.fn((_t: ShownToast): string => 'toast-1');
const hideToastMock = jest.fn((_id: string): void => undefined);
const updateToastMock = jest.fn((_id: string, _patch: Partial<ShownToast>): void => undefined);

jest.mock('../../contexts/ToastContext', () => ({
  useToast: () => ({ showToast: showToastMock, hideToast: hideToastMock, updateToast: updateToastMock }),
}));

let emit: ((v: PluginScanView) => void) | null = null;
const unsubscribeMock = jest.fn();
const cancelMock = jest.fn(async (): Promise<{ cancelled: boolean }> => ({ cancelled: true }));

const view = (over: Partial<PluginScanView> = {}): PluginScanView => ({
  active: true,
  title: 'Scanning your plugins for the new engine',
  message: 'Checking plugin 1 of 3: Serum',
  cancellable: true,
  ...over,
});

beforeEach(() => {
  showToastMock.mockClear();
  hideToastMock.mockClear();
  updateToastMock.mockClear();
  unsubscribeMock.mockClear();
  cancelMock.mockClear();
  emit = null;
  (window as unknown as { electronAPI?: unknown }).electronAPI = {
    pluginScan: {
      onProgress: (cb: (v: PluginScanView) => void): (() => void) => {
        emit = cb;
        return unsubscribeMock;
      },
      cancel: cancelMock,
    },
  };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('CorePluginScanToastListener (S-555)', () => {
  it('shows one persistent toast, updates it in place, and takes it away', () => {
    render(<CorePluginScanToastListener />);
    expect(showToastMock).not.toHaveBeenCalled();
    emit?.(view());
    expect(showToastMock).toHaveBeenCalledTimes(1);
    const shown = showToastMock.mock.calls[0][0];
    expect(shown).toEqual(expect.objectContaining({ type: 'info', message: 'Checking plugin 1 of 3: Serum', duration: 0 }));
    expect(shown.action?.label).toBe(CANCEL_LABEL);
    emit?.(view({ message: 'Checking plugin 2 of 3: Diva' }));
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(updateToastMock).toHaveBeenCalledWith('toast-1', expect.objectContaining({ message: 'Checking plugin 2 of 3: Diva' }));
    emit?.(view({ active: false, message: '' }));
    expect(hideToastMock).toHaveBeenCalledWith('toast-1');
  });

  it('Cancel invokes pluginScan:cancel once and keeps "stopping" until the end', () => {
    render(<CorePluginScanToastListener />);
    emit?.(view());
    const onClick = showToastMock.mock.calls[0][0].action?.onClick as () => void;
    onClick();
    onClick();
    expect(cancelMock).toHaveBeenCalledTimes(1);
    expect(updateToastMock).toHaveBeenLastCalledWith('toast-1', { message: CANCELLING_MESSAGE, action: undefined });
    updateToastMock.mockClear();
    emit?.(view({ message: 'Checking plugin 3 of 3: X' }));
    expect(updateToastMock).not.toHaveBeenCalled();
    emit?.(view({ active: false }));
    expect(hideToastMock).toHaveBeenCalledWith('toast-1');
  });

  it('no Cancel when the view is not cancellable', () => {
    render(<CorePluginScanToastListener />);
    emit?.(view({ cancellable: false }));
    expect(showToastMock.mock.calls[0][0].action).toBeUndefined();
  });

  it('unsubscribes and takes its toast away on unmount; no-ops without the API', () => {
    const { unmount } = render(<CorePluginScanToastListener />);
    emit?.(view());
    unmount();
    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
    expect(hideToastMock).toHaveBeenCalledWith('toast-1');
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    expect(() => render(<CorePluginScanToastListener />)).not.toThrow();
  });
});

describe('CorePluginScanToastListener r3 (S4, N2)', () => {
  it('S4: a cancel the core did not take restores the line and the Cancel', async () => {
    cancelMock.mockResolvedValueOnce({ cancelled: false });
    render(<CorePluginScanToastListener />);
    emit?.(view({ message: 'Checking plugin 2 of 3: Diva' }));
    const onClick = showToastMock.mock.calls[0][0].action?.onClick as () => void;
    onClick();
    expect(updateToastMock).toHaveBeenLastCalledWith('toast-1', { message: CANCELLING_MESSAGE, action: undefined });
    await Promise.resolve();
    await Promise.resolve();
    expect(updateToastMock).toHaveBeenLastCalledWith(
      'toast-1',
      expect.objectContaining({ message: 'Checking plugin 2 of 3: Diva', action: expect.objectContaining({ label: CANCEL_LABEL }) }),
    );
    // and Cancel works again
    updateToastMock.mockClear();
    emit?.(view({ message: 'Checking plugin 3 of 3: X' }));
    expect(updateToastMock).toHaveBeenCalledWith('toast-1', expect.objectContaining({ message: 'Checking plugin 3 of 3: X' }));
  });

  it('N2: a toast the user closed forgets its id and stays closed for that run; the next run shows again', () => {
    render(<CorePluginScanToastListener />);
    emit?.(view());
    const onDismiss = (showToastMock.mock.calls[0][0] as { onDismiss?: () => void }).onDismiss as () => void;
    onDismiss(); // the user closed it
    updateToastMock.mockClear();
    emit?.(view({ message: 'Checking plugin 2 of 3: Diva' }));
    expect(updateToastMock).not.toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledTimes(1);
    emit?.(view({ active: false }));
    expect(hideToastMock).not.toHaveBeenCalled();
    emit?.(view());
    expect(showToastMock).toHaveBeenCalledTimes(2);
  });
});
