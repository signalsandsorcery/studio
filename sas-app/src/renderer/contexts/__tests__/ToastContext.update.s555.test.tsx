/**
 * S-555: updateToast changes a shown toast in place (the plugin scan's progress line), keeping its id and order.
 */

import React from 'react';
import { renderHook, act } from '@testing-library/react';
import { ToastProvider, useToast } from '../ToastContext';

beforeAll(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = { toast: { onShow: jest.fn().mockReturnValue(jest.fn()) } };
});

afterAll(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('ToastContext.updateToast (S-555)', () => {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => <ToastProvider>{children}</ToastProvider>;

  it('patches the named toast only, keeps its id and position, and is a no-op once it is gone', () => {
    const { result } = renderHook(() => useToast(), { wrapper });
    let a = '';
    let b = '';
    act(() => {
      a = result.current.showToast({ title: 'Scanning', message: 'Checking plugin 1 of 3', duration: 0 });
      b = result.current.showToast({ title: 'Other', message: 'x' });
    });
    act(() => result.current.updateToast(a, { message: 'Checking plugin 2 of 3', action: undefined }));
    expect(result.current.toasts.map((t) => [t.id, t.message])).toEqual([
      [a, 'Checking plugin 2 of 3'],
      [b, 'x'],
    ]);
    expect(result.current.toasts[0].duration).toBe(0);
    act(() => result.current.hideToast(a));
    act(() => result.current.updateToast(a, { message: 'late' }));
    expect(result.current.toasts.map((t) => t.id)).toEqual([b]);
  });
});

describe('ToastContext onDismiss (S-555 r3)', () => {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => <ToastProvider>{children}</ToastProvider>;

  it('is called once when the toast is taken away', () => {
    const { result } = renderHook(() => useToast(), { wrapper });
    const onDismiss = jest.fn();
    let id = '';
    act(() => {
      id = result.current.showToast({ title: 'Scanning', duration: 0, onDismiss });
    });
    act(() => result.current.hideToast(id));
    act(() => result.current.hideToast(id));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
