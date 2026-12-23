/** What failed is said in a musician's words, whoever shows it; anything else, and the log, keep what was said. */
import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { ToastProvider, useToast } from '../ToastContext';

it('a raw error becomes words, also from a panel; other notices stay as they are', () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { result } = renderHook(() => useToast(), { wrapper: ({ children }: { children: React.ReactNode }) => <ToastProvider>{children}</ToastProvider> });
  const raw = 'Failed to create track: connect ECONNREFUSED 127.0.0.1:12700';
  act(() => {
    window.toast!.error('No new track', raw);
    result.current.showToast({ type: 'warning', title: 'Export failed', message: '' });
    result.current.showToast({ type: 'info', title: 'Bounce', message: 'RENDER_1' });
    result.current.showToast({ type: 'error', title: 'Only a title' });
  });
  const [engine, empty, info, bare] = result.current.toasts.map(({ message }) => message);
  expect(engine).toMatch(/^The audio engine does not answer\. .*try again\.$/);
  expect(empty).toMatch(/^This did not work\. Try again\./);
  expect([info, bare]).toEqual(['RENDER_1', undefined]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(raw));
  warn.mockRestore();
});
