/**
 * S-327 (O0, D-137): ConnectionManager runs NO health timer of its own. Before, a 5 s timer pinged the
 * engine on its own socket alongside AudioEngineManager's 10 s one (the S256 #7 connect/disconnect churn).
 * Now each tick of AudioEngineManager's one timer drives the bridge status:
 *   - a live tick → connected; two missed ticks in a row → disconnected (the same 2-strike grace);
 *   - no periodic ping from here, however long it runs; destroy() unsubscribes.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// Mock dependencies before imports
const mockProjectBindingService = {
  on: jest.fn(),
  off: jest.fn(),
  getCurrentProject: jest.fn(),
};

const mockPluginConnector = {
  start: jest.fn(),
  stop: jest.fn(),
  restart: jest.fn(),
  getStatus: jest.fn(),
  on: jest.fn(),
  off: jest.fn(),
};

const mockLogger = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};

// Mock fs
jest.mock('../services/analytics', () => new Proxy({}, { get: () => jest.fn() }));

jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(false),
}));

// Mock path
jest.mock('path', () => ({
  join: jest.fn((...args: string[]) => args.join('/')),
}));

// Mock os
jest.mock('os', () => ({
  homedir: jest.fn().mockReturnValue('/mock/home'),
}));

// Mock services

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockProjectBindingService,
}));


jest.mock('../plugin-connector', () => ({
  pluginConnector: mockPluginConnector,
}));

jest.mock('../../utils/logger', () => ({
  logger: mockLogger,
}));

jest.mock('../../constants/timing', () => ({
  RETRY_DELAYS: {
    BASE: 1000,
    MULTIPLIER: 2,
  },
}));

// Mock audio-engine-manager: the one health timer, driven by hand
type Tick = { alive: boolean };
const tickListeners = new Set<(t: Tick) => void>();
const mockAudioEngineManager = {
  ping: jest.fn<(options?: { maxAgeMs?: number; sharedLink?: boolean }) => Promise<boolean>>().mockResolvedValue(true),
  onHealthTick: jest.fn((listener: (t: Tick) => void): (() => void) => {
    tickListeners.add(listener);
    return () => {
      tickListeners.delete(listener);
    };
  }),
};
const tick = (alive: boolean): void => {
  for (const l of [...tickListeners]) l({ alive });
};

jest.mock('../services/audio-engine-manager', () => ({
  getAudioEngineManager: jest.fn().mockReturnValue(mockAudioEngineManager),
}));

import { ConnectionManager } from '../connection-manager';

describe('S-327: ConnectionManager has no health timer; the engine manager\'s ticks drive the bridge', () => {
  let manager: ConnectionManager;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    tickListeners.clear();
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    mockPluginConnector.getStatus.mockReturnValue({ running: false, connected: false, plugins: 0, tracks: [] });
    manager = new ConnectionManager();
  });

  afterEach(() => {
    manager.destroy();
    jest.useRealTimers();
  });

  it('after initialize, a minute passes with no ping from here (only the one-off start check, over the shared link)', async () => {
    await manager.initialize();
    expect(mockAudioEngineManager.ping).toHaveBeenCalledTimes(1);
    expect(mockAudioEngineManager.ping).toHaveBeenCalledWith({ maxAgeMs: 0, sharedLink: true });

    await jest.advanceTimersByTimeAsync(60_000);

    expect(mockAudioEngineManager.ping).toHaveBeenCalledTimes(1);
    expect(tickListeners.size).toBe(1);
  });

  it('ticks drive the bridge status with the same two-strike grace', async () => {
    mockAudioEngineManager.ping.mockResolvedValue(false);
    await manager.initialize();
    tick(true);
    expect(manager['status'].bridge).toBe('connected');

    tick(false);
    expect(manager['status'].bridge).toBe('connected');
    tick(false);
    expect(manager['status'].bridge).toBe('disconnected');

    tick(true);
    expect(manager['status'].bridge).toBe('connected');
  });

  it('re-initializing never doubles the subscription; destroy() unsubscribes', async () => {
    await manager.initialize();
    await manager.initialize();
    expect(tickListeners.size).toBe(1);

    manager.destroy();
    expect(tickListeners.size).toBe(0);
  });
});

describe('S855 fatal startup cancels pending connection initialization', () => {
  it('does not subscribe or bind after destroy while another owned cleanup remains pending', async () => {
    jest.clearAllMocks();
    tickListeners.clear();
    let resolvePing!: (alive: boolean) => void;
    let finishCleanup!: () => void;
    const ping = new Promise<boolean>(resolve => { resolvePing = resolve; });
    const pendingCleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
    mockAudioEngineManager.ping.mockReturnValueOnce(ping);
    const manager = new ConnectionManager();
    const status = jest.fn(); manager.on('status-change', status);
    const initialize = manager.initialize();
    const { StartupFailureBoundary } = await import('../services/startup-failure-boundary');
    const exit = jest.fn();
    const boundary = new StartupFailureBoundary(exit, jest.fn());
    boundary.own(() => pendingCleanup);
    boundary.own(() => manager.destroy());
    const failed = boundary.fail(new Error('startup failed'));
    await Promise.resolve(); await Promise.resolve();
    resolvePing(true);
    await initialize;
    expect(boundary.failed).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(mockAudioEngineManager.onHealthTick).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    await manager.initialize();
    expect(mockAudioEngineManager.ping).toHaveBeenCalledTimes(1);
    // Exact callbacks removed, including listeners on emitters other than this manager.
    for (const emitter of [mockProjectBindingService]) {
      expect(emitter.off.mock.calls).toEqual(emitter.on.mock.calls);
    }
    expect(status).not.toHaveBeenCalled();
    finishCleanup(); await failed;
    expect(exit).toHaveBeenCalledWith(1);
  });
});


