/**
 * Tests for useActivePlugins hook
 *
 * Verifies:
 * - Calls window.electronAPI.pluginManager.list() on mount
 * - Filters to non-built-in, active plugins with rendererUrl
 * - Creates RendererPluginHost instances for each external plugin
 * - Returns plugins array and isLoading state
 * - Handles API errors gracefully (sets plugins to [])
 * - refresh() triggers a re-fetch
 * - refreshTrigger prop triggers re-fetch
 * - Reuses cached RendererPluginHost when plugin persists across refreshes
 * - Handles mixed plugin lists (some built-in, some external, some disabled)
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import React from 'react';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useActivePlugins } from '../useActivePlugins';
import type { PluginInfo } from '../../../main/ipc-plugin-management';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMockFn = jest.Mock<(...args: any[]) => any>;

// Mock RendererPluginHost — must be callable with `new`.
jest.mock('../../services/renderer-plugin-host', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mockImpl = (jest.fn as any)().mockImplementation((pluginId: string) => ({
    pluginId,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    init: (jest.fn as any)().mockResolvedValue(undefined),
    settings: { get: jest.fn(), set: jest.fn(), getAll: jest.fn(), onChange: jest.fn() },
  }));
  return { RendererPluginHost: mockImpl };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-explicit-any
const { RendererPluginHost: MockRendererPluginHost } = require('../../services/renderer-plugin-host') as any;

const mockList = jest.fn<() => Promise<PluginInfo[]>>();

// Setup window.electronAPI.pluginManager mock
beforeEach(() => {
  jest.clearAllMocks();
  (window as unknown as Record<string, unknown>).electronAPI = {
    pluginManager: {
      list: mockList,
    },
    pluginHost: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      invoke: (jest.fn as any)().mockResolvedValue({}),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      subscribe: (jest.fn as any)().mockReturnValue(() => {}),
    },
  };
  mockList.mockResolvedValue([]);
});

// ─── Helpers ──────────────────────────────────────────────────────────

function makePluginInfo(overrides: Partial<PluginInfo> & { id: string }): PluginInfo {
  return {
    displayName: overrides.id,
    version: '1.0.0',
    description: 'Test plugin',
    generatorType: 'midi',
    status: 'active',
    enabled: true,
    sortOrder: 100,
    builtIn: false,
    capabilities: {},
    rendererUrl: `sas-plugin://${overrides.id}/dist/ui.bundle.js`,
    sourceUrl: null,
    installMethod: 'manual',
    ...overrides,
  };
}

describe('useActivePlugins', () => {
  // ─────────────────────────────────────────────────────────────────────
  // Initial state
  // ─────────────────────────────────────────────────────────────────────
  describe('initial state', () => {
    it('starts in loading state with empty plugins', () => {
      const { result } = renderHook(() => useActivePlugins());
      expect(result.current.isLoading).toBe(true);
      expect(result.current.plugins).toEqual([]);
    });

    it('provides a refresh function', () => {
      const { result } = renderHook(() => useActivePlugins());
      expect(typeof result.current.refresh).toBe('function');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // Fetching plugins
  // ─────────────────────────────────────────────────────────────────────
  describe('fetching plugins', () => {
    it('calls pluginManager.list() on mount', async () => {
      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockList).toHaveBeenCalledTimes(1);
    });

    it('returns active external plugins with rendererUrl', async () => {
      const externalPlugin = makePluginInfo({
        id: '@test/ext-plugin',
        displayName: 'External Plugin',
      });

      mockList.mockResolvedValue([externalPlugin]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toHaveLength(1);
      expect(result.current.plugins[0].info.id).toBe('@test/ext-plugin');
      expect(result.current.plugins[0].host).toBeDefined();
    });

    it('creates RendererPluginHost with the plugin ID', async () => {
      const plugin = makePluginInfo({ id: '@test/host-check' });
      mockList.mockResolvedValue([plugin]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(MockRendererPluginHost).toHaveBeenCalledWith('@test/host-check');
    });

    it('calls host.init() for each new plugin', async () => {
      const plugin = makePluginInfo({ id: '@test/init-check' });
      mockList.mockResolvedValue([plugin]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      const host = result.current.plugins[0].host;
      expect(host.init).toHaveBeenCalledTimes(1);
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // Filtering
  // ─────────────────────────────────────────────────────────────────────
  describe('filtering', () => {
    it('filters out built-in plugins', async () => {
      const builtIn = makePluginInfo({
        id: '@signalsandsorcery/synth-generator',
        builtIn: true,
        rendererUrl: null,
      });

      mockList.mockResolvedValue([builtIn]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toHaveLength(0);
    });

    it('filters out disabled (non-active) plugins', async () => {
      const disabled = makePluginInfo({
        id: '@test/disabled',
        status: 'disabled',
        enabled: false,
      });

      mockList.mockResolvedValue([disabled]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toHaveLength(0);
    });

    it('filters out plugins with status "failed"', async () => {
      const failed = makePluginInfo({
        id: '@test/failed',
        status: 'failed',
        error: 'Activation error',
      });

      mockList.mockResolvedValue([failed]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toHaveLength(0);
    });

    it('filters out plugins with status "pending"', async () => {
      const pending = makePluginInfo({
        id: '@test/pending',
        status: 'pending',
      });

      mockList.mockResolvedValue([pending]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toHaveLength(0);
    });

    it('filters out plugins without rendererUrl', async () => {
      const noRenderer = makePluginInfo({
        id: '@test/no-renderer',
        rendererUrl: null,
      });

      mockList.mockResolvedValue([noRenderer]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toHaveLength(0);
    });

    it('correctly handles mixed list of built-in, disabled, and active external', async () => {
      const builtIn = makePluginInfo({
        id: '@signalsandsorcery/synth-generator',
        builtIn: true,
        rendererUrl: null,
        sortOrder: 0,
      });
      const disabled = makePluginInfo({
        id: '@test/disabled',
        status: 'disabled',
        enabled: false,
      });
      const active1 = makePluginInfo({
        id: '@test/active-1',
        displayName: 'Active 1',
      });
      const active2 = makePluginInfo({
        id: '@test/active-2',
        displayName: 'Active 2',
      });
      const noRenderer = makePluginInfo({
        id: '@test/no-renderer',
        rendererUrl: null,
      });

      mockList.mockResolvedValue([builtIn, disabled, active1, active2, noRenderer]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toHaveLength(2);
      expect(result.current.plugins.map((p) => p.info.id)).toEqual([
        '@test/active-1',
        '@test/active-2',
      ]);
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // Error handling
  // ─────────────────────────────────────────────────────────────────────
  describe('error handling', () => {
    it('sets plugins to empty array on API error', async () => {
      mockList.mockRejectedValue(new Error('IPC failed'));

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toEqual([]);
    });

    it('sets isLoading to false even on error', async () => {
      mockList.mockRejectedValue(new Error('Network timeout'));

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // Refresh behavior
  // ─────────────────────────────────────────────────────────────────────
  describe('refresh', () => {
    it('refresh() triggers a re-fetch', async () => {
      mockList.mockResolvedValue([]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockList).toHaveBeenCalledTimes(1);

      // Add a new plugin and trigger refresh
      const newPlugin = makePluginInfo({ id: '@test/new-plugin' });
      mockList.mockResolvedValue([newPlugin]);

      act(() => {
        result.current.refresh();
      });

      await waitFor(() => {
        expect(result.current.plugins).toHaveLength(1);
      });

      expect(mockList).toHaveBeenCalledTimes(2);
    });

    it('refreshTrigger prop change triggers a re-fetch', async () => {
      mockList.mockResolvedValue([]);

      const { result, rerender } = renderHook(
        ({ trigger }: { trigger: number }) => useActivePlugins(trigger),
        { initialProps: { trigger: 0 } }
      );

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(mockList).toHaveBeenCalledTimes(1);

      // Change refreshTrigger
      const plugin = makePluginInfo({ id: '@test/triggered' });
      mockList.mockResolvedValue([plugin]);

      rerender({ trigger: 1 });

      await waitFor(() => {
        expect(result.current.plugins).toHaveLength(1);
      });

      expect(mockList).toHaveBeenCalledTimes(2);
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // Host caching
  // ─────────────────────────────────────────────────────────────────────
  describe('host caching', () => {
    it('reuses RendererPluginHost across refreshes for the same plugin', async () => {
      const plugin = makePluginInfo({ id: '@test/stable-host' });
      mockList.mockResolvedValue([plugin]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      const firstHost = result.current.plugins[0].host;
      const constructorCallCount = MockRendererPluginHost.mock.calls.length;

      // Trigger refresh — same plugin should reuse host
      mockList.mockResolvedValue([plugin]);
      act(() => {
        result.current.refresh();
      });

      await waitFor(() => {
        expect(result.current.plugins).toHaveLength(1);
      });

      const secondHost = result.current.plugins[0].host;
      expect(secondHost).toBe(firstHost);
      // Constructor should NOT have been called again
      expect(MockRendererPluginHost.mock.calls.length).toBe(constructorCallCount);
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // Empty state
  // ─────────────────────────────────────────────────────────────────────
  describe('empty state', () => {
    it('returns empty array when no plugins are installed', async () => {
      mockList.mockResolvedValue([]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toEqual([]);
    });

    it('returns empty array when only built-in plugins exist', async () => {
      const builtIn1 = makePluginInfo({ id: '@signalsandsorcery/synth', builtIn: true, rendererUrl: null });
      const builtIn2 = makePluginInfo({ id: '@signalsandsorcery/audio', builtIn: true, rendererUrl: null });
      mockList.mockResolvedValue([builtIn1, builtIn2]);

      const { result } = renderHook(() => useActivePlugins());

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.plugins).toEqual([]);
    });
  });
});
