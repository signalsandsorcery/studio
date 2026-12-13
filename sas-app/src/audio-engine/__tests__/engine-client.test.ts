/**
 * Unit tests for EngineClient performance deck methods
 *
 * Tests the performance deck API calls.
 * These tests mock the socket communication to verify the engine
 * sends correct JSON-RPC method calls.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type { Socket } from 'net';

// Store event handlers for simulating socket events
type SocketEventCallback = (data?: unknown) => void;
const socketEventHandlers = new Map<string, SocketEventCallback>();

// Mock socket instance
// Store one-time event handlers separately (for 'once')
const socketOnceHandlers = new Map<string, SocketEventCallback[]>();

const mockSocket: Partial<Socket> = {
  connect: jest.fn((port: number, host: string, callback?: () => void) => {
    // Simulate successful connection
    setTimeout(() => {
      socketEventHandlers.get('connect')?.();
      callback?.();
    }, 0);
    return mockSocket as Socket;
  }) as unknown as Socket['connect'],
  on: jest.fn((event: string, handler: SocketEventCallback) => {
    socketEventHandlers.set(event, handler);
    return mockSocket as Socket;
  }) as Socket['on'],
  once: jest.fn((event: string, handler: SocketEventCallback) => {
    if (!socketOnceHandlers.has(event)) {
      socketOnceHandlers.set(event, []);
    }
    socketOnceHandlers.get(event)!.push(handler);
    return mockSocket as Socket;
  }) as Socket['once'],
  write: jest.fn((_data: string | Uint8Array, _callback?: (err?: Error) => void) => {
    return true;
  }) as Socket['write'],
  destroy: jest.fn() as Socket['destroy'],
  setKeepAlive: jest.fn() as Socket['setKeepAlive'],
};

// Mock net module
jest.mock('net', () => ({
  Socket: jest.fn(() => mockSocket),
}));

// Helper to simulate a response from the engine
function simulateEngineResponse(requestId: number, result: unknown, error?: { code: number; message: string }): void {
  const response = error
    ? { jsonrpc: '2.0', id: requestId, error }
    : { jsonrpc: '2.0', id: requestId, result };

  const dataHandler = socketEventHandlers.get('data');
  if (dataHandler) {
    dataHandler(Buffer.from(JSON.stringify(response) + '\n'));
  }
}

describe('EngineClient Performance Deck Methods', () => {
  let EngineClient: typeof import('../engine-client').EngineClient;
  let engine: InstanceType<typeof EngineClient>;

  beforeEach(async () => {
    jest.clearAllMocks();
    socketEventHandlers.clear();
    socketOnceHandlers.clear();

    // Reset module cache
    jest.resetModules();

    // Import fresh module
    const module = await import('../engine-client');
    EngineClient = module.EngineClient;

    // Create and initialize engine
    engine = new EngineClient({ enginePort: 9998 });
    const initPromise = engine.initialize();

    // Wait for connection setup
    await new Promise((resolve) => setTimeout(resolve, 10));

    await initPromise;
  });

  afterEach(() => {
    engine?.shutdown();
  });

  describe('performanceDeckLoadScene', () => {
    it('should send performanceDeck.loadScene with sceneId', async () => {
      // Setup mock response
      let capturedRequest: string | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        capturedRequest = data;
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, {
            success: true,
            outputPath: '/output/scene.wav',
            durationSeconds: 8.0,
            fileSizeBytes: 1024000,
          });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckLoadScene('scene-123');

      expect(result.ok).toBe(true);
      expect(capturedRequest).toContain('performanceDeck.loadScene');
      expect(capturedRequest).toContain('scene-123');
    });

    it('should include options when provided', async () => {
      let capturedRequest: string | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        capturedRequest = data;
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, {
            success: true,
            outputPath: '/output/scene.wav',
            durationSeconds: 8.0,
            fileSizeBytes: 1024000,
          });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      await engine.performanceDeckLoadScene('scene-456', {
        bpm: 140,
        loopBars: 8,
        sampleRate: 44100,
      });

      expect(capturedRequest).toContain('140');
      expect(capturedRequest).toContain('8');
    });
  });

  describe('performanceDeckLoadFile', () => {
    it('should send performanceDeck.loadFile with filePath', async () => {
      let capturedRequest: string | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        capturedRequest = data;
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true, durationSeconds: 4.0 });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckLoadFile('/path/to/render.wav');

      expect(result.ok).toBe(true);
      expect(capturedRequest).toContain('performanceDeck.loadFile');
      expect(capturedRequest).toContain('/path/to/render.wav');
    });
  });

  describe('performanceDeckPlay', () => {
    it('should send performanceDeck.play', async () => {
      let capturedMethod: string | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        capturedMethod = request.method;
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckPlay();

      expect(result.ok).toBe(true);
      expect(capturedMethod).toBe('performanceDeck.play');
    });
  });

  describe('performanceDeckStopAndReset', () => {
    it('should send performanceDeck.stopAndReset', async () => {
      let capturedMethod: string | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        capturedMethod = request.method;
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckStopAndReset();

      expect(result.ok).toBe(true);
      expect(capturedMethod).toBe('performanceDeck.stopAndReset');
    });
  });

  describe('performanceDeckGetState', () => {
    it('should return deck state', async () => {
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, {
            sceneId: 'scene-1',
            isPlaying: true,
            hasAudioLoaded: true,
            playPositionSeconds: 2.5,
            durationSeconds: 8.0,
            sampleRate: 44100,
          });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckGetState();

      expect(result.ok).toBe(true);
      expect(result.data?.isPlaying).toBe(true);
      expect(result.data?.sceneId).toBe('scene-1');
      expect(result.data?.playPositionSeconds).toBe(2.5);
    });
  });

  describe('performanceDeckQueueLoop', () => {
    it('should queue a loop with filePath, bpm, and barCount', async () => {
      let capturedRequest: string | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        capturedRequest = data;
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, { queued: true });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckQueueLoop('/path/to/next.wav', 120, 4);

      expect(result.ok).toBe(true);
      expect(capturedRequest).toContain('performanceDeck.queueLoop');
      expect(capturedRequest).toContain('/path/to/next.wav');
      expect(capturedRequest).toContain('120');
      expect(capturedRequest).toContain('4');
    });
  });

  describe('performanceDeckClearQueue', () => {
    it('should clear the queued loop', async () => {
      let capturedMethod: string | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        capturedMethod = request.method;
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckClearQueue();

      expect(result.ok).toBe(true);
      expect(capturedMethod).toBe('performanceDeck.clearQueue');
    });
  });

  describe('performanceDeckGetMusicalPosition', () => {
    it('should return musical position data', async () => {
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, {
            currentBar: 2,
            currentBeat: 3,
            totalBars: 4,
            beatsPerBar: 4,
            bpm: 120,
            beatsUntilLoopEnd: 5,
          });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckGetMusicalPosition();

      expect(result.ok).toBe(true);
      expect(result.data?.currentBar).toBe(2);
      expect(result.data?.currentBeat).toBe(3);
      expect(result.data?.totalBars).toBe(4);
      expect(result.data?.beatsUntilLoopEnd).toBe(5);
    });
  });

  describe('performanceDeckGetQueuedLoopInfo', () => {
    it('should return queued loop info when loop is queued', async () => {
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, {
            hasQueuedLoop: true,
            filePath: '/path/to/queued.wav',
            bpm: 128,
            barCount: 8,
          });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckGetQueuedLoopInfo();

      expect(result.ok).toBe(true);
      expect(result.data?.hasQueuedLoop).toBe(true);
      expect(result.data?.filePath).toBe('/path/to/queued.wav');
    });

    it('should return hasQueuedLoop=false when no loop queued', async () => {
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, {
            hasQueuedLoop: false,
          });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckGetQueuedLoopInfo();

      expect(result.ok).toBe(true);
      expect(result.data?.hasQueuedLoop).toBe(false);
    });
  });

  describe('performanceDeckSetBPM', () => {
    it('should set BPM', async () => {
      let capturedParams: Record<string, unknown> | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        capturedParams = request.params as Record<string, unknown>;
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true, bpm: 140 });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckSetBPM(140);

      expect(result.ok).toBe(true);
      expect(capturedParams?.bpm).toBe(140);
    });
  });

  describe('performanceDeckSetBarCount', () => {
    it('should set bar count', async () => {
      let capturedParams: Record<string, unknown> | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        capturedParams = request.params as Record<string, unknown>;
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true, barCount: 8 });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckSetBarCount(8);

      expect(result.ok).toBe(true);
      expect(capturedParams?.barCount).toBe(8);
    });
  });

  // ==========================================================================
  // Time-signature wrappers (multi-meter support). The wire contract:
  // integer timeSigNumerator/timeSigDenominator params, both engine-optional
  // (default 4). String-taking wrappers convert "N/D" → ints exactly once;
  // an omitted meter must OMIT the wire params entirely (old-engine compat).
  // ==========================================================================

  describe('time-signature wrappers — wire payloads', () => {
    function captureParams(response: unknown = { success: true }): () => { method?: string; params?: Record<string, unknown> } {
      const captured: { method?: string; params?: Record<string, unknown> } = {};
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        captured.method = request.method;
        captured.params = request.params as Record<string, unknown>;
        setTimeout(() => {
          simulateEngineResponse(request.id, response);
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);
      return () => captured;
    }

    it('transportSetTimeSignature sends transport.setTimeSignature with integer params', async () => {
      const get = captureParams({ success: true, timeSigNumerator: 3, timeSigDenominator: 4 });
      const result = await engine.transportSetTimeSignature(3, 4);
      expect(result.ok).toBe(true);
      expect(get().method).toBe('transport.setTimeSignature');
      expect(get().params?.timeSigNumerator).toBe(3);
      expect(get().params?.timeSigDenominator).toBe(4);
    });

    it('transportSetTimeSignature rejects non-positive/non-integer values without touching the wire', async () => {
      const get = captureParams();
      const result = await engine.transportSetTimeSignature(0, 4);
      expect(result.ok).toBe(false);
      const result2 = await engine.transportSetTimeSignature(3.5, 4);
      expect(result2.ok).toBe(false);
      expect(get().method).toBeUndefined();
    });

    it('performanceDeckSetTimeSignature sends performanceDeck.setTimeSignature with integer params', async () => {
      const get = captureParams({ success: true, timeSigNumerator: 6, timeSigDenominator: 8 });
      const result = await engine.performanceDeckSetTimeSignature(6, 8);
      expect(result.ok).toBe(true);
      expect(get().method).toBe('performanceDeck.setTimeSignature');
      expect(get().params?.timeSigNumerator).toBe(6);
      expect(get().params?.timeSigDenominator).toBe(8);
    });

    it('deckSetTimeSignature sends deck.setTimeSignature with deckId + integer params', async () => {
      const get = captureParams();
      const result = await engine.deckSetTimeSignature('loop-a', 7, 8);
      expect(result.ok).toBe(true);
      expect(get().method).toBe('deck.setTimeSignature');
      expect(get().params?.deckId).toBe('loop-a');
      expect(get().params?.timeSigNumerator).toBe(7);
      expect(get().params?.timeSigDenominator).toBe(8);
    });

    it('performanceDeckQueueLoop converts "N/D" to integer params exactly once', async () => {
      const get = captureParams({ success: true, filePath: '/q.wav', bpm: 120, barCount: 4, sceneId: 's1' });
      const result = await engine.performanceDeckQueueLoop('/q.wav', 120, 4, 's1', '6/8');
      expect(result.ok).toBe(true);
      expect(get().method).toBe('performanceDeck.queueLoop');
      expect(get().params?.timeSigNumerator).toBe(6);
      expect(get().params?.timeSigDenominator).toBe(8);
    });

    it('performanceDeckQueueLoop OMITS the meter params when no meter is passed', async () => {
      const get = captureParams({ success: true, filePath: '/q.wav', bpm: 120, barCount: 4, sceneId: 's1' });
      const result = await engine.performanceDeckQueueLoop('/q.wav', 120, 4, 's1');
      expect(result.ok).toBe(true);
      expect(get().params).not.toHaveProperty('timeSigNumerator');
      expect(get().params).not.toHaveProperty('timeSigDenominator');
    });

    it('performanceDeckQueueLoop rejects an unparseable meter without touching the wire', async () => {
      const get = captureParams();
      const result = await engine.performanceDeckQueueLoop('/q.wav', 120, 4, 's1', 'waltz');
      expect(result.ok).toBe(false);
      expect(result.error).toContain('waltz');
      expect(get().method).toBeUndefined();
    });

    it('cloneSceneToDeck converts "N/D" to integer params and omits them when absent', async () => {
      const get = captureParams({ success: true, clonedSceneId: 'clone-1' });
      await engine.cloneSceneToDeck('scene-1', 'loop-a', 8, '3/4');
      expect(get().method).toBe('deck.cloneScene');
      expect(get().params?.loopBars).toBe(8);
      expect(get().params?.timeSigNumerator).toBe(3);
      expect(get().params?.timeSigDenominator).toBe(4);

      const get2 = captureParams({ success: true, clonedSceneId: 'clone-2' });
      await engine.cloneSceneToDeck('scene-1', 'loop-a', 8);
      expect(get2().params).not.toHaveProperty('timeSigNumerator');
      expect(get2().params).not.toHaveProperty('timeSigDenominator');
    });

    it('createMidiClip forwards timeSigDenominator only when supplied (notes stay quarter-notes)', async () => {
      const notes = [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }];
      const get = captureParams(3);
      await engine.createMidiClip('track-1', 0, 8, 120, notes, 8);
      expect(get().method).toBe('midi.createClip');
      expect(get().params?.timeSigDenominator).toBe(8);

      const get2 = captureParams(3);
      await engine.createMidiClip('track-1', 0, 8, 120, notes);
      expect(get2().params).not.toHaveProperty('timeSigDenominator');
    });

    it('getTrackMidiNotes forwards timeSigDenominator only when supplied', async () => {
      const get = captureParams({ clips: [] });
      await engine.getTrackMidiNotes('track-1', 8);
      expect(get().method).toBe('midi.getTrackNotes');
      expect(get().params?.timeSigDenominator).toBe(8);

      const get2 = captureParams({ clips: [] });
      await engine.getTrackMidiNotes('track-1');
      expect(get2().params).not.toHaveProperty('timeSigDenominator');
    });
  });

  describe('Error Handling', () => {
    it('should return error result when engine returns error', async () => {
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(
            request.id,
            null,
            { code: -32000, message: 'Deck not ready' }
          );
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.performanceDeckPlay();

      expect(result.ok).toBe(false);
      expect(result.error).toBe('Deck not ready');
    });
  });

  describe('Connection state', () => {
    it('should report connected after initialization', () => {
      expect(engine.isConnected()).toBe(true);
    });

    it('should report disconnected after shutdown', async () => {
      await engine.shutdown();
      expect(engine.isConnected()).toBe(false);
    });
  });

  describe('write queue backpressure', () => {
    /**
     * Helper: simulate drain event by firing all registered 'once' drain handlers
     */
    function fireDrainEvent(): void {
      const handlers = socketOnceHandlers.get('drain') || [];
      socketOnceHandlers.set('drain', []);
      for (const handler of handlers) {
        handler();
      }
    }

    it('queues writes when socket.write() returns false and flushes on drain', async () => {
      const writtenData: string[] = [];
      let writeCallCount = 0;

      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        writtenData.push(data);
        const request = JSON.parse(data.trim());
        // Respond to each request
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true });
        }, 0);
        writeCallCount++;
        // First write returns false (buffer full), subsequent writes return true
        return writeCallCount > 1;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      // Fire two requests concurrently
      const promise1 = engine.performanceDeckPlay();
      const promise2 = engine.performanceDeckStopAndReset();

      // First write goes through (returns false -> pauses)
      // Second write should be queued
      // Give a tick for the enqueueWrite promises to settle
      await new Promise(resolve => setTimeout(resolve, 10));

      // Only 1 write should have happened so far (second is queued)
      expect(writeCallCount).toBe(1);

      // Simulate drain event - should flush queued write
      fireDrainEvent();

      // Give a tick for the flush + response handling
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(writeCallCount).toBe(2);

      // Both requests should resolve
      const [result1, result2] = await Promise.all([promise1, promise2]);
      expect(result1.ok).toBe(true);
      expect(result2.ok).toBe(true);
    });

    it('rejects queued writes on shutdown', async () => {
      let writeCallCount = 0;

      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        writeCallCount++;
        // First write returns false (buffer full)
        if (writeCallCount === 1) {
          const request = JSON.parse(data.trim());
          setTimeout(() => {
            simulateEngineResponse(request.id, { success: true });
          }, 0);
        }
        return false;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      // Fire first request (will go through but pause writes)
      const promise1 = engine.performanceDeckPlay();

      // Give a tick for the write
      await new Promise(resolve => setTimeout(resolve, 10));

      // Fire second request (will be queued since writes are paused)
      const promise2 = engine.performanceDeckStopAndReset();

      // Give a tick for the queue
      await new Promise(resolve => setTimeout(resolve, 10));

      // Shutdown should reject queued writes
      await engine.shutdown();

      const result1 = await promise1;
      expect(result1.ok).toBe(true);

      // Second request should fail (rejected by shutdown)
      const result2 = await promise2;
      expect(result2.ok).toBe(false);
      expect(result2.error).toContain('shutdown');
    });

    it('passes writes through immediately when socket.write() returns true', async () => {
      let writeCallCount = 0;

      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        writeCallCount++;
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true });
        }, 0);
        return true; // Buffer not full
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      // Fire three requests concurrently
      const results = await Promise.all([
        engine.performanceDeckPlay(),
        engine.performanceDeckStopAndReset(),
        engine.performanceDeckGetState(),
      ]);

      // All should have been written immediately (no queuing)
      expect(writeCallCount).toBe(3);
      for (const result of results) {
        expect(result.ok).toBe(true);
      }

      // No drain handler should have been registered
      expect(socketOnceHandlers.get('drain') || []).toHaveLength(0);
    });
  });

  describe('createTrack', () => {
    it('sends track.create with sceneId when provided', async () => {
      let capturedParams: Record<string, unknown> | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        capturedParams = request.params as Record<string, unknown>;
        setTimeout(() => {
          simulateEngineResponse(request.id, '{track-123}');
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.createTrack('My Track', undefined, '{scene-1}');

      expect(result.ok).toBe(true);
      expect(result.data).toBe('{track-123}');
      expect(capturedParams?.name).toBe('My Track');
      expect(capturedParams?.sceneId).toBe('{scene-1}');
      expect(capturedParams).not.toHaveProperty('allowRoot');
    });

    it('never sends allowRoot (removed)', async () => {
      let capturedParams: Record<string, unknown> | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        capturedParams = request.params as Record<string, unknown>;
        setTimeout(() => {
          simulateEngineResponse(request.id, '{track-1}');
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      await engine.createTrack('Track', undefined, '{scene-1}');

      expect(capturedParams).not.toHaveProperty('allowRoot');
      expect(capturedParams?.sceneId).toBe('{scene-1}');
    });

    it('sends sceneId and index when both provided', async () => {
      let capturedParams: Record<string, unknown> | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        capturedParams = request.params as Record<string, unknown>;
        setTimeout(() => {
          simulateEngineResponse(request.id, '{track-1}');
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      await engine.createTrack('Track', -1, '{scene-1}');

      expect(capturedParams?.sceneId).toBe('{scene-1}');
      expect(capturedParams).not.toHaveProperty('allowRoot');
      expect(capturedParams?.index).toBe(-1);
    });

    it('omits index when undefined', async () => {
      let capturedParams: Record<string, unknown> | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        capturedParams = request.params as Record<string, unknown>;
        setTimeout(() => {
          simulateEngineResponse(request.id, '{track-1}');
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      await engine.createTrack('Track');

      expect(capturedParams).not.toHaveProperty('index');
      expect(capturedParams).not.toHaveProperty('sceneId');
      expect(capturedParams).not.toHaveProperty('allowRoot');
    });

    it('returns error when engine rejects (no sceneId)', async () => {
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, null, {
            code: -32603,
            message: 'track.create requires sceneId. Every track must belong to a scene.',
          });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.createTrack('Orphan Track');

      expect(result.ok).toBe(false);
      expect(result.error).toContain('sceneId');
    });
  });

  describe('moveTrack', () => {
    it('should send track.move with trackId and afterTrackId', async () => {
      let capturedRequest: string | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        capturedRequest = data;
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.moveTrack('track-new', 'track-source');

      expect(result.ok).toBe(true);
      expect(capturedRequest).toContain('track.move');
      expect(capturedRequest).toContain('track-new');
      expect(capturedRequest).toContain('track-source');
    });

    it('should return error when trackId is empty', async () => {
      const result = await engine.moveTrack('', 'track-source');

      expect(result.ok).toBe(false);
      expect(result.error).toContain('trackId is required');
    });

    it('should allow empty afterTrackId (move to first position)', async () => {
      let capturedRequest: string | undefined;
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        capturedRequest = data;
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);

      const result = await engine.moveTrack('track-new', '');

      expect(result.ok).toBe(true);
      expect(capturedRequest).toContain('track.move');
      const parsed = JSON.parse(capturedRequest!.trim());
      expect(parsed.params.afterTrackId).toBe('');
    });
  });

  describe('synthetic event emissions', () => {
    // Helper to set up mock socket that auto-responds with success
    function setupAutoRespond(): void {
      (mockSocket.write as jest.Mock).mockImplementation(((data: string) => {
        const request = JSON.parse(data.trim());
        setTimeout(() => {
          simulateEngineResponse(request.id, { success: true });
        }, 0);
        return true;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any);
    }

    it('setPluginState should emit presetChanged event', async () => {
      setupAutoRespond();

      const events: Array<{ eventName: string; trackId: string; property: string }> = [];
      engine.onEvent((event) => {
        events.push({
          eventName: event.eventName,
          trackId: event.params.trackId as string,
          property: event.params.property as string,
        });
      });

      await engine.setPluginState('track-1', 0, '<state/>');

      expect(events).toContainEqual({ eventName: 'trackStateChanged', trackId: 'track-1', property: 'presetChanged' });
    });

    it('setPluginEnabled should emit pluginChanged event', async () => {
      setupAutoRespond();

      const events: Array<{ eventName: string; trackId: string; property: string }> = [];
      engine.onEvent((event) => {
        events.push({
          eventName: event.eventName,
          trackId: event.params.trackId as string,
          property: event.params.property as string,
        });
      });

      await engine.setPluginEnabled('track-1', 0, true);

      expect(events).toContainEqual({ eventName: 'trackStateChanged', trackId: 'track-1', property: 'pluginChanged' });
    });

    it('createMidiClip should emit midiChanged event', async () => {
      setupAutoRespond();

      const events: Array<{ eventName: string; trackId: string; property: string }> = [];
      engine.onEvent((event) => {
        events.push({
          eventName: event.eventName,
          trackId: event.params.trackId as string,
          property: event.params.property as string,
        });
      });

      await engine.createMidiClip('track-1', 0, 4, 120, [
        { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
      ]);

      expect(events).toContainEqual({ eventName: 'trackStateChanged', trackId: 'track-1', property: 'midiChanged' });
    });

    it('clearMidiClips should emit midiChanged event', async () => {
      setupAutoRespond();

      const events: Array<{ eventName: string; trackId: string; property: string }> = [];
      engine.onEvent((event) => {
        events.push({
          eventName: event.eventName,
          trackId: event.params.trackId as string,
          property: event.params.property as string,
        });
      });

      await engine.clearMidiClips('track-1');

      expect(events).toContainEqual({ eventName: 'trackStateChanged', trackId: 'track-1', property: 'midiChanged' });
    });
  });
});
