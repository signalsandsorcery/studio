/**
 * @jest-environment node
 *
 * S-395 (SDK 3.23.0) on PluginHostImpl: the two new host methods as composed.
 * - fetchUrlText: the manifest gate (`capabilities.urlText`) resolves `capability-denied` and never reaches the fetch;
 *   with it, the service gets the plugin id, a `SignalsAndSorcery/<version>` user agent and a consent function that
 *   asks PluginWebConsent with the plugin's display name and purpose; the method never rejects.
 * - getArrangementOutline: the host's OWN bound project (none → null), read from the DB only.
 * The fetch service and the outline loader are mocked here (their own suites test them); nothing touches the network.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-plugin-urltext-'));
const mockFetchUrlText = jest.fn() as MockFn;
const mockLoadOutline = jest.fn() as MockFn;

jest.mock('../url-text/fetch-url-text', () => ({
  ...jest.requireActual<typeof import('../url-text/fetch-url-text')>('../url-text/fetch-url-text'),
  fetchUrlText: (...args: unknown[]) => mockFetchUrlText(...args),
}));
jest.mock('../arranger/arrangement-outline', () => ({
  loadArrangementOutline: (...args: unknown[]) => mockLoadOutline(...args),
}));
jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths'),
  getConsistentUserDataPath: jest.fn(() => mockTmpRoot),
}));
jest.mock('electron', () => ({
  app: { getVersion: jest.fn(() => '5.2.0') },
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
  BrowserWindow: { getAllWindows: jest.fn().mockReturnValue([]) },
  dialog: {},
  shell: { openExternal: jest.fn(), openPath: jest.fn() },
}));
jest.mock('uuid', () => ({ v4: jest.fn().mockReturnValue('test-uuid') }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => undefined),
}));
jest.mock('../plugin-preset-service', () => ({ PluginPresetService: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: jest.fn().mockReturnValue(false) }) },
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PluginWebConsent } from '../url-text/plugin-web-consent';
import type { UrlTextConsentAsk, UrlTextFetchDeps } from '../url-text/fetch-url-text';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN_ID = '@signalsandsorcery/synthv-generator';

describe('PluginHostImpl.fetchUrlText (S-395)', () => {
  beforeEach(() => {
    mockFetchUrlText.mockReset();
  });

  it('without capabilities.urlText → capability-denied, resolved, the fetch never runs', async () => {
    const host = new PluginHostImpl(PLUGIN_ID);
    host._setCapabilities({ network: { allowedHosts: ['example.com'] } });
    const r = await host.fetchUrlText({ url: 'https://example.com/', purpose: 'p' });
    expect(r).toMatchObject({ ok: false, reason: 'capability-denied' });
    expect(mockFetchUrlText).not.toHaveBeenCalled();
    const truthy = new PluginHostImpl(PLUGIN_ID);
    truthy._setCapabilities({ urlText: 'yes' as unknown as boolean }); // only `true` counts
    expect((await truthy.fetchUrlText({ url: 'https://example.com/', purpose: 'p' })).reason).toBe('capability-denied');
  });

  it('with it: the service gets the plugin id, the app user agent and a consent that asks with the display name + purpose', async () => {
    const decide = jest.spyOn(PluginWebConsent.getInstance(), 'decide').mockResolvedValue(true);
    mockFetchUrlText.mockImplementation(async (_req: unknown, deps: UrlTextFetchDeps) => {
      const url = new URL('https://example.com/lore');
      const ask: UrlTextConsentAsk = { origin: url.origin, hostname: url.hostname, url, insecure: false };
      const allowed = await deps.consent(ask);
      return { ok: allowed, text: 'lore', status: 200 };
    });
    const host = new PluginHostImpl(PLUGIN_ID);
    host._setCapabilities({ urlText: true });
    const req = { url: 'https://example.com/lore', purpose: 'Use this page as the lyric context' };
    const r = await host.fetchUrlText(req);
    expect(r).toEqual({ ok: true, text: 'lore', status: 200 });
    const [passedReq, deps] = mockFetchUrlText.mock.calls[0] as [unknown, UrlTextFetchDeps];
    expect(passedReq).toBe(req);
    expect(deps.pluginId).toBe(PLUGIN_ID);
    expect(deps.userAgent).toBe('SignalsAndSorcery/5.2.0');
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: PLUGIN_ID, displayName: PLUGIN_ID, purpose: 'Use this page as the lyric context', origin: 'https://example.com', hostname: 'example.com', insecure: false })
    );
    decide.mockRestore();
  });

  it('never rejects: a service that throws resolves as network', async () => {
    mockFetchUrlText.mockRejectedValue(new Error('kaboom'));
    const host = new PluginHostImpl(PLUGIN_ID);
    host._setCapabilities({ urlText: true });
    await expect(host.fetchUrlText({ url: 'https://example.com/', purpose: 'p' })).resolves.toMatchObject({ ok: false, reason: 'network', detail: 'kaboom' });
  });
});

describe('PluginHostImpl.getArrangementOutline (S-395)', () => {
  beforeEach(() => {
    mockLoadOutline.mockReset();
  });

  it('no bound project → null, without touching the DB', async () => {
    const host = new PluginHostImpl(PLUGIN_ID);
    expect(await host.getArrangementOutline()).toBeNull();
    expect(mockLoadOutline).not.toHaveBeenCalled();
  });

});
