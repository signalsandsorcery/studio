/**
 * PluginBusyToastListener — plugin-editor message-thread isolation (Tier 2).
 *
 * Renders nothing. Listens for the engine's `pluginBusy` event, emitted when a
 * time-sensitive mutation (Play, mute, scene switch…) was rejected FAST because
 * a third-party plugin editor has the engine's message thread wedged loading a
 * preset (errorCode ENGINE_BUSY_PLUGIN_LOADING — see StallPolicy.h on the
 * engine side, and EngineClientCore.notifyPluginBusy on the app side).
 *
 * Without a signal the user's click reads as a silent no-op; this names the
 * cause and tells them it's transient. The engine core already throttles the
 * emit (one per few seconds), so this just forwards each event to a short toast.
 */
import { useEffect } from 'react';
import { useToast } from '../contexts/ToastContext';

interface PluginBusyEngineApi {
  onPluginBusy?: (
    cb: (data: { method?: string; messageThreadStallMs?: number | null }) => void
  ) => () => void;
}

export function PluginBusyToastListener(): null {
  const { showToast } = useToast();

  useEffect(() => {
    const engineApi = (window.electronAPI as { engine?: PluginBusyEngineApi } | undefined)?.engine;
    if (!engineApi?.onPluginBusy) {
      return;
    }

    const unsubscribe = engineApi.onPluginBusy(() => {
      showToast({
        type: 'info',
        title: 'A plugin is loading',
        message: 'The plugin editor is busy — try that again in a moment.',
        duration: 3000,
      });
    });

    return unsubscribe;
  }, [showToast]);

  return null;
}
