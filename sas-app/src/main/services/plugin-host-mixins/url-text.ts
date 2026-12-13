import type { UrlTextRequest, UrlTextResult } from '../../../shared/types/plugin-sdk.types';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { fetchUrlText, type UrlTextConsentAsk } from '../url-text/fetch-url-text';
import { PluginWebConsent } from '../url-text/plugin-web-consent';
import { PluginRegistry } from '../plugin-registry';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/** `SignalsAndSorcery/<app version>` — the only identifying header a link fetch sends. */
export function urlTextUserAgent(): string {
  let version = '0.0.0';
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as typeof import('electron');
    const v = electron.app?.getVersion?.();
    if (typeof v === 'string' && v !== '') version = v;
  } catch {
    /* outside Electron (tests): the placeholder version */
  }
  return `SignalsAndSorcery/${version}`;
}

function displayNameOf(pluginId: string): string {
  try {
    const name = PluginRegistry.getInstance().get(pluginId)?.manifest.displayName;
    return typeof name === 'string' && name.trim() !== '' ? name.trim() : pluginId;
  } catch {
    return pluginId;
  }
}

/**
 * `fetchUrlText` (SDK 3.23.0): text from a link the user pasted. This mixin only gates and adapts: the manifest's
 * `capabilities.urlText` (else `capability-denied`, resolved, never thrown — plugins treat the method as resolve-only,
 * like `automateExternalApp`), then `url-text/fetch-url-text.ts` does the fetch with `PluginWebConsent` asking the
 * user per plugin and origin. It reads no per-call host state (only the manifest capabilities and the plugin id), so
 * `ipc-plugin-host.ts` runs it UNLOCKED: a consent prompt plus a 20 s fetch never holds the plugin's call queue.
 */
export function UrlTextMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {
    async fetchUrlText(request: UrlTextRequest): Promise<UrlTextResult> {
      if (this.capabilities.urlText !== true) {
        return {
          ok: false,
          reason: 'capability-denied',
          detail: `Plugin "${this.pluginId}" may not read links: declare capabilities.urlText in its manifest.`,
        };
      }
      const pluginId = this.pluginId;
      const displayName = displayNameOf(pluginId);
      const purpose = typeof request?.purpose === 'string' ? request.purpose : '';
      try {
        return await fetchUrlText(request, {
          pluginId,
          userAgent: urlTextUserAgent(),
          consent: (ask: UrlTextConsentAsk): Promise<boolean> =>
            PluginWebConsent.getInstance().decide({
              pluginId,
              displayName,
              purpose,
              origin: ask.origin,
              hostname: ask.hostname,
              url: ask.url,
              insecure: ask.insecure,
            }),
        });
      } catch (err: unknown) {
        // fetchUrlText never rejects; this keeps the method resolve-only whatever happens.
        return { ok: false, reason: 'network', detail: err instanceof Error ? err.message : String(err) };
      }
    }
  };
}
