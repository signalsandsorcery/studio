/**
 * The workstation's panel list re-reads which built-in panels are enabled, and their order, when they change, from
 * wherever they change: Settings → Plugins, the plugin_enable / plugin_disable / panel_reorder tools, the CLI or MCP
 * (all emit these domain events). It read them once at mount, so a panel an agent enabled appeared only after a
 * reload.
 */
import type { DomainEventsBridge } from './core-document-reload';

export const PLUGIN_PANEL_EVENTS: readonly string[] = ['plugin:enabled', 'plugin:disabled', 'panel:order-changed', 'plugin:installed', 'plugin:removed'];

/** Subscribe `refresh` to every panel-list change; returns the unsubscribe (a no-op when the bridge is absent). */
export function subscribePluginPanelRefresh(events: DomainEventsBridge | undefined, refresh: () => void): () => void {
  const offs = PLUGIN_PANEL_EVENTS.map((type) => events?.onDomainEvent?.(type, refresh)).filter(
    (off): off is () => void => typeof off === 'function'
  );
  return (): void => {
    for (const off of offs) off();
  };
}
