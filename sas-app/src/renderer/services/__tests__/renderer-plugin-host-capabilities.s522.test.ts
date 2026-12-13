/**
 * S-522 (SDK 3.26.0): the renderer proxy's host capabilities. isSupported is optimistic until the first snapshot,
 * then exactly the snapshot's `unsupported`; the first read pulls `getHostCapabilities` through invoke and subscribes
 * to 'hostCapabilitiesChanged'; an older revision never replaces a newer one; executeAppTool forwards opts.runId.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockInvoke = jest.fn() as MockFn;
const mockSubscribe = jest.fn() as MockFn;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = { pluginHost: { invoke: mockInvoke, subscribe: mockSubscribe } };

import { RendererPluginHost, asHostCapabilities } from '../renderer-plugin-host';

const PLUGIN = '@signalsandsorcery/drum-generator';
const CORE = { projectKind: 'core', unsupported: ['freezeTrack', 'deckPlay'], reasons: { freezeTrack: 'not yet' }, revision: 3 };

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('RendererPluginHost — SDK 3.26.0 host capabilities', () => {
  let host: RendererPluginHost;
  beforeEach(() => {
    mockInvoke.mockReset();
    mockSubscribe.mockReset();
    mockSubscribe.mockReturnValue(() => undefined);
    host = new RendererPluginHost(PLUGIN);
  });

  it('optimistic until the pull lands, then the snapshot decides', async () => {
    mockInvoke.mockResolvedValue(CORE);
    expect(host.isSupported('freezeTrack')).toBe(true);
    expect(mockInvoke).toHaveBeenCalledWith(PLUGIN, 'getHostCapabilities', [], null);
    expect(mockSubscribe).toHaveBeenCalledWith(PLUGIN, 'hostCapabilitiesChanged', expect.any(Function));
    await flush();
    expect(host.isSupported('freezeTrack')).toBe(false);
    expect(host.isSupported('getSceneList')).toBe(true);
    expect(host.getHostCapabilities()).toEqual(CORE);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('pushed snapshots reach listeners; a stale revision is ignored', async () => {
    mockInvoke.mockResolvedValue(CORE);
    const seen: number[] = [];
    host.onHostCapabilitiesChanged((c) => seen.push(c.revision));
    await flush();
    const relay = mockSubscribe.mock.calls[0][2] as (...args: unknown[]) => void;
    relay({ projectKind: 'legacy', unsupported: [], revision: 2 });
    relay({ projectKind: 'legacy', unsupported: [], revision: 4 });
    relay({ bad: true });
    expect(seen).toEqual([3, 4]);
    expect(host.isSupported('freezeTrack')).toBe(true);
    expect(host.getHostCapabilities().projectKind).toBe('legacy');
  });

  it('before any snapshot getHostCapabilities answers none / nothing unsupported', () => {
    mockInvoke.mockReturnValue(new Promise(() => undefined));
    expect(host.getHostCapabilities()).toEqual({ projectKind: 'none', unsupported: [], revision: 0 });
  });

  it('asHostCapabilities checks the shape', () => {
    expect(asHostCapabilities(CORE)).toEqual(CORE);
    expect(asHostCapabilities({ projectKind: 'x', unsupported: [], revision: 1 })).toBeNull();
    expect(asHostCapabilities({ projectKind: 'core', unsupported: [1], revision: 1 })).toBeNull();
    expect(asHostCapabilities(null)).toBeNull();
  });

  it('executeAppTool forwards opts.runId unchanged', async () => {
    mockInvoke.mockResolvedValue({ success: true });
    await host.executeAppTool('scene_get_all', {}, { provenance: 'agent', runId: 'turn-1' });
    expect(mockInvoke).toHaveBeenCalledWith(PLUGIN, 'executeAppTool', ['scene_get_all', {}, { provenance: 'agent', runId: 'turn-1' }], null);
  });
});
