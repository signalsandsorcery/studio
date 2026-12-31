import { describe, it, expect, jest, afterEach, beforeEach } from '@jest/globals';
import {
  buildMetronomeClickWav,
  buildMetronomeClickZones,
  METRONOME_BEAT_GAIN,
  METRONOME_BEAT_HZ,
  METRONOME_BEAT_NOTE,
  METRONOME_CLICK_DURATION_SEC,
  METRONOME_CLICK_FLOOR_GAIN,
  METRONOME_DOWNBEAT_GAIN,
  METRONOME_DOWNBEAT_HZ,
  METRONOME_DOWNBEAT_NOTE,
  METRONOME_STORAGE_KEY,
  readMetronomePreference,
  scheduleMetronomeClick,
  toggleMetronomeState,
  writeMetronomePreference,
} from '../browserMetronome';
import { BrowserAudioEngine } from '../browserAudioEngine';

function createMockCtx() {
  const oscs: Array<{
    type: string;
    freq: number;
    gainVal: number;
    rampTarget: number | null;
    rampTime: number | null;
    startAt: number | null;
    stopAt: number | null;
    disconnected: boolean;
    triggerEnded: () => void;
  }> = [];

  const ctx = {
    state: 'running' as AudioContextState,
    sampleRate: 48000,
    currentTime: 0,
    destination: { id: 'dest' },
    resume: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
    createGain: () => {
      const latest = oscs[oscs.length - 1];
      return {
        gain: {
          value: 1,
          setValueAtTime: jest.fn((v: number) => {
            if (latest) latest.gainVal = v;
          }),
          exponentialRampToValueAtTime: jest.fn((v: number, t: number) => {
            if (latest) {
              latest.rampTarget = v;
              latest.rampTime = t;
            }
          }),
          linearRampToValueAtTime: jest.fn(),
        },
        connect: jest.fn(),
        disconnect: jest.fn(),
      };
    },
    createStereoPanner: () => ({
      pan: { value: 0, setValueAtTime: jest.fn() },
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createChannelSplitter: () => ({ connect: jest.fn(), disconnect: jest.fn() }),
    createAnalyser: () => ({
      fftSize: 256,
      getFloatTimeDomainData: jest.fn(),
      connect: jest.fn(),
      disconnect: jest.fn(),
    }),
    createBuffer: () => ({ getChannelData: () => new Float32Array(12000) }),
    createOscillator: () => {
      const rec = {
        type: '',
        freq: 0,
        gainVal: 0,
        rampTarget: null as number | null,
        rampTime: null as number | null,
        startAt: null as number | null,
        stopAt: null as number | null,
        disconnected: false,
        triggerEnded: () => {},
      };
      oscs.push(rec);
      const node = {
        get type() {
          return rec.type;
        },
        set type(v: string) {
          rec.type = v;
        },
        frequency: {
          value: 440,
          setValueAtTime: jest.fn((f: number) => {
            rec.freq = f;
          }),
        },
        connect: jest.fn(),
        disconnect: jest.fn(() => {
          rec.disconnected = true;
        }),
        start: jest.fn((when: number = 0) => {
          rec.startAt = when;
        }),
        stop: jest.fn((when: number = 0) => {
          rec.stopAt = when;
        }),
        onended: null as (() => void) | null,
      };
      rec.triggerEnded = () => {
        if (typeof node.onended === 'function') node.onended();
      };
      return node;
    },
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

  return {
    ctx: ctx as unknown as AudioContext,
    out: { id: 'out' } as unknown as AudioNode,
    oscs,
  };
}

describe('browserMetronome', () => {
  const engines: BrowserAudioEngine[] = [];

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    while (engines.length > 0) {
      engines.pop()?.reset();
    }
  });

  it('schedules accented downbeat at 1200 Hz and beat at 800 Hz with 25ms sine envelope', () => {
    const { ctx, out, oscs } = createMockCtx();

    expect(scheduleMetronomeClick(ctx, out, { when: 0.5, isDownbeat: true })).toBe(1);
    expect(scheduleMetronomeClick(ctx, out, { when: 1.0, isDownbeat: false })).toBe(1);

    expect(oscs[0].type).toBe('sine');
    expect(oscs[0].freq).toBe(METRONOME_DOWNBEAT_HZ);
    expect(oscs[0].rampTime).toBeCloseTo(0.5 + METRONOME_CLICK_DURATION_SEC, 5);
    expect(oscs[0].gainVal).toBeGreaterThan(oscs[1].gainVal);

    expect(oscs[1].type).toBe('sine');
    expect(oscs[1].freq).toBe(METRONOME_BEAT_HZ);
    expect(oscs[1].rampTime).toBeCloseTo(1.0 + METRONOME_CLICK_DURATION_SEC, 5);

    oscs[0].triggerEnded();
    expect(oscs[0].disconnected).toBe(true);
  });

  it('handles NaN/out-of-range parameters and missing context safely', () => {
    const { ctx, out, oscs } = createMockCtx();
    expect(scheduleMetronomeClick(null, out)).toBe(0);
    expect(scheduleMetronomeClick(ctx, null)).toBe(0);
    expect(scheduleMetronomeClick(ctx, out, { when: -1 })).toBe(0);
    expect(scheduleMetronomeClick(ctx, out, { when: Number.NaN })).toBe(0);
    expect(scheduleMetronomeClick(ctx, out, { gain: 0 })).toBe(0);
    expect(oscs).toHaveLength(0);

    expect(
      scheduleMetronomeClick(ctx, out, {
        when: 0.1,
        isDownbeat: true,
        gain: 5,
        durationSec: 10,
        downbeatHz: Number.NaN,
      }),
    ).toBe(1);
    expect(oscs[0].gainVal).toBe(1);
    expect(oscs[0].freq).toBe(METRONOME_DOWNBEAT_HZ);
    expect(oscs[0].rampTime).toBeCloseTo(0.1 + 0.25, 5);
  });

  it('defaults metronome to off in BrowserAudioEngine (0-track Play stays silent)', async () => {
    const { ctx, oscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    expect(engine.isMetronomeEnabled()).toBe(false);
    engine.syncTracks([]);
    await engine.play();
    engine.stop();

    expect(oscs).toHaveLength(0);
  });

  it('schedules downbeat click when metronome is explicitly enabled', async () => {
    const { ctx, oscs } = createMockCtx();
    const engine = new BrowserAudioEngine(() => ctx);
    engines.push(engine);

    expect(engine.setMetronomeEnabled(true)).toEqual({ success: true, enabled: true });
    expect(engine.isMetronomeEnabled()).toBe(true);
    engine.syncTracks([]);
    await engine.play();
    engine.stop();

    expect(oscs.some((o) => o.freq === METRONOME_DOWNBEAT_HZ)).toBe(true);
  });

  it('toggles on/off and persists preference across engine reload', async () => {
    const { ctx, oscs } = createMockCtx();
    const first = new BrowserAudioEngine(() => ctx);
    engines.push(first);

    expect(first.isMetronomeEnabled()).toBe(false);
    expect(first.toggleMetronome()).toEqual({ success: true, enabled: true, persisted: true });
    expect(localStorage.getItem(METRONOME_STORAGE_KEY)).toBe('1');

    // Simulate reload with a fresh engine instance reading persisted preference
    const reloaded = new BrowserAudioEngine(() => ctx);
    engines.push(reloaded);
    expect(reloaded.isMetronomeEnabled()).toBe(true);

    // Toggle back off -> persists '0' and produces zero clicks
    expect(reloaded.toggleMetronome()).toEqual({ success: true, enabled: false, persisted: true });
    expect(localStorage.getItem(METRONOME_STORAGE_KEY)).toBe('0');
    reloaded.syncTracks([]);
    await reloaded.play();
    reloaded.stop();
    expect(oscs).toHaveLength(0);
  });

  it('handles localStorage errors safely without throwing', () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readMetronomePreference(throwingStorage)).toBe(false);
    expect(writeMetronomePreference(true, throwingStorage)).toBe(false);
    expect(toggleMetronomeState(false, throwingStorage)).toEqual({
      enabled: true,
      persisted: false,
    });
  });

  describe('buildMetronomeClickWav / buildMetronomeClickZones', () => {
    function readAscii(view: DataView, offset: number, len: number): string {
      let out = '';
      for (let i = 0; i < len; i++) out += String.fromCharCode(view.getUint8(offset + i));
      return out;
    }

    function readSamples(bytes: ArrayBuffer): { sampleRate: number; samples: number[] } {
      const view = new DataView(bytes);
      expect(readAscii(view, 0, 4)).toBe('RIFF');
      expect(readAscii(view, 8, 4)).toBe('WAVE');
      expect(readAscii(view, 12, 4)).toBe('fmt ');
      expect(view.getUint16(20, true)).toBe(1); // PCM
      expect(view.getUint16(22, true)).toBe(1); // mono
      const sampleRate = view.getUint32(24, true);
      expect(view.getUint16(34, true)).toBe(16); // 16-bit
      expect(readAscii(view, 36, 4)).toBe('data');
      const dataSize = view.getUint32(40, true);
      expect(view.getUint32(4, true)).toBe(36 + dataSize);
      expect(bytes.byteLength).toBe(44 + dataSize);
      const count = dataSize / 2;
      const samples = Array.from({ length: count }, (_, i) => view.getInt16(44 + i * 2, true) / 32767);
      return { sampleRate, samples };
    }

    function dftMagnitude(samples: number[], sampleRate: number, freqHz: number): number {
      let re = 0;
      let im = 0;
      for (let i = 0; i < samples.length; i++) {
        const angle = (2 * Math.PI * freqHz * i) / sampleRate;
        re += samples[i] * Math.cos(angle);
        im -= samples[i] * Math.sin(angle);
      }
      return Math.hypot(re, im);
    }

    it('synthesizes valid 48 kHz mono PCM WAVs at exact 1200 Hz and 800 Hz with exponential decay', () => {
      const cases = [
        { freqHz: METRONOME_DOWNBEAT_HZ, flatHz: 1174.66, peakGain: METRONOME_DOWNBEAT_GAIN },
        { freqHz: METRONOME_BEAT_HZ, flatHz: 783.99, peakGain: METRONOME_BEAT_GAIN },
      ];
      for (const { freqHz, flatHz, peakGain } of cases) {
        const wav = buildMetronomeClickWav({
          sampleRate: 48000,
          freqHz,
          peakGain,
          durationSec: METRONOME_CLICK_DURATION_SEC,
        });
        const { sampleRate, samples } = readSamples(wav);
        expect(sampleRate).toBe(48000);
        expect(samples).toHaveLength(1200);
        expect(samples[samples.length - 1]).toBe(0);

        // First quarter-period sample (t = 1 / (4 * freqHz)) has already decayed slightly.
        const tQuarter = 1 / (4 * freqHz);
        const expectedPeak = peakGain * Math.exp(
          (-tQuarter * Math.log(peakGain / METRONOME_CLICK_FLOOR_GAIN)) / METRONOME_CLICK_DURATION_SEC,
        );
        const peak = samples.reduce((m, s) => Math.max(m, Math.abs(s)), 0);
        expect(Math.abs(peak - expectedPeak)).toBeLessThan(0.002);

        // Near the end, envelope has decayed close to METRONOME_CLICK_FLOOR_GAIN / peakGain
        const tailPeak = samples.slice(1100, 1199).reduce((m, s) => Math.max(m, Math.abs(s)), 0);
        expect(tailPeak).toBeLessThan(peakGain * 0.005);
        expect(tailPeak).toBeGreaterThan(METRONOME_CLICK_FLOOR_GAIN * 0.25);

        // Exact target frequency exceeds the ~35-cent flat MIDI pitch, and
        // positive-going zero-crossings match freqHz (not the flat MIDI pitch).
        expect(dftMagnitude(samples, sampleRate, freqHz)).toBeGreaterThan(
          dftMagnitude(samples, sampleRate, flatHz),
        );
        const crossings: number[] = [];
        for (let i = 1; i < 1100; i++) {
          if (samples[i - 1] <= 0 && samples[i] > 0) {
            const frac = -samples[i - 1] / (samples[i] - samples[i - 1]);
            crossings.push(i - 1 + frac);
          }
        }
        expect(crossings.length).toBeGreaterThan(10);
        const avgPeriodSamples =
          (crossings[crossings.length - 1] - crossings[0]) / (crossings.length - 1);
        const measuredHz = sampleRate / avgPeriodSamples;
        expect(Math.abs(measuredHz - freqHz)).toBeLessThan(1);
      }
    });

    it('builds two non-overlapping sampler zones for downbeat (86) and beat (79)', () => {
      const zones = buildMetronomeClickZones(48000);
      expect(zones).toHaveLength(2);
      expect(zones[0]).toMatchObject({
        low: METRONOME_DOWNBEAT_NOTE,
        high: METRONOME_DOWNBEAT_NOTE,
        root: METRONOME_DOWNBEAT_NOTE,
      });
      expect(zones[1]).toMatchObject({
        low: METRONOME_BEAT_NOTE,
        high: METRONOME_BEAT_NOTE,
        root: METRONOME_BEAT_NOTE,
      });
      expect(zones[0].low).not.toBe(zones[1].low);
      expect(readSamples(zones[0].bytes).samples).toHaveLength(1200);
      expect(readSamples(zones[1].bytes).samples).toHaveLength(1200);
    });
  });

  describe('SDK BrowserRecordingCalls & sas:metronome-changed integration', () => {
    it('dispatches sas:metronome-changed on setMetronomeEnabled and toggleMetronome and serves PluginHost getMetronome/setMetronome', async () => {
      const { BrowserRecordingCalls } = await import('../browserRecordingCalls');
      const { ctx } = createMockCtx();
      const engine = new BrowserAudioEngine(() => ctx);
      engines.push(engine);

      let notifications = 0;
      const onChanged = (): void => { notifications += 1; };
      window.addEventListener('sas:metronome-changed', onChanged);
      try {
        const calls = new BrowserRecordingCalls(
          {} as never,
          () => ({ sceneId: 's1', bpm: 120, bars: 4, timeSignature: '4/4', sampleRate: 48000 }),
          {
            isEnabled: () => engine.isMetronomeEnabled(),
            setEnabled: (enabled) => engine.setMetronomeEnabled(enabled).enabled,
          },
        );

        expect(calls.handles('getMetronome')).toBe(true);
        expect(calls.handles('setMetronome')).toBe(true);
        expect(await calls.invoke('recorder', 'getMetronome', [])).toEqual({ enabled: false, supported: true });

        expect(await calls.invoke('recorder', 'setMetronome', [true])).toEqual({ enabled: true, supported: true });
        expect(engine.isMetronomeEnabled()).toBe(true);
        expect(notifications).toBe(1);

        engine.toggleMetronome();
        expect(notifications).toBe(2);
        expect(await calls.invoke('recorder', 'getMetronome', [])).toEqual({ enabled: false, supported: true });

        await expect(calls.invoke('recorder', 'setMetronome', ['yes'])).rejects.toThrow(/true or false/);

        const unsupportedCalls = new BrowserRecordingCalls(
          {} as never,
          () => ({ sceneId: 's1', bpm: 120, bars: 4, timeSignature: '4/4', sampleRate: 48000 }),
        );
        expect(await unsupportedCalls.invoke('recorder', 'getMetronome', [])).toMatchObject({
          enabled: false,
          supported: false,
        });
        await expect(unsupportedCalls.invoke('recorder', 'setMetronome', [true])).rejects.toThrow(/no metronome/i);
      } finally {
        window.removeEventListener('sas:metronome-changed', onChanged);
      }
    });
  });
});
