/**
 * @jest-environment node
 *
 * S-395 / #589: PluginConsentStore keeps the user's "allow always" answers (keyed plugin, class, target; app-wide) in
 * the settings store (pluginConsents), so they survive a restart: they lived in the legacy DB's plugin_consents table,
 * which is retired (D-672), so every grant had silently become session-only. Where the settings store cannot hold a
 * grant it still holds for this session, never an error.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { PluginConsentStore, PLUGIN_CONSENTS_KEY } from '../plugin-consent-store';

const A = '@signalsandsorcery/synthv-generator';
const B = '@signalsandsorcery/chat-plugin';

let data: Record<string, unknown>;
const settings = { get: (k: string): unknown => data[k], set: (k: string, v: unknown): void => { data[k] = v; } };

describe('PluginConsentStore over the settings store', () => {
  beforeEach(() => {
    data = {};
  });

  it('allow → isAllowed, persisted, and seen by a NEW store over the same settings (a restart)', () => {
    const store = new PluginConsentStore(() => settings);
    expect(store.isPersistent()).toBe(true);
    expect(store.isAllowed(A, 'web', 'https://example.com')).toBe(false);
    const rec = store.allow(A, 'web', 'https://example.com');
    expect(rec).toMatchObject({ pluginId: A, consentClass: 'web', target: 'https://example.com', decision: 'allow', persisted: true });
    expect(new PluginConsentStore(() => settings).isAllowed(A, 'web', 'https://example.com')).toBe(true);
    expect(data[PLUGIN_CONSENTS_KEY]).toEqual([{ pluginId: A, consentClass: 'web', target: 'https://example.com', decidedAt: rec.decidedAt }]);
  });

  it('keyed per plugin, class and target', () => {
    const store = new PluginConsentStore(() => settings);
    store.allow(A, 'web', 'https://example.com');
    expect(store.isAllowed(B, 'web', 'https://example.com')).toBe(false);
    expect(store.isAllowed(A, 'web', 'https://other.example')).toBe(false);
    expect(store.isAllowed(A, 'web', 'http://example.com')).toBe(false);
    expect(store.isAllowed(A, 'download', 'https://example.com')).toBe(false);
  });

  it('allow twice is one grant (upsert)', () => {
    const store = new PluginConsentStore(() => settings);
    store.allow(A, 'web', 'https://example.com');
    store.allow(A, 'web', 'https://example.com');
    expect((data[PLUGIN_CONSENTS_KEY] as unknown[]).length).toBe(1);
  });

  it('list (all, per plugin) and remove: what Settings → "Sites this panel can read" needs', () => {
    const store = new PluginConsentStore(() => settings);
    store.allow(A, 'web', 'https://b.example');
    store.allow(A, 'web', 'https://a.example');
    store.allow(B, 'web', 'https://a.example');
    expect(store.list({ pluginId: A }).map((r) => r.target)).toEqual(['https://a.example', 'https://b.example']);
    expect(store.list().map((r) => `${r.pluginId} ${r.target}`)).toEqual([
      `${B} https://a.example`,
      `${A} https://a.example`,
      `${A} https://b.example`,
    ]);
    expect(store.remove(A, 'web', 'https://a.example')).toBe(true);
    expect(store.remove(A, 'web', 'https://a.example')).toBe(false);
    expect(store.isAllowed(A, 'web', 'https://a.example')).toBe(false);
    expect(store.isAllowed(B, 'web', 'https://a.example')).toBe(true);
    expect(new PluginConsentStore(() => settings).isAllowed(A, 'web', 'https://a.example')).toBe(false); // removed for good
  });

  it('stored entries that are not grants are ignored', () => {
    data[PLUGIN_CONSENTS_KEY] = [{ pluginId: A }, 'x', null, { pluginId: A, consentClass: 'nope', target: 't', decidedAt: 'd' }];
    const store = new PluginConsentStore(() => settings);
    expect(store.list()).toEqual([]);
    expect(store.isAllowed(A, 'web', 't')).toBe(false);
  });
});

describe('PluginConsentStore where the settings store cannot hold a grant', () => {
  it('no store, a getter that throws, or a write that fails: "allow always" holds for this session only', () => {
    const failing = { get: (): unknown => [], set: (): void => { throw new Error('disk full'); } };
    for (const get of [(): null => null, (): never => { throw new Error('not initialised'); }, (): typeof failing => failing]) {
      const store = new PluginConsentStore(get);
      expect(store.allow(A, 'web', 'https://example.com').persisted).toBe(false);
      expect(store.isAllowed(A, 'web', 'https://example.com')).toBe(true);
      expect(store.list()).toEqual([expect.objectContaining({ pluginId: A, persisted: false })]);
      expect(new PluginConsentStore(get).isAllowed(A, 'web', 'https://example.com')).toBe(false);
      expect(store.remove(A, 'web', 'https://example.com')).toBe(true);
    }
  });
});
