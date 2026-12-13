/**
 * @jest-environment node
 *
 * P4a (S-871): Settings → Troubleshooting's track-sync scan on a project made with the new engine. The binding is
 * released there, so the legacy scan would find nothing and report "all healthy"; the IPC answers "not applicable on
 * the new engine" instead, and neither the scan nor the surface runs. With no core project open nothing changes.
 */
type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: (): unknown[] => [], fromWebContents: (): null => null },
  app: { getPath: (): string => '/nonexistent-test-userdata', on: jest.fn(), once: jest.fn() },
}));
jest.mock('../../config-store', () => ({ store: { get: (): undefined => undefined, set: jest.fn() } }));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: (): { id: string } => ({ id: 'p1' }) },
}));
const mockScan = jest.fn(async () => ({ ghosts: [], dbOrphans: [], healthyCount: 0 }));
const mockSurface = jest.fn(async () => ({ surfaced: true, trackId: 't1' }));
jest.mock('../../services/track-reconciliation-service', () => ({
  scanTrackSync: () => mockScan(),
  surfaceGhostTrack: () => mockSurface(),
  startAutoHeal: jest.fn(),
  stopAutoHeal: jest.fn(),
  resetOrphanAges: jest.fn(),
  setAutoHealEnabled: jest.fn(),
  isAutoHealEnabled: (): boolean => false,
  setAutoHealedListener: jest.fn(),
  setRowsOrphanedListener: jest.fn(),
  runAutoHealTick: jest.fn(),
}));
let mockCoreOpen = false;
jest.mock('../../services/core-project-state', () => ({ isCoreProjectOpen: (): boolean => mockCoreOpen }));

import type { BrowserWindow } from 'electron';
import { registerReconcileHandlers, RECONCILE_NOT_APPLICABLE } from '../reconcile';

const win = { isDestroyed: (): boolean => false, webContents: { send: jest.fn() } } as unknown as BrowserWindow;

beforeAll(() => registerReconcileHandlers(win));
beforeEach(() => {
  jest.clearAllMocks();
  mockCoreOpen = false;
});

const call = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const h = handlers.get(channel);
  if (!h) throw new Error(`no handler for ${channel}`);
  return h({ sender: {} }, ...args);
};

describe('P4a: reconcile:* on a new-engine project', () => {
  it('reconcile:scan answers "not applicable on the new engine", never a false healthy report', async () => {
    mockCoreOpen = true;
    const r = (await call('reconcile:scan')) as Record<string, unknown>;
    expect(r).toEqual({ success: false, notApplicable: true, error: RECONCILE_NOT_APPLICABLE });
    expect(String(r.error)).toMatch(/^Not applicable on the new engine/);
    expect(r.report).toBeUndefined();
    expect(mockScan).not.toHaveBeenCalled();
  });

  it('reconcile:surface is refused the same way and surfaces nothing', async () => {
    mockCoreOpen = true;
    const r = (await call('reconcile:surface', { engineId: 'e1' })) as Record<string, unknown>;
    expect(r).toMatchObject({ success: false, notApplicable: true });
    expect(mockSurface).not.toHaveBeenCalled();
  });

  it('with no core project open, the scan runs as before', async () => {
    const r = (await call('reconcile:scan')) as Record<string, unknown>;
    expect(r).toEqual({ success: true, report: { ghosts: [], dbOrphans: [], healthyCount: 0 } });
    expect(mockScan).toHaveBeenCalledTimes(1);
  });
});
