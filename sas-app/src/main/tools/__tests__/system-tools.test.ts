/**
 * Tests for system-tools (`system_get_health`).
 *
 * Mocks the audio engine (ping + getPerformanceMetrics + getCurrentAudioDevice)
 * to drive the verdict logic through every state. The legacy DB layer and
 * fs.promises.stat are mocked to throw / be watched: the retired DB must
 * never be probed (#589).
 */

import { describe, it, expect, beforeEach } from '@jest/globals';

const mockEngine = {
  ping: jest.fn(),
  getPerformanceMetrics: jest.fn(),
  getCurrentAudioDevice: jest.fn(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
}));

// The legacy music DB is retired (D-672): in the app every entry point throws. The report must never touch it.
const mockGetDatabase = jest.fn(() => { throw new Error('LEGACY_DB_RETIRED'); });
const mockGetDatabasePath = jest.fn(() => { throw new Error('LEGACY_DB_RETIRED'); });

const mockGetPendingMigrationIds = jest.fn();

const mockFsStat = jest.fn();

// D-825: the engine's audio notices this run, as the core project session told them (none unless a test sets some).
let mockEngineNotices: { kind: string; title: string; message: string; at: string }[] = [];
jest.mock('../../services/core-project-session', () => ({
  currentEngineAudioNotices: () => mockEngineNotices,
}));

jest.mock('fs', () => ({
  promises: {
    stat: (...args: unknown[]) => mockFsStat(...args),
  },
}));

import { systemGetHealth } from '../system-tools';

interface HealthChanges {
  audio: {
    xrunCount: number;
    sampleRate: number;
    bufferSizeSamples: number;
    audioCpuPercent: number;
    deviceName: string | null;
  } | null;
  engine: { reachable: boolean; lastRpcLatencyMs: number | null };
  db: { sizeBytes: null; pendingMigrations: 0; retired: true };
  process: { rssBytes: number; heapUsedBytes: number };
  verdict: 'healthy' | 'degraded' | 'unreachable';
  notes: string[];
}

function healthyDefaults(): void {
  mockEngine.ping.mockResolvedValue(true);
  mockEngine.getPerformanceMetrics.mockResolvedValue({
    ok: true,
    data: {
      audioCpuPercent: 12.5,
      xrunCount: 0,
      xrunsSinceLastQuery: 0,
      bufferSizeSamples: 512,
      sampleRate: 48000,
      activeOutputChannels: 2,
      trackCount: 4,
      sceneCount: 2,
      commandQueueUtilization: 0.1,
      decksPlaying: 0,
      uptimeSeconds: 300,
    },
  });
  mockEngine.getCurrentAudioDevice.mockResolvedValue({
    ok: true,
    data: { id: 'dev-1', name: 'MacBook Pro Speakers' },
  });
  mockGetPendingMigrationIds.mockResolvedValue([]);
  mockFsStat.mockResolvedValue({ size: 4 * 1024 * 1024 });
}

describe('system_get_health', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    healthyDefaults();
  });

  it('returns verdict=healthy when every probe is clean', async () => {
    const result = await systemGetHealth.handler({});
    expect(result.success).toBe(true);
    const changes = result.changes as unknown as HealthChanges;
    expect(changes.verdict).toBe('healthy');
    expect(changes.notes).toEqual(['No issues detected.']);
    expect(changes.audio?.xrunCount).toBe(0);
    expect(changes.audio?.sampleRate).toBe(48000);
    expect(changes.audio?.deviceName).toBe('MacBook Pro Speakers');
    expect(changes.engine.reachable).toBe(true);
    expect(changes.db).toEqual({ sizeBytes: null, pendingMigrations: 0, retired: true });
  });

  it('flips to verdict=unreachable when the engine ping returns false', async () => {
    mockEngine.ping.mockResolvedValue(false);

    const result = await systemGetHealth.handler({});
    expect(result.success).toBe(true);
    const changes = result.changes as unknown as HealthChanges;
    expect(changes.verdict).toBe('unreachable');
    expect(changes.audio).toBeNull();
    expect(changes.engine.reachable).toBe(false);
    expect(changes.notes.some((n) => /did not respond/i.test(n))).toBe(true);
  });

  it('flips to verdict=degraded when xruns are non-zero', async () => {
    mockEngine.getPerformanceMetrics.mockResolvedValue({
      ok: true,
      data: {
        audioCpuPercent: 30,
        xrunCount: 3,
        xrunsSinceLastQuery: 1,
        bufferSizeSamples: 512,
        sampleRate: 48000,
        activeOutputChannels: 2,
        trackCount: 4,
        sceneCount: 2,
        commandQueueUtilization: 0.1,
        decksPlaying: 1,
        uptimeSeconds: 300,
      },
    });

    const result = await systemGetHealth.handler({});
    const changes = result.changes as unknown as HealthChanges;
    expect(changes.verdict).toBe('degraded');
    expect(changes.audio?.xrunCount).toBe(3);
    expect(changes.notes.some((n) => /xrun|dropout/i.test(n))).toBe(true);
  });

  it('flips to verdict=degraded when audio CPU exceeds 80%', async () => {
    mockEngine.getPerformanceMetrics.mockResolvedValue({
      ok: true,
      data: {
        audioCpuPercent: 92.5,
        xrunCount: 0,
        xrunsSinceLastQuery: 0,
        bufferSizeSamples: 512,
        sampleRate: 48000,
        activeOutputChannels: 2,
        trackCount: 4,
        sceneCount: 2,
        commandQueueUtilization: 0.1,
        decksPlaying: 1,
        uptimeSeconds: 300,
      },
    });

    const result = await systemGetHealth.handler({});
    const changes = result.changes as unknown as HealthChanges;
    expect(changes.verdict).toBe('degraded');
    expect(changes.notes.some((n) => /CPU|92\.5/.test(n))).toBe(true);
  });

  it('#589: the retired legacy DB is reported as retired, never probed, and adds no note', async () => {
    const result = await systemGetHealth.handler({});
    const changes = result.changes as unknown as HealthChanges;
    expect(changes.db).toEqual({ sizeBytes: null, pendingMigrations: 0, retired: true });
    expect(changes.verdict).toBe('healthy');
    expect(changes.notes).toEqual(['No issues detected.']);
    expect(changes.notes.some((n) => /getPendingMigrationIds|DB stat|database/i.test(n))).toBe(false);
    expect(mockGetDatabase).not.toHaveBeenCalled();
    expect(mockGetDatabasePath).not.toHaveBeenCalled();
    expect(mockFsStat).not.toHaveBeenCalled();
  });

  it('does not crash when getCurrentAudioDevice throws', async () => {
    mockEngine.getCurrentAudioDevice.mockRejectedValue(new Error('engine threw'));

    const result = await systemGetHealth.handler({});
    expect(result.success).toBe(true);
    const changes = result.changes as unknown as HealthChanges;
    expect(changes.audio?.deviceName).toBeNull();
    expect(changes.notes.some((n) => /getCurrentAudioDevice|engine threw/i.test(n))).toBe(true);
  });

  it('lists no engine notices and stays healthy when the engine said nothing about its audio output', async () => {
    mockEngineNotices = [];
    const changes = (await systemGetHealth.handler({})).changes as unknown as HealthChanges & { engineNotices: unknown[] };
    expect(changes.engineNotices).toEqual([]);
    expect(changes.verdict).toBe('healthy');
  });

  it("reports the engine's audio notices headlessly: each a note, the verdict degraded (D-825, D-499)", async () => {
    mockEngineNotices = [
      { kind: 'deviceDegraded', title: 'Audio output keeps no clock', message: 'The default audio output took audio faster than real time.', at: '2026-12-03T00:00:00.000Z' },
      { kind: 'memlockLow', title: 'Some samples may be silent', message: 'The new engine may lock only 64 KB of memory for samples.', at: '2026-12-03T00:00:01.000Z' },
    ];
    try {
      const changes = (await systemGetHealth.handler({})).changes as unknown as HealthChanges & { engineNotices: { kind: string }[] };
      expect(changes.engineNotices.map((n) => n.kind)).toEqual(['deviceDegraded', 'memlockLow']);
      expect(changes.verdict).toBe('degraded');
      expect(changes.notes).toContain('Audio output keeps no clock: The default audio output took audio faster than real time.');
      expect(changes.notes).toContain('Some samples may be silent: The new engine may lock only 64 KB of memory for samples.');
      expect(changes.notes).not.toContain('No issues detected.');
    } finally {
      mockEngineNotices = [];
    }
  });

  it('exposes process memory + uptime', async () => {
    const result = await systemGetHealth.handler({});
    const changes = result.changes as unknown as HealthChanges;
    expect(changes.process.rssBytes).toBeGreaterThan(0);
    expect(changes.process.heapUsedBytes).toBeGreaterThan(0);
  });
});
