import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { dbToLinear, linearToDbFloored } from '../../../shared/utils/db-linear';

function createMeterMockCtx(sampleValueRef: { left: number; right: number }) {
  const ctx = {
    state: 'running' as AudioContextState,
    sampleRate: 48000,
    currentTime: 0,
    destination: { id: 'dest' },
    resume: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    createGain: () => ({
      gain: {
        value: 1,
        setValueAtTime: jest.fn(),
        linearRampToValueAtTime: jest.fn(),
        exponentialRampToValueAtTime: jest.fn(),
      },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createStereoPanner: () => ({
      pan: { value: 0, setValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createChannelSplitter: () => ({ connect: jest.fn(), disconnect: jest.fn() }),
    createAnalyser: () => ({
      fftSize: 256,
      connect: jest.fn(),
      disconnect: jest.fn(),
      getFloatTimeDomainData: jest.fn<(buf: Float32Array) => void>(),
    }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(12000) }),
    createOscillator: () => ({
      type: 'sine',
      frequency: { setValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      onended: null,
    }),
    createBufferSource: () => ({
      buffer: null,
      connect: jest.fn(),
      disconnect: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      onended: null,
    }),
    createBiquadFilter: () => ({
      type: 'lowpass',
      frequency: { value: 1000, setValueAtTime: jest.fn() },
      Q: { value: 1, setValueAtTime: jest.fn() },
      gain: { value: 0 },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
  };

  let createdCount = 0;
  ctx.createAnalyser = () => {
    const isLeft = createdCount++ % 2 === 0;
    return {
      fftSize: 256,
      connect: jest.fn(),
      disconnect: jest.fn(),
      getFloatTimeDomainData: jest.fn((buf: Float32Array) => {
        buf.fill(isLeft ? sampleValueRef.left : sampleValueRef.right);
      }),
    };
  };

  return ctx as unknown as AudioContext;
}

describe('BrowserAudioEngine metering dB output (shared db-linear.ts)', () => {
  const engines: BrowserAudioEngine[] = [];

  afterEach(() => {
    while (engines.length > 0) {
      engines.pop()?.reset();
    }
  });

  it('reports -96 dB floor when stopped, muted, or silent', async () => {
    const samples = { left: 0, right: 0 };
    const engine = new BrowserAudioEngine(() => createMeterMockCtx(samples));
    engines.push(engine);

    // Stopped
    expect(engine.getLevels()).toMatchObject({ leftDb: -96, rightDb: -96, active: false });

    // Playing silence
    engine.syncTracks([]);
    await engine.play();
    expect(engine.getLevels()).toMatchObject({ leftDb: -96, rightDb: -96, active: true });

    // Muted while signal present
    samples.left = 1.0;
    samples.right = 1.0;
    engine.setMuted(true);
    expect(engine.getLevels()).toMatchObject({ leftDb: -96, rightDb: -96, active: false });
  });

  it('reports ~0 dB at unity (1.0) and ~-6.02 dB at half amplitude (0.5)', async () => {
    const samples = { left: 1.0, right: 0.5 };
    const engine = new BrowserAudioEngine(() => createMeterMockCtx(samples));
    engines.push(engine);

    engine.syncTracks([]);
    await engine.play();
    const levels = engine.getLevels();

    expect(levels.active).toBe(true);
    expect(levels.leftDb).toBeCloseTo(linearToDbFloored(1.0, -96), 4);
    expect(levels.leftDb).toBeCloseTo(0, 2);
    expect(levels.rightDb).toBeCloseTo(linearToDbFloored(0.5, -96), 4);
    expect(levels.rightDb).toBeCloseTo(-6.02, 1);
    expect(dbToLinear(levels.rightDb)).toBeCloseTo(0.5, 4);
  });
});
