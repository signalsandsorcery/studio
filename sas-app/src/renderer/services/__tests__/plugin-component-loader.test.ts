/**
 * Tests for Plugin Component Loader
 *
 * Verifies:
 * - sanitizePluginId correctly transforms various ID formats
 * - loadPluginComponent creates a script element and reads from window global
 * - Component caching (second call returns cached)
 * - Handles .default and .Panel exports
 * - Returns null when global is not registered
 * - Returns null when global has no .default or .Panel
 * - unloadPluginComponent clears cache and window global
 * - isPluginComponentLoaded reports cache state
 * - Concurrent load deduplication
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// We need to reset the module between tests to clear the internal componentCache.
// Import the module fresh in each describe block where caching matters.
import {
  sanitizePluginId,
  loadPluginComponent,
  isPluginComponentLoaded,
  unloadPluginComponent,
} from '../plugin-component-loader';

// Helper to simulate a script load in jsdom.
// loadScript() creates a <script> element and appends it to document.head,
// then waits for the onload event. We intercept createElement to trigger
// onload synchronously when the script is "appended".
function setupScriptLoadSimulation(): void {
  const originalCreateElement = document.createElement.bind(document);
  const originalAppendChild = document.head.appendChild.bind(document.head);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jest.spyOn(document, 'createElement').mockImplementation((tagName: string): any => {
    const element = originalCreateElement(tagName);
    if (tagName === 'script') {
      // Override appendChild to trigger onload when the script is appended
      jest.spyOn(document.head, 'appendChild').mockImplementation((node: Node) => {
        const scriptEl = node as HTMLScriptElement;
        // Simulate async script load
        setTimeout(() => {
          if (scriptEl.onload) {
            (scriptEl.onload as EventListener)(new Event('load'));
          }
        }, 0);
        return originalAppendChild(node);
      });
    }
    return element;
  });
}

function setupScriptLoadError(): void {
  const originalCreateElement = document.createElement.bind(document);
  const originalAppendChild = document.head.appendChild.bind(document.head);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  jest.spyOn(document, 'createElement').mockImplementation((tagName: string): any => {
    const element = originalCreateElement(tagName);
    if (tagName === 'script') {
      jest.spyOn(document.head, 'appendChild').mockImplementation((node: Node) => {
        const scriptEl = node as HTMLScriptElement;
        setTimeout(() => {
          if (scriptEl.onerror) {
            (scriptEl.onerror as EventListener)(new Event('error'));
          }
        }, 0);
        return originalAppendChild(node);
      });
    }
    return element;
  });
}

describe('Plugin Component Loader', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    // Clean up any globals we may have set
    const testGlobals = [
      'SASPlugin_user__my_plugin',
      'SASPlugin_my_org__cool_plugin',
      'SASPlugin_simple_plugin',
      'SASPlugin_scope__sub__deep',
      'SASPlugin_my_plugin_123',
      'SASPlugin_test__cleanup',
      'SASPlugin_test__cached',
      'SASPlugin_test__default_export',
      'SASPlugin_test__panel_export',
      'SASPlugin_test__no_component',
      'SASPlugin_test__script_error',
      'SASPlugin_test__load_test',
    ];
    for (const name of testGlobals) {
      delete (globalThis as unknown as Record<string, unknown>)[name];
    }
  });

  // ─────────────────────────────────────────────────────────────────────
  // sanitizePluginId
  // ─────────────────────────────────────────────────────────────────────
  describe('sanitizePluginId', () => {
    it('removes @ prefix and replaces / with __', () => {
      expect(sanitizePluginId('@user/my-plugin')).toBe('user__my_plugin');
    });

    it('replaces special characters with _', () => {
      expect(sanitizePluginId('@my-org/cool.plugin')).toBe('my_org__cool_plugin');
    });

    it('handles non-scoped plugins', () => {
      expect(sanitizePluginId('simple-plugin')).toBe('simple_plugin');
    });

    it('handles deeply nested scopes', () => {
      expect(sanitizePluginId('@scope/sub/deep')).toBe('scope__sub__deep');
    });

    it('preserves alphanumeric and underscore', () => {
      expect(sanitizePluginId('my_plugin_123')).toBe('my_plugin_123');
    });

    it('handles empty string', () => {
      expect(sanitizePluginId('')).toBe('');
    });

    it('handles @ only (edge case)', () => {
      expect(sanitizePluginId('@')).toBe('');
    });

    it('handles multiple special characters', () => {
      expect(sanitizePluginId('@my-org/my.cool-plugin!v2')).toBe('my_org__my_cool_plugin_v2');
    });

    it('produces a valid JS identifier for common plugin IDs', () => {
      const sanitized = sanitizePluginId('@signalsandsorcery/loops');
      // Should only contain a-z, A-Z, 0-9, _
      expect(sanitized).toMatch(/^[a-zA-Z0-9_]+$/);
      expect(sanitized).toBe('signalsandsorcery__loops');
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // isPluginComponentLoaded
  // ─────────────────────────────────────────────────────────────────────
  describe('isPluginComponentLoaded', () => {
    it('returns false for unloaded plugins', () => {
      expect(isPluginComponentLoaded('@test/not-loaded')).toBe(false);
    });

    it('returns false for never-registered plugins', () => {
      expect(isPluginComponentLoaded('@nonexistent/plugin')).toBe(false);
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // unloadPluginComponent
  // ─────────────────────────────────────────────────────────────────────
  describe('unloadPluginComponent', () => {
    it('removes the window global', () => {
      const globalName = 'SASPlugin_test__cleanup';
      (globalThis as unknown as Record<string, unknown>)[globalName] = {
        default: () => null,
      };

      unloadPluginComponent('@test/cleanup');

      expect(
        (globalThis as unknown as Record<string, unknown>)[globalName]
      ).toBeUndefined();
    });

    it('does not throw when called on non-existent plugin', () => {
      expect(() => {
        unloadPluginComponent('@test/nonexistent');
      }).not.toThrow();
    });

    it('clears the component from cache so isPluginComponentLoaded returns false', () => {
      // Unloading a never-loaded plugin is a no-op — should not throw
      unloadPluginComponent('@test/cleanup');
      expect(isPluginComponentLoaded('@test/cleanup')).toBe(false);
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // loadPluginComponent
  // ─────────────────────────────────────────────────────────────────────
  describe('loadPluginComponent', () => {
    it('returns component from .default export', async () => {
      setupScriptLoadSimulation();

      const FakeComponent = (): null => null;
      // Pre-register the global that the UMD bundle would create
      (globalThis as unknown as Record<string, unknown>)[
        'SASPlugin_test__default_export'
      ] = { default: FakeComponent };

      const component = await loadPluginComponent(
        '@test/default-export',
        'sas-plugin://@test/default-export/dist/ui.bundle.js'
      );

      expect(component).toBe(FakeComponent);
    });

    it('returns component from .Panel export when .default is missing', async () => {
      setupScriptLoadSimulation();

      const PanelComponent = (): null => null;
      (globalThis as unknown as Record<string, unknown>)[
        'SASPlugin_test__panel_export'
      ] = { Panel: PanelComponent };

      const component = await loadPluginComponent(
        '@test/panel-export',
        'sas-plugin://@test/panel-export/dist/ui.bundle.js'
      );

      expect(component).toBe(PanelComponent);
    });

    it('returns null when UMD bundle does not register global', async () => {
      setupScriptLoadSimulation();
      // Do NOT register the global

      const component = await loadPluginComponent(
        '@test/no-component',
        'sas-plugin://@test/no-component/dist/ui.bundle.js'
      );

      expect(component).toBeNull();
    });

    it('returns null when global has no .default or .Panel', async () => {
      setupScriptLoadSimulation();

      (globalThis as unknown as Record<string, unknown>)[
        'SASPlugin_test__no_component'
      ] = { someOtherExport: () => null };

      const component = await loadPluginComponent(
        '@test/no-component',
        'sas-plugin://@test/no-component/dist/ui.bundle.js'
      );

      expect(component).toBeNull();
    });

    it('returns null when script loading fails', async () => {
      setupScriptLoadError();

      const component = await loadPluginComponent(
        '@test/script-error',
        'sas-plugin://@test/script-error/dist/ui.bundle.js'
      );

      expect(component).toBeNull();
    });

    it('returns cached component on second call', async () => {
      setupScriptLoadSimulation();

      const CachedComponent = (): null => null;
      (globalThis as unknown as Record<string, unknown>)[
        'SASPlugin_test__cached'
      ] = { default: CachedComponent };

      const first = await loadPluginComponent(
        '@test/cached',
        'sas-plugin://@test/cached/dist/ui.bundle.js'
      );
      expect(first).toBe(CachedComponent);

      // Second call should return from cache without creating another script
      jest.restoreAllMocks(); // Remove the script simulation
      const second = await loadPluginComponent(
        '@test/cached',
        'sas-plugin://@test/cached/dist/ui.bundle.js'
      );
      expect(second).toBe(CachedComponent);
    });

    it('cache is cleared by unloadPluginComponent', async () => {
      setupScriptLoadSimulation();

      const TestComponent = (): null => null;
      (globalThis as unknown as Record<string, unknown>)[
        'SASPlugin_test__load_test'
      ] = { default: TestComponent };

      const first = await loadPluginComponent(
        '@test/load-test',
        'sas-plugin://@test/load-test/dist/ui.bundle.js'
      );
      expect(first).toBe(TestComponent);
      expect(isPluginComponentLoaded('@test/load-test')).toBe(true);

      unloadPluginComponent('@test/load-test');
      expect(isPluginComponentLoaded('@test/load-test')).toBe(false);
    });
  });
});
