import { describe, it, expect, jest } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';

function createMockAudioContext() {
  const oscNodes: Array<{
    type: string;
    start: jest.Mock;
    stop: jest.Mock;
    connect: jest.Mock;
    disconnect: jest.Mock;
    onended: (() => void) | null;
  }> = [];
  const bufferNodes: Array<{
    buffer: unknown;
    start: jest.Mock;
    stop: jest.Mock;
    connect: jest.Mock;
    disconnect: jest.Mock;
    onended: (() => void) | null;
  }> = [];
  const pannerNodes: Array<{ pan: { value: number; setValueAtTime: jest.Mock }; connect: jest.Mock }> = [];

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
        cancelScheduledValues: jest.fn(),
        linearRampToValueAtTime: jest.fn(),
        exponentialRampToValueAtTime: jest.fn(),
      },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createStereoPanner: () => {
      const p = {
        pan: { value: 0, setValueAtTime: jest.fn(), cancelScheduledValues: jest.fn(), linearRampToValueAtTime: jest.fn() },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
      pannerNodes.push(p);
      return p;
    },
    createChannelSplitter: () => ({ connect: jest.fn(), disconnect: jest.fn() }),
    createAnalyser: () => ({
      fftSize: 256,
      getFloatTimeDomainData: jest.fn(),
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(12000) }),
    createOscillator: () => {
      const osc = {
        type: 'sine',
        frequency: {
          setValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        onended: null as (() => void) | null,
      };
      oscNodes.push(osc);
      return osc;
    },
    createBufferSource: () => {
      const src = {
        buffer: null,
        connect: jest.fn(),
        disconnect: jest.fn(),
        start: jest.fn(),
        stop: jest.fn(),
        onended: null as (() => void) | null,
      };
      bufferNodes.push(src);
      return src;
    },
    createBiquadFilter: () => ({
      type: 'lowpass',
      frequency: { value: 350, setValueAtTime: jest.fn() },
      Q: { value: 1 },
      gain: { value: 0 },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
  };

  return { ctx, oscNodes, bufferNodes, pannerNodes };
}

describe('BrowserAudioEngine Web Audio drum synth', () => {
  it('stays lazy/optional when AudioContext is unavailable', async () => {
    const engine = new BrowserAudioEngine(() => null);
    expect(engine.ensureContext()).toBeNull();
    expect(await engine.play()).toEqual({ success: false, state: 'unsupported', error: 'This browser cannot play audio (no Web Audio support).' });
    expect(engine.stop()).toEqual({ success: true });
  });

  it('stays silent with 0 tracks, schedules kick/hat steps once tracks are synced, and cleans up on stop()', async () => {
    const { ctx, oscNodes, bufferNodes } = createMockAudioContext();
    const engine = new BrowserAudioEngine(() => ctx as unknown as AudioContext);
    engine.setTempo(120);
    engine.setTimeSignature(3);

    // 0 tracks -> silent on play
    await engine.play();
    expect(oscNodes.length).toBe(0);
    expect(bufferNodes.length).toBe(0);
    engine.stop();

    // Sync drum tracks WITH stored MIDI clips -> Step 0 triggers kick (osc) + hat (buffer)
    engine.syncTracks([
      {
        id: 'trk-kick',
        pluginId: 'drum-machine',
        role: 'kicks',
        midiNotes: [{ pitch: 36, velocity: 110, startBeat: 0, durationBeats: 0.25 }],
      },
      {
        id: 'trk-hat',
        pluginId: 'drum-machine',
        role: 'hats',
        midiNotes: [{ pitch: 42, velocity: 100, startBeat: 0, durationBeats: 0.25 }],
      },
    ]);
    const res = await engine.play();
    expect(res).toEqual({ success: true, state: 'running' });
    // Step 0 triggers kick (osc) + hat (buffer)
    expect(oscNodes.length).toBeGreaterThanOrEqual(1);
    expect(bufferNodes.length).toBeGreaterThanOrEqual(1);
    expect(oscNodes[0].start).toHaveBeenCalled();

    // Seek in 3/4 wraps at 12 steps (3 beats * 4)
    expect(engine.seek(3)).toEqual({ success: true, positionBeats: 3 });

    // Stop immediately silences & disconnects active scheduled nodes and resets position
    engine.stop();
    expect(engine.getState().playing).toBe(false);
    expect(engine.getState().positionBeats).toBe(0);
    for (const osc of oscNodes) {
      expect(osc.stop).toHaveBeenCalledWith(0);
      expect(osc.disconnect).toHaveBeenCalled();
    }
    for (const buf of bufferNodes) {
      expect(buf.stop).toHaveBeenCalledWith(0);
      expect(buf.disconnect).toHaveBeenCalled();
    }
  });

  it('gates voices on master mute and per-track mute/solo/pan', async () => {
    const { ctx, oscNodes, bufferNodes, pannerNodes } = createMockAudioContext();
    const engine = new BrowserAudioEngine(() => ctx as unknown as AudioContext);

    // Master mute prevents scheduling any sound nodes on play
    engine.setMuted(true);
    await engine.play();
    expect(oscNodes.length).toBe(0);
    expect(bufferNodes.length).toBe(0);
    engine.stop();

    // Unmute master, solo kick track with pan -0.5 -> kick plays panned, hat/snare muted
    engine.setMuted(false);
    engine.syncTracks([
      {
        id: 'trk-kick',
        pluginId: 'drum-machine',
        role: 'kicks',
        pan: -0.5,
        solo: true,
        midiNotes: [{ pitch: 36, velocity: 110, startBeat: 0, durationBeats: 0.25 }],
      },
      {
        id: 'trk-hat',
        pluginId: 'drum-machine',
        role: 'hats',
        muted: true,
        midiNotes: [{ pitch: 42, velocity: 100, startBeat: 0, durationBeats: 0.25 }],
      },
    ]);

    await engine.play();
    expect(oscNodes.length).toBeGreaterThanOrEqual(1);
    expect(bufferNodes.length).toBe(0);
    // masterPan + voice panner for kick (-0.5)
    expect(pannerNodes.some((p) => p.pan.value === -0.5)).toBe(true);
    engine.stop();
  });
});
