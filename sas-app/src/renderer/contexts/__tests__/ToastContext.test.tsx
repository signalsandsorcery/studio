/**
 * Tests for ToastContext
 */

import React from 'react';
import { renderHook, act } from '@testing-library/react';
import { ToastProvider, useToast } from '../ToastContext';

// Mock window.electronAPI
const mockElectronAPI = {
  toast: {
    onShow: jest.fn().mockReturnValue(jest.fn()),
  },
};

beforeAll(() => {
  (window as unknown as { electronAPI: typeof mockElectronAPI }).electronAPI = mockElectronAPI;
});

afterEach(() => {
  jest.clearAllMocks();
});

describe('ToastContext', () => {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <ToastProvider>{children}</ToastProvider>
  );

  describe('useToast hook', () => {
    it('should throw error when used outside provider', () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      expect(() => {
        renderHook(() => useToast());
      }).toThrow('useToast must be used within a ToastProvider');

      consoleSpy.mockRestore();
    });

    it('should return context value when used within provider', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      expect(result.current.toasts).toBeDefined();
      expect(result.current.showToast).toBeDefined();
      expect(result.current.hideToast).toBeDefined();
      expect(result.current.clearAllToasts).toBeDefined();
    });
  });

  describe('initial state', () => {
    it('should have empty toasts array by default', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      expect(result.current.toasts).toEqual([]);
    });
  });

  describe('showToast', () => {
    it('should add toast with default values', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Test toast' });
      });

      expect(result.current.toasts).toHaveLength(1);
      expect(result.current.toasts[0].title).toBe('Test toast');
      expect(result.current.toasts[0].type).toBe('info'); // default type
      expect(result.current.toasts[0].duration).toBe(5000); // default duration
    });

    it('should add toast with custom type', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Error toast', type: 'error' });
      });

      expect(result.current.toasts[0].type).toBe('error');
    });

    it('should add toast with success type', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Success!', type: 'success' });
      });

      expect(result.current.toasts[0].type).toBe('success');
    });

    it('should add toast with warning type', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Warning!', type: 'warning' });
      });

      expect(result.current.toasts[0].type).toBe('warning');
    });

    it('should add toast with custom message', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Title', message: 'Detailed message' });
      });

      expect(result.current.toasts[0].message).toBe('Detailed message');
    });

    it('should add toast with custom duration', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Quick toast', duration: 2000 });
      });

      expect(result.current.toasts[0].duration).toBe(2000);
    });

    it('should add toast with zero duration (persistent)', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Persistent toast', duration: 0 });
      });

      expect(result.current.toasts[0].duration).toBe(0);
    });

    it('should add toast with action', () => {
      const { result } = renderHook(() => useToast(), { wrapper });
      const mockOnClick = jest.fn();

      act(() => {
        result.current.showToast({
          title: 'Toast with action',
          action: { label: 'Undo', onClick: mockOnClick },
        });
      });

      expect(result.current.toasts[0].action?.label).toBe('Undo');
      expect(result.current.toasts[0].action?.onClick).toBe(mockOnClick);
    });

    it('should return unique toast ID', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      let id1: string;
      let id2: string;

      act(() => {
        id1 = result.current.showToast({ title: 'Toast 1' });
        id2 = result.current.showToast({ title: 'Toast 2' });
      });

      expect(id1!).toMatch(/^toast-\d+$/);
      expect(id2!).toMatch(/^toast-\d+$/);
      expect(id1!).not.toBe(id2!);
    });

    it('should queue multiple toasts', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Toast 1' });
        result.current.showToast({ title: 'Toast 2' });
        result.current.showToast({ title: 'Toast 3' });
      });

      expect(result.current.toasts).toHaveLength(3);
      expect(result.current.toasts[0].title).toBe('Toast 1');
      expect(result.current.toasts[1].title).toBe('Toast 2');
      expect(result.current.toasts[2].title).toBe('Toast 3');
    });
  });

  describe('hideToast', () => {
    it('should remove specific toast by ID', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      let toastId: string;

      act(() => {
        toastId = result.current.showToast({ title: 'Toast to remove' });
      });

      expect(result.current.toasts).toHaveLength(1);

      act(() => {
        result.current.hideToast(toastId!);
      });

      expect(result.current.toasts).toHaveLength(0);
    });

    it('should only remove targeted toast', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      let id1: string;
      let id2: string;
      let id3: string;

      act(() => {
        id1 = result.current.showToast({ title: 'Toast 1' });
        id2 = result.current.showToast({ title: 'Toast 2' });
        id3 = result.current.showToast({ title: 'Toast 3' });
      });

      expect(result.current.toasts).toHaveLength(3);

      act(() => {
        result.current.hideToast(id2!);
      });

      expect(result.current.toasts).toHaveLength(2);
      expect(result.current.toasts.find((t) => t.id === id1!)).toBeDefined();
      expect(result.current.toasts.find((t) => t.id === id2!)).toBeUndefined();
      expect(result.current.toasts.find((t) => t.id === id3!)).toBeDefined();
    });

    it('should handle non-existent toast ID gracefully', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Toast 1' });
      });

      act(() => {
        result.current.hideToast('non-existent-id');
      });

      expect(result.current.toasts).toHaveLength(1);
    });
  });

  describe('clearAllToasts', () => {
    it('should remove all toasts', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      act(() => {
        result.current.showToast({ title: 'Toast 1' });
        result.current.showToast({ title: 'Toast 2' });
        result.current.showToast({ title: 'Toast 3' });
      });

      expect(result.current.toasts).toHaveLength(3);

      act(() => {
        result.current.clearAllToasts();
      });

      expect(result.current.toasts).toHaveLength(0);
    });

    it('should handle empty toasts array', () => {
      const { result } = renderHook(() => useToast(), { wrapper });

      expect(result.current.toasts).toHaveLength(0);

      act(() => {
        result.current.clearAllToasts();
      });

      expect(result.current.toasts).toHaveLength(0);
    });
  });

  describe('global window functions', () => {
    it('should expose showToast on window', () => {
      renderHook(() => useToast(), { wrapper });

      expect(window.showToast).toBeDefined();
    });

    it('should expose hideToast on window', () => {
      renderHook(() => useToast(), { wrapper });

      expect(window.hideToast).toBeDefined();
    });

    it('should expose clearAllToasts on window', () => {
      renderHook(() => useToast(), { wrapper });

      expect(window.clearAllToasts).toBeDefined();
    });

    it('should expose toast helper object on window', () => {
      renderHook(() => useToast(), { wrapper });

      expect(window.toast).toBeDefined();
      expect(window.toast.success).toBeDefined();
      expect(window.toast.error).toBeDefined();
      expect(window.toast.warning).toBeDefined();
      expect(window.toast.info).toBeDefined();
    });

    it('should cleanup window functions on unmount', () => {
      const { unmount } = renderHook(() => useToast(), { wrapper });

      expect(window.showToast).toBeDefined();

      unmount();

      expect(window.showToast).toBeUndefined();
      expect(window.hideToast).toBeUndefined();
      expect(window.clearAllToasts).toBeUndefined();
      expect(window.toast).toBeUndefined();
    });
  });

  describe('IPC integration', () => {
    it('should register toast.onShow listener on mount', () => {
      renderHook(() => useToast(), { wrapper });

      expect(mockElectronAPI.toast.onShow).toHaveBeenCalled();
    });
  });
});
