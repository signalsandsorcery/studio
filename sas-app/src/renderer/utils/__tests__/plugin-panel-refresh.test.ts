/**
 * The workstation re-reads its panels when one is enabled, disabled, reordered, installed or removed (from Settings,
 * an agent tool, the CLI or MCP), not only at mount.
 */
import { describe, it, expect, jest } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { PLUGIN_PANEL_EVENTS, subscribePluginPanelRefresh } from '../plugin-panel-refresh';

describe('plugin panel refresh', () => {
  it('subscribes the refresh to every panel-list event and unsubscribes them all', () => {
    const subs = new Map<string, () => void>();
    const offs: string[] = [];
    const events = {
      onDomainEvent: (type: string, cb: () => void): (() => void) => {
        subs.set(type, cb);
        return () => offs.push(type);
      },
    };
    const refresh = jest.fn();
    const off = subscribePluginPanelRefresh(events, refresh);
    expect([...subs.keys()]).toEqual([...PLUGIN_PANEL_EVENTS]);
    expect(PLUGIN_PANEL_EVENTS).toEqual(expect.arrayContaining(['plugin:enabled', 'plugin:disabled', 'panel:order-changed']));
    subs.get('plugin:enabled')!();
    subs.get('panel:order-changed')!();
    expect(refresh).toHaveBeenCalledTimes(2);
    off();
    expect(offs).toEqual([...PLUGIN_PANEL_EVENTS]);
  });

  it('without the bridge (tests, a bare window) it is a no-op', () => {
    expect(() => subscribePluginPanelRefresh(undefined, jest.fn())()).not.toThrow();
  });
});

describe('the workstation uses it', () => {
  it('its built-in panel read also runs on every panel-list event', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'components', 'LoopWorkstation.tsx'), 'utf8');
    const read = src.indexOf('window.electronAPI.pluginManager.list()');
    const sub = src.indexOf('subscribePluginPanelRefresh(windowDomainEvents()');
    expect(read).toBeGreaterThan(-1);
    expect(sub).toBeGreaterThan(read);
    expect(sub - read).toBeLessThan(2000); // in the same effect as the read
  });
});
