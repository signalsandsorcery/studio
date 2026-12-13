/**
 * PluginScanCache — wrong-architecture ("unsupported") plugin surfacing.
 *
 * 2026-08-31 Vital crash: an Intel-only plugin on an arm64 host was invisible
 * as a VST3 (dlopen fails, bundle scans to nothing) yet "loaded" as an
 * AudioUnit — macOS hosted it out-of-process under Rosetta and the engine
 * SIGTRAPed the moment its editor state was polled (macOS 26 HIServices
 * trap). The engine now EXCLUDES wrong-arch plugins from scan results and
 * reports them via plugin.getUnsupported; the cache mirrors that list and
 * toasts each newly seen exclusion once per session with the actual remedy.
 */

import type {
  BridgeResult,
  PluginDescriptor,
  UnsupportedPluginDescriptor,
} from '../../../audio-engine/bridge-interface';

const mockScanPlugins = jest.fn<Promise<BridgeResult<PluginDescriptor[]>>, [unknown?]>();
const mockGetUnsupportedPlugins = jest.fn<Promise<BridgeResult<UnsupportedPluginDescriptor[]>>, []>();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async (): Promise<{
    scanPlugins: typeof mockScanPlugins;
    getUnsupportedPlugins: typeof mockGetUnsupportedPlugins;
  }> => ({
    scanPlugins: mockScanPlugins,
    getUnsupportedPlugins: mockGetUnsupportedPlugins,
  }),
}));

const mockToastWarning = jest.fn<void, [string, string?, number?]>();
jest.mock('../../toast-helper', () => ({
  toast: {
    warning: (title: string, message?: string, duration?: number): void =>
      mockToastWarning(title, message, duration),
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
  showToast: jest.fn(),
}));

// S-880 P10b: the core is the only engine. Its first plugin scan of a start has settled here, so a read from this
// cache asks the core (plugin.scan, then plugin.getUnsupported from the scan record) instead of being served the
// empty pre-scan list (S-555 r2).
jest.mock('../core-first-scan', () => ({
  ...jest.requireActual<Record<string, unknown>>('../core-first-scan'),
  coreFirstScanPhase: () => 'settled',
  coreFirstScanInFlight: () => null,
}));

import { PluginScanCacheServiceImpl } from '../plugin-scan-cache';

const VITAL_UNSUPPORTED: UnsupportedPluginDescriptor = {
  name: 'Vital',
  manufacturer: 'Vital Audio',
  format: 'AudioUnit',
  pluginId: 'AudioUnit-Vital-cd212fca-63656d71',
  path: '/Library/Audio/Plug-Ins/Components/Vital.component',
  archesFound: 'x86_64',
  reason:
    'built for x86_64 only, but this app runs as arm64. Install a native arm64 (or Universal) build of the plugin.',
};

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockScanPlugins.mockReset();
  mockGetUnsupportedPlugins.mockReset();
  mockToastWarning.mockReset();
  mockScanPlugins.mockResolvedValue({ ok: true, data: [] });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('PluginScanCache unsupported-plugin surfacing', () => {
  it('mirrors the engine exclusion list and toasts the remedy once', async () => {
    mockGetUnsupportedPlugins.mockResolvedValue({ ok: true, data: [VITAL_UNSUPPORTED] });
    const cache = new PluginScanCacheServiceImpl();

    const unsupported = await cache.getUnsupportedPlugins();
    expect(unsupported).toHaveLength(1);
    expect(unsupported[0].name).toBe('Vital');
    expect(mockToastWarning).toHaveBeenCalledTimes(1);
    const [title, message] = mockToastWarning.mock.calls[0];
    expect(title).toContain('Vital');
    expect(message).toContain('arm64');
  });

  it('does not re-toast the same exclusion on a later refresh', async () => {
    mockGetUnsupportedPlugins.mockResolvedValue({ ok: true, data: [VITAL_UNSUPPORTED] });
    const cache = new PluginScanCacheServiceImpl();
    await cache.getUnsupportedPlugins();
    expect(mockToastWarning).toHaveBeenCalledTimes(1);

    await cache.refresh();
    await cache.getUnsupportedPlugins();
    expect(mockToastWarning).toHaveBeenCalledTimes(1); // still exactly once
  });

  it('one toast per plugin NAME even when several formats are excluded', async () => {
    mockGetUnsupportedPlugins.mockResolvedValue({
      ok: true,
      data: [
        VITAL_UNSUPPORTED,
        {
          ...VITAL_UNSUPPORTED,
          format: 'VST3',
          path: '/Library/Audio/Plug-Ins/VST3/Vital.vst3',
        },
      ],
    });
    const cache = new PluginScanCacheServiceImpl();
    const unsupported = await cache.getUnsupportedPlugins();
    expect(unsupported).toHaveLength(2); // the list keeps both formats
    expect(mockToastWarning).toHaveBeenCalledTimes(1); // the user is told once
  });

  it('an engine without plugin.getUnsupported (older binary) degrades to empty', async () => {
    mockGetUnsupportedPlugins.mockResolvedValue({ ok: false, error: 'Method not found' });
    const cache = new PluginScanCacheServiceImpl();
    expect(await cache.getUnsupportedPlugins()).toHaveLength(0);
    expect(mockToastWarning).not.toHaveBeenCalled();
  });
});
