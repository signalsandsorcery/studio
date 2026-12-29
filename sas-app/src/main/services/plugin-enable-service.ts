/**
 * S-600 (D-475, tool = button): turning a panel plugin on or off, as Settings → Plugins does it. ONE body for the
 * `plugin:setEnabled` IPC and the `plugin_enable` / `plugin_disable` tools: the registry's flag, the persisted choice
 * (machine state in `plugins`, never project truth, so it runs before any project is open and on every engine), and
 * on enable the activation with a fresh PluginHost (a registration left `pending` has no host, and its panel's every
 * `pluginHost:*` call answers "No active PluginHost"). The one write is `setPersistedEnabled`
 * (plugin-enabled-store.ts): the app's settings store, keyed by plugin id with no project column (the legacy music DB
 * that held it is retired, D-672); nothing in a project (a v1 project's rows or a new-engine document) is touched
 * (D-452). The caller emits `plugin:enabled` / `plugin:disabled` (the IPC
 * with the user's provenance, the tools through their result's events).
 */

import { PluginRegistry } from './plugin-registry';
import { PluginHostImpl } from './plugin-host-impl';
import { setPersistedEnabled } from './plugin-enabled-store';

/** Throws when the plugin is not registered or its activation fails (the choice is persisted before activating). */
export async function applyPluginEnabled(pluginId: string, enabled: boolean): Promise<void> {
  const registry = PluginRegistry.getInstance();
  await registry.setEnabled(pluginId, enabled);

  // Persist the user's choice so it survives restarts, BEFORE activating so the row exists even if activation fails
  // (a failed activation still counts as "the user chose to enable this plugin").
  const reg = registry.get(pluginId);
  if (reg) setPersistedEnabled(pluginId, enabled);

  if (!enabled && pluginId === '@signalsandsorcery/recorder') {
    try {
      const { METRONOME_SETTING_KEY, setMetronome } = await import('./metronome');
      const { DomainEventBus } = await import('./domain-event-bus');
      const { makeDomainEvent } = await import('../../shared/types/domain-events');
      await setMetronome(false);
      DomainEventBus.getInstance().emit(makeDomainEvent('settings:changed', { key: METRONOME_SETTING_KEY }));
    } catch {
      // Engine offline or does not support metronome — disabling the panel plugin still succeeds.
    }
  }

  if (enabled && reg && reg.status === 'pending') {
    const host = new PluginHostImpl(pluginId, {
      // Meter gate (SDK 2.50.0): undeclared = 4/4-only.
      supportedTimeSignatures: reg.manifest.supportedTimeSignatures,
    });
    if (reg.manifest.capabilities) {
      host._setCapabilities(reg.manifest.capabilities as { network?: { allowedHosts?: string[] }; fileDialog?: boolean });
    }
    await registry.activate(pluginId, host);
  }
}
