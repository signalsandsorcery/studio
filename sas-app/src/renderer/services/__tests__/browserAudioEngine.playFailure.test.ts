import { describe, it, expect, jest } from '@jest/globals';
import { BrowserAudioEngine, playFailure } from '../browserAudioEngine';
import { browserAudioEngineStatusOf } from '../browserConnectionStatus';

/** The smallest context play() needs: it resumes, and the engine reads its clock. */
function ctx(): AudioContext {
  const c = {
    state: 'running',
    currentTime: 0,
    sampleRate: 48000,
    destination: {},
    resume: jest.fn(async () => undefined),
    close: jest.fn(async () => undefined),
    createGain: jest.fn(() => ({ gain: { value: 1, setValueAtTime: jest.fn() }, connect: jest.fn(), disconnect: jest.fn() })),
    createStereoPanner: jest.fn(() => ({ pan: { value: 0 }, connect: jest.fn(), disconnect: jest.fn() })),
    createDynamicsCompressor: jest.fn(() => ({
      threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 1 }, attack: { value: 0 }, release: { value: 0 },
      connect: jest.fn(), disconnect: jest.fn(),
    })),
    createChannelSplitter: jest.fn(() => ({ connect: jest.fn(), disconnect: jest.fn() })),
    createAnalyser: jest.fn(() => ({ fftSize: 256, getFloatTimeDomainData: jest.fn() })),
    createBuffer: jest.fn(() => ({ getChannelData: () => new Float32Array(16) })),
  };
  return c as unknown as AudioContext;
}

/** An engine whose private `arm` step is `impl`. */
function engineArming(impl: () => Promise<void>): BrowserAudioEngine {
  const engine = new BrowserAudioEngine(() => ctx());
  engine.bindSceneSnapshot(() => ({}) as never);
  (engine as unknown as { arm: () => Promise<void> }).arm = impl;
  // No step scheduling: these tests drive only the transport, never a voice.
  (engine as unknown as { scheduler: () => void }).scheduler = () => undefined;
  return engine;
}

describe('a failed Web Play says why', () => {
  it('every failure state but a cancel has words', () => {
    expect(playFailure('unsupported').error).toMatch(/Web Audio/);
    expect(playFailure('engine-unavailable', new Error('404')).error).toBe(
      'The audio engine did not load (404). Check the connection and press Play again.',
    );
    expect(playFailure('transport-unavailable', new Error('Track voice unavailable')).error).toBe(
      'The scene could not start: Track voice unavailable.',
    );
    expect(playFailure('transport-unavailable', undefined).error).toBe('The scene could not start: the audio engine failed.');
  });

  it('a scene that cannot be armed fails Play with its cause and leaves the deck stopped', async () => {
    const engine = engineArming(async () => {
      throw new Error('Track voice unavailable');
    });
    const r = await engine.play();
    expect(r).toEqual({ success: false, state: 'transport-unavailable', error: 'The scene could not start: Track voice unavailable.' });
    expect(engine.getState().playing).toBe(false);
  });
});

describe('the Web engine stopping itself reaches the deck', () => {
  it('a re-arm that fails while playing stops the transport and reports why', async () => {
    let fail = false;
    const engine = engineArming(async () => {
      if (fail) throw new Error('Clip preparation timed out');
    });
    const reasons: string[] = [];
    engine.onStoppedItself((reason) => reasons.push(reason));
    expect((await engine.play()).success).toBe(true);
    expect(engine.getState().playing).toBe(true);
    fail = true;
    (engine as unknown as { refreshTransport: () => void }).refreshTransport();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(engine.getState().playing).toBe(false);
    expect(reasons).toEqual(['Playback stopped: Clip preparation timed out']);
    engine.stop();
  });
});

describe('a context suspended or interrupted while a deck plays stops the deck and says why', () => {
  /** A context whose state the test changes, with the engine's statechange listener kept. */
  function changingContext(state: string) {
    const listeners: Array<() => void> = [];
    const c = ctx() as unknown as { state: string; addEventListener: (type: string, cb: () => void) => void };
    c.state = state;
    c.addEventListener = (type, cb) => {
      if (type === 'statechange') listeners.push(cb);
    };
    return { c: c as unknown as AudioContext, become: (next: string) => { c.state = next; listeners.forEach((cb) => cb()); } };
  }

  function engineOn(c: AudioContext): BrowserAudioEngine {
    const engine = new BrowserAudioEngine(() => c);
    engine.bindSceneSnapshot(() => ({}) as never);
    (engine as unknown as { arm: () => Promise<void> }).arm = async () => undefined;
    (engine as unknown as { scheduler: () => void }).scheduler = () => undefined;
    return engine;
  }

  it.each(['interrupted', 'suspended'])('%s mid-play: stopped, reported, and the status says not running', async (next) => {
    const { c, become } = changingContext('running');
    const engine = engineOn(c);
    const reasons: string[] = [];
    engine.onStoppedItself((r) => reasons.push(r));
    expect((await engine.play()).success).toBe(true);
    become(next);
    expect(engine.getState().playing).toBe(false);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/^Playback stopped: .*Press Play to resume\.$/);
    const status = browserAudioEngineStatusOf({
      webAudio: true, contextState: next, wasmEngine: false, wasmReady: false, stoppedBySuspension: engine.stoppedBySuspension(),
    });
    expect(status).toMatchObject({ status: 'stopped', running: false, error: reasons[0] });
    // A Play that succeeds clears it.
    become('running');
    expect((await engine.play()).success).toBe(true);
    expect(engine.stoppedBySuspension()).toBeNull();
    engine.stop();
  });

  it('a context suspended before the first gesture is not a stop: the engine stays running', () => {
    const { c, become } = changingContext('suspended');
    const engine = engineOn(c);
    const reasons: string[] = [];
    engine.onStoppedItself((r) => reasons.push(r));
    engine.ensureContext();
    become('suspended');
    expect(reasons).toEqual([]);
    expect(engine.stoppedBySuspension()).toBeNull();
    expect(browserAudioEngineStatusOf({ webAudio: true, contextState: 'suspended', wasmEngine: false, wasmReady: false }).status)
      .toBe('running');
  });
});
