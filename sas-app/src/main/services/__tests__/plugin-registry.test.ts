/**
 * Tests for PluginRegistry
 *
 * Verifies:
 * - Singleton pattern
 * - register / activate / deactivate lifecycle
 * - Enable/disable
 * - Sort ordering
 * - Scene change notifications
 * - Deactivation timeout enforcement
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { PluginRegistry } from '../plugin-registry';
import type {
  GeneratorPlugin,
  PluginManifest,
  PluginHost,
} from '../../../shared/types/plugin-sdk.types';

/** Create a minimal mock plugin */
function makePlugin(
  id: string,
  overrides?: Partial<GeneratorPlugin>
): GeneratorPlugin {
  return {
    id,
    displayName: `Plugin ${id}`,
    version: '1.0.0',
    description: `Test plugin ${id}`,
    generatorType: 'midi',
    activate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deactivate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    getUIComponent: jest.fn().mockReturnValue(() => null) as GeneratorPlugin['getUIComponent'],
    getSettingsSchema: jest.fn().mockReturnValue(null) as GeneratorPlugin['getSettingsSchema'],
    ...overrides,
  };
}

/** Create a minimal manifest */
function makeManifest(id: string): PluginManifest {
  return {
    id,
    displayName: `Plugin ${id}`,
    version: '1.0.0',
    description: `Test manifest ${id}`,
    generatorType: 'midi',
    main: 'index.js',
  };
}

/** Create a minimal mock host */
function makeHost(): PluginHost {
  return {} as PluginHost;
}

describe('PluginRegistry', () => {
  let registry: PluginRegistry;

  beforeEach(() => {
    registry = PluginRegistry.getInstance();
    registry.clear();
  });

  // --- Singleton ---

  it('getInstance() returns the same instance', () => {
    const a = PluginRegistry.getInstance();
    const b = PluginRegistry.getInstance();
    expect(a).toBe(b);
  });

  // --- Register ---

  it('register() adds a plugin and has() returns true', () => {
    const plugin = makePlugin('test-plugin');
    registry.register(plugin, makeManifest('test-plugin'));
    expect(registry.has('test-plugin')).toBe(true);
    expect(registry.has('nonexistent')).toBe(false);
  });

  it('register() sets status to pending', () => {
    const plugin = makePlugin('test-plugin');
    registry.register(plugin, makeManifest('test-plugin'));
    expect(registry.getStatus('test-plugin')).toBe('pending');
  });

  it('register() on duplicate ID overwrites', () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const plugin1 = makePlugin('dup');
    const plugin2 = makePlugin('dup');
    registry.register(plugin1, makeManifest('dup'));
    registry.register(plugin2, makeManifest('dup'));

    expect(registry.size).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Overwriting'));
    warnSpy.mockRestore();
  });

  // --- Activate ---

  it('activate() calls plugin.activate() and sets status to active', async () => {
    const plugin = makePlugin('act-test');
    registry.register(plugin, makeManifest('act-test'));

    await registry.activate('act-test', makeHost());

    expect(plugin.activate).toHaveBeenCalled();
    expect(registry.getStatus('act-test')).toBe('active');
  });

  it('activate() sets status to failed if plugin.activate() throws', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const plugin = makePlugin('fail-test', {
      activate: jest.fn<() => Promise<void>>().mockRejectedValue(new Error('boom')),
    });
    registry.register(plugin, makeManifest('fail-test'));

    await registry.activate('fail-test', makeHost());

    expect(registry.getStatus('fail-test')).toBe('failed');
    const reg = registry.get('fail-test');
    expect(reg?.error).toBe('boom');

    errorSpy.mockRestore();
  });

  it('activate() skips disabled plugins', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('disabled');
    registry.register(plugin, makeManifest('disabled'), { enabled: false });

    await registry.activate('disabled', makeHost());

    expect(plugin.activate).not.toHaveBeenCalled();
    expect(registry.getStatus('disabled')).toBe('disabled');

    logSpy.mockRestore();
  });

  it('activate() throws for unregistered plugin', async () => {
    await expect(registry.activate('unknown', makeHost())).rejects.toThrow(
      'Plugin not registered: unknown'
    );
  });

  // --- Deactivate ---

  it('deactivate() calls plugin.deactivate() and sets status to disabled', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('deact-test');
    registry.register(plugin, makeManifest('deact-test'));
    await registry.activate('deact-test', makeHost());

    await registry.deactivate('deact-test');

    expect(plugin.deactivate).toHaveBeenCalled();
    expect(registry.getStatus('deact-test')).toBe('disabled');

    logSpy.mockRestore();
  });

  it('deactivate() handles timeout gracefully', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    // Plugin that never resolves deactivate
    const plugin = makePlugin('slow-deact', {
      deactivate: jest.fn<() => Promise<void>>().mockImplementation(
        () => new Promise(() => {}) // never resolves
      ),
    });
    registry.register(plugin, makeManifest('slow-deact'));
    await registry.activate('slow-deact', makeHost());

    // Should not hang — timeout triggers
    await registry.deactivate('slow-deact');

    expect(registry.getStatus('slow-deact')).toBe('disabled');

    warnSpy.mockRestore();
    logSpy.mockRestore();
  }, 10000); // Extended timeout for deactivate

  // --- Enable/Disable ---

  it('setEnabled(false) deactivates an active plugin', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('toggle');
    registry.register(plugin, makeManifest('toggle'));
    await registry.activate('toggle', makeHost());

    await registry.setEnabled('toggle', false);

    expect(plugin.deactivate).toHaveBeenCalled();
    expect(registry.getStatus('toggle')).toBe('disabled');
    const reg = registry.get('toggle');
    expect(reg?.enabled).toBe(false);

    logSpy.mockRestore();
  });

  it('setEnabled(true) sets status to pending', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('re-enable');
    registry.register(plugin, makeManifest('re-enable'), { enabled: false });

    await registry.setEnabled('re-enable', true);

    expect(registry.getStatus('re-enable')).toBe('pending');
    const reg = registry.get('re-enable');
    expect(reg?.enabled).toBe(true);

    logSpy.mockRestore();
  });

  // --- Ordering ---

  it('getActivePlugins() returns plugins sorted by sortOrder', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const p1 = makePlugin('z-last');
    const p2 = makePlugin('a-first');
    const p3 = makePlugin('m-middle');

    registry.register(p1, makeManifest('z-last'), { sortOrder: 2 });
    registry.register(p2, makeManifest('a-first'), { sortOrder: 0 });
    registry.register(p3, makeManifest('m-middle'), { sortOrder: 1 });

    await registry.activate('z-last', makeHost());
    await registry.activate('a-first', makeHost());
    await registry.activate('m-middle', makeHost());

    const active = registry.getActivePlugins();
    expect(active.map((r) => r.plugin.id)).toEqual(['a-first', 'm-middle', 'z-last']);

    logSpy.mockRestore();
  });

  it('setSortOrder() updates the order', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const p1 = makePlugin('one');
    const p2 = makePlugin('two');

    registry.register(p1, makeManifest('one'), { sortOrder: 0 });
    registry.register(p2, makeManifest('two'), { sortOrder: 1 });

    await registry.activate('one', makeHost());
    await registry.activate('two', makeHost());

    // Swap order
    registry.setSortOrder('one', 1);
    registry.setSortOrder('two', 0);

    const active = registry.getActivePlugins();
    expect(active.map((r) => r.plugin.id)).toEqual(['two', 'one']);

    logSpy.mockRestore();
  });

  // --- Scene Notifications ---

  it('notifySceneChanged() calls onSceneChanged on active plugins', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const onSceneChanged = jest.fn<(sceneId: string | null) => Promise<void>>().mockResolvedValue(undefined);
    const plugin = makePlugin('scene-listener', { onSceneChanged });

    registry.register(plugin, makeManifest('scene-listener'));
    await registry.activate('scene-listener', makeHost());

    await registry.notifySceneChanged('scene-1');

    expect(onSceneChanged).toHaveBeenCalledWith('scene-1');

    logSpy.mockRestore();
  });

  it('notifySceneChanged() handles errors in plugins gracefully', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const plugin = makePlugin('bad-listener', {
      onSceneChanged: jest.fn<(sceneId: string | null) => Promise<void>>().mockRejectedValue(new Error('oops')),
    });

    registry.register(plugin, makeManifest('bad-listener'));
    await registry.activate('bad-listener', makeHost());

    // Should not throw
    await registry.notifySceneChanged('scene-2');

    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  // --- Queries ---

  it('getEnabledPlugins() returns enabled plugins', () => {
    const p1 = makePlugin('enabled-1');
    const p2 = makePlugin('disabled-1');

    registry.register(p1, makeManifest('enabled-1'), { enabled: true });
    registry.register(p2, makeManifest('disabled-1'), { enabled: false });

    const enabled = registry.getEnabledPlugins();
    expect(enabled).toHaveLength(1);
    expect(enabled[0].plugin.id).toBe('enabled-1');
  });

  it('getAllPlugins() returns all registered plugins', () => {
    const p1 = makePlugin('all-1');
    const p2 = makePlugin('all-2');

    registry.register(p1, makeManifest('all-1'));
    registry.register(p2, makeManifest('all-2'));

    expect(registry.getAllPlugins()).toHaveLength(2);
  });

  // --- Clear ---

  it('clear() removes all plugins', () => {
    registry.register(makePlugin('a'), makeManifest('a'));
    registry.register(makePlugin('b'), makeManifest('b'));
    expect(registry.size).toBe(2);

    registry.clear();

    expect(registry.size).toBe(0);
    expect(registry.has('a')).toBe(false);
  });

  // --- DeactivateAll ---

  it('deactivateAll() deactivates all active plugins', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const p1 = makePlugin('d1');
    const p2 = makePlugin('d2');

    registry.register(p1, makeManifest('d1'));
    registry.register(p2, makeManifest('d2'));

    await registry.activate('d1', makeHost());
    await registry.activate('d2', makeHost());

    await registry.deactivateAll();

    expect(registry.getActivePlugins()).toHaveLength(0);
    expect(p1.deactivate).toHaveBeenCalled();
    expect(p2.deactivate).toHaveBeenCalled();

    logSpy.mockRestore();
  });
});
