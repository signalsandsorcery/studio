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

type MainToast = { type?: string; title: string; message?: string; duration?: number; key?: string; action?: { label: string; id: string; path?: string } };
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

it('a button from main that shows a folder: it opens, or its place is said', async () => {
  const reveal = jest.fn().mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error: 'No application can open it.' });
  Object.assign((window as unknown as { electronAPI: object }).electronAPI, { appPaths: { reveal } });
  const { result } = renderHook(() => useToast(), { wrapper });
  act(() => { fromMain!({ type: 'warning', title: 'The last save was damaged', duration: 0, action: { label: 'Reveal in Finder', id: 'show-folder', path: '/songs/A.sasproject/trash' } }); });
  const press = () => act(async () => { result.current.toasts[0]!.action!.onClick(); });
  await press();
  expect(reveal).toHaveBeenCalledWith('/songs/A.sasproject/trash');
  expect(result.current.toasts).toHaveLength(1);
  await press();
  expect(result.current.toasts[1]).toMatchObject({ type: 'warning', message: 'No application can open it. It is /songs/A.sasproject/trash', duration: 0 });
});

it('a button from main for Save As asks the page for it', () => {
  const { result } = renderHook(() => useToast(), { wrapper });
  const asked = jest.fn();
  window.addEventListener('project:save-as-shortcut', asked, { once: true });
  act(() => { fromMain!({ type: 'warning', title: 'The next update deletes this project', duration: 0, action: { label: 'Save As…', id: 'save-as' } }); });
  act(() => { result.current.toasts[0]!.action!.onClick(); });
  expect(asked).toHaveBeenCalledTimes(1);
});
