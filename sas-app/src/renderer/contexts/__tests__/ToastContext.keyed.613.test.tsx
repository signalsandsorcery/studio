/**
 * @jest-environment jsdom
 */
/**
 * #613 (mac-b's F2): main's keyed toasts. A later toast with the same key replaces the shown one, so Rescan's
 * "Synth sounds are ready" takes the persistent "aren't ready" notice away; other toasts are untouched.
 */
import React from 'react';
import { renderHook, act } from '@testing-library/react';
import { ToastProvider, useToast } from '../ToastContext';

type MainToast = { type?: string; title: string; message?: string; duration?: number; key?: string; action?: { label: string; id: string } };
let fromMain: ((o: MainToast) => void) | null = null;

beforeEach(() => {
  fromMain = null;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    toast: {
      show: jest.fn(),
      onShow: jest.fn((cb: (o: MainToast) => void) => {
        fromMain = cb;
        return jest.fn();
      }),
    },
  };
});

const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => <ToastProvider>{children}</ToastProvider>;

describe('keyed toasts from main', () => {
  it('a later toast with the same key replaces the shown one; an unkeyed toast stays', () => {
    const { result } = renderHook(() => useToast(), { wrapper });
    act(() => {
      fromMain!({ type: 'info', title: 'Something else' });
      fromMain!({ type: 'warning', title: "Synth sounds aren't ready", duration: 0, key: 'surge-pool', action: { label: 'Rescan', id: 'surge-rescan' } });
    });
    expect(result.current.toasts.map((t) => t.title)).toEqual(['Something else', "Synth sounds aren't ready"]);
    act(() => {
      fromMain!({ type: 'success', title: 'Synth sounds are ready', message: 'Surge XT loaded.', key: 'surge-pool' });
    });
    expect(result.current.toasts.map((t) => t.title)).toEqual(['Something else', 'Synth sounds are ready']);
  });
});
