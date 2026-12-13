/**
 * Unit tests for the reconcile agent tools. Mocks the reconciliation service +
 * the project gate and verifies the OperationResult envelopes: the no-project
 * gate, the success shapes, the track:created event on surface, and the typed
 * remediation on each failure branch.
 */

jest.mock('../../services/track-reconciliation-service', () => ({
  scanTrackSync: jest.fn(),
  surfaceGhostTrack: jest.fn(),
}));
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: jest.fn(),
}));

import { sas_reconcile_scan, sas_reconcile_surface } from '../reconcile-tools';
import { scanTrackSync, surfaceGhostTrack } from '../../services/track-reconciliation-service';
import { requireProjectAsync } from '../lib/prerequisites';

const mockScan = scanTrackSync as jest.Mock;
const mockSurface = surfaceGhostTrack as jest.Mock;
const mockGate = requireProjectAsync as jest.Mock;

const boundGate = { ok: true, project: { id: 'p1', name: 'P', activeSceneId: null } };
const unboundGate = {
  ok: false,
  errorResult: {
    success: false,
    action: 'reconcile_scan',
    message: 'no project',
    error: 'No project bound',
  },
};

const emptyReport = {
  ghostTracks: [],
  dbOrphans: [],
  healthyCount: 3,
  containerCount: 1,
  deckState: { perfClones: [], transportPlaying: false },
  scannedAt: '2026-06-20T00:00:00.000Z',
  projectId: 'p1',
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('sas_reconcile_scan', () => {
  it('is deferred + project-scoped (buried, reachable via tool_search)', () => {
    expect(sas_reconcile_scan.deferLoading).toBe(true);
    expect(sas_reconcile_scan.scope).toBe('project');
  });

  it('returns the gate error when no project is bound (does not scan)', async () => {
    mockGate.mockResolvedValue(unboundGate);
    const res = await sas_reconcile_scan.handler({});
    expect(res.success).toBe(false);
    expect(mockScan).not.toHaveBeenCalled();
  });

  it('returns the report + clean summary when in sync', async () => {
    mockGate.mockResolvedValue(boundGate);
    mockScan.mockResolvedValue(emptyReport);
    const res = await sas_reconcile_scan.handler({});
    expect(res.success).toBe(true);
    expect(res.changes?.report).toEqual(emptyReport);
    expect(res.message).toMatch(/No out-of-sync/i);
  });

  it('summarises ghost + stale-clone counts', async () => {
    mockGate.mockResolvedValue(boundGate);
    mockScan.mockResolvedValue({
      ...emptyReport,
      ghostTracks: [
        { engineId: '1025', name: '808', sasTrackId: null, parentId: 'f', sceneId: 's', sceneName: 'Verse', muted: false },
      ],
      deckState: { perfClones: [{ engineId: 'pc', name: 'perf_x', parentId: 'd' }], transportPlaying: true },
    });
    const res = await sas_reconcile_scan.handler({});
    expect(res.success).toBe(true);
    expect(res.message).toMatch(/1 ghost/i);
    expect(res.message).toMatch(/1 stale/i);
  });

  it('returns an engine_unreachable remediation when the scan throws', async () => {
    mockGate.mockResolvedValue(boundGate);
    mockScan.mockRejectedValue(new Error('engine down'));
    const res = await sas_reconcile_scan.handler({});
    expect(res.success).toBe(false);
    expect(res.remediation?.category).toBe('engine_unreachable');
  });
});

describe('sas_reconcile_surface', () => {
  it('requires engineId', async () => {
    mockGate.mockResolvedValue(boundGate);
    const res = await sas_reconcile_surface.handler({});
    expect(res.success).toBe(false);
    expect(res.error).toBe('missing_engineId');
    expect(mockSurface).not.toHaveBeenCalled();
  });

  it('surfaces a ghost and emits a track:created event', async () => {
    mockGate.mockResolvedValue(boundGate);
    mockSurface.mockResolvedValue({ surfaced: true, trackId: 'uuid-1', sceneId: 's1', name: '808' });
    const res = await sas_reconcile_surface.handler({ engineId: '1025' });
    expect(res.success).toBe(true);
    expect(res.changes?.trackId).toBe('uuid-1');
    expect(res.events?.[0]?.type).toBe('track:created');
  });

  it('maps no_scene → unsupported_value remediation', async () => {
    mockGate.mockResolvedValue(boundGate);
    mockSurface.mockResolvedValue({ surfaced: false, reason: 'no_scene' });
    const res = await sas_reconcile_surface.handler({ engineId: '1025' });
    expect(res.success).toBe(false);
    expect(res.error).toBe('no_scene');
    expect(res.remediation?.category).toBe('unsupported_value');
  });

  it('maps not_a_ghost → clarification_needed remediation', async () => {
    mockGate.mockResolvedValue(boundGate);
    mockSurface.mockResolvedValue({ surfaced: false, reason: 'not_a_ghost' });
    const res = await sas_reconcile_surface.handler({ engineId: '1025' });
    expect(res.success).toBe(false);
    expect(res.remediation?.category).toBe('clarification_needed');
  });
});
