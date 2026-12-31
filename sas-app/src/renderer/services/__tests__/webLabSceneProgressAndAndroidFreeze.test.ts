import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { createBrowserShimFallbacks } from '../browserShimFallbacks';
import { LoopProjectServiceCore } from '../../../music-engine/services/loop-project-service';
import { stemWav } from '../browserFreezeRender';
import { decodeStemWavBuffer } from '../browserFreezePlayback';
import { copyArrangement, createBrowserArrangement } from '../browserArrangement';
import { activeProjectKey, BrowserProjectSession } from '../browserProjectSession';
import { loadProjectState, saveProjectState } from '../browserProjectPersistence';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { chordForService } from '../../../shared/sasplay/song-bridge';
import { asArrangementId, seedDoc } from '@signalsandsorcery/arranger-contract';
import type { BrowserAudioEngine } from '../browserAudioEngine';

type TestableLoopService = {
  currentProject: unknown;
  isPlaying: boolean;
  lastTransportTimestamp: number;
  transportPollInterval?: ReturnType<typeof setInterval> | null;
  emit: (event: string, ...args: unknown[]) => void;
  setPlayingSceneId: (id: string | null) => void;
  pollTransportState: () => Promise<void>;
};

describe('D-1105 / S-1389 & S-1390: Web Lab 8-bar queued handover progress & Android IEEE-float stem decoding', () => {
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('S-1389: 8-bar Scene A -> queued Scene B highlights Bars 1..8 accurately (never Bar 1 on Bar 7) and highlights Scene B Bar 1 immediately on handover', async () => {
    let positionBeats = 0;
    const fallbacks = createBrowserShimFallbacks({
      getAuthToken: async () => null,
      getTransportState: () => ({
        playing: true,
        bpm: 120,
        positionBeats,
        beatsPerBar: 4,
      }),
      getActiveProjectId: () => 'proj-8bar',
    });

    let ts = 100;
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      system: {
        getTransportState: async () => {
          const res = await fallbacks.namespaces.system.getTransportState();
          return { ...res, timestamp: ++ts };
        },
      },
    };

    const svc = Object.create(LoopProjectServiceCore.prototype) as TestableLoopService;
    const emit = jest.fn();
    svc.emit = emit as unknown as TestableLoopService['emit'];
    // Active scene already moved to Scene B when the user clicked Scene B to queue it while Scene A plays.
    svc.currentProject = {
      id: 'proj-8bar',
      activeSceneId: 'scene-b',
      scenes: [
        { id: 'scene-a', bars: 8 },
        { id: 'scene-b', bars: 8 },
      ],
    };
    svc.isPlaying = true;
    svc.lastTransportTimestamp = 0;
    svc.setPlayingSceneId('scene-a');

    const latestProgress = (): number => {
      const calls = emit.mock.calls.filter((c) => c[0] === 'playback-position-updated');
      return calls[calls.length - 1]?.[1] as number;
    };

    // Walk every single bar 1..8 of Scene A while Scene B is queued (early, middle, and late within each bar)
    for (let bar = 1; bar <= 8; bar++) {
      for (const offsetInBar of [0.05, 1.75, 3.85]) {
        positionBeats = (bar - 1) * 4 + offsetInBar;
        await svc.pollTransportState();
        expect(latestProgress()).toBeCloseTo(bar / 8, 6);
      }
    }

    // Loop boundary handover to Scene B at 0.05 beats (start of Scene B Bar 1):
    // setPlayingSceneId triggers an immediate refresh when polling is active, and Bar 1 (1/8) is lit immediately!
    positionBeats = 0.05;
    svc.transportPollInterval = 1 as unknown as ReturnType<typeof setInterval>;
    emit.mockClear();
    svc.setPlayingSceneId('scene-b');
    await new Promise((r) => setTimeout(r, 10));
    svc.transportPollInterval = null;

    expect(latestProgress()).toBeCloseTo(1 / 8, 6);

    // Scene B Bar 2 begins only once positionBeats crosses 4.0 beats
    positionBeats = 4.1;
    await svc.pollTransportState();
    expect(latestProgress()).toBeCloseTo(2 / 8, 6);
  });

  it('S-1390: decodeStemWavBuffer decodes 32-bit IEEE-float WAV stems purely in JS and resamples 48kHz -> 44.1kHz when Android decodeAudioData rejects format tag 3', async () => {
    const srcFrames = 4800; // 100 ms @ 48 kHz
    const ch0 = new Float32Array(srcFrames);
    const ch1 = new Float32Array(srcFrames);
    for (let i = 0; i < srcFrames; i++) {
      ch0[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.75;
      ch1[i] = Math.cos((2 * Math.PI * 220 * i) / 48000) * 0.5;
    }
    const fakeAudioBuffer = {
      sampleRate: 48000,
      length: srcFrames,
      numberOfChannels: 2,
      getChannelData: (c: number) => (c === 0 ? ch0 : ch1),
    } as unknown as AudioBuffer;

    const wavBytes = stemWav(fakeAudioBuffer);

    // Mock an Android 44.1 kHz AudioContext whose native decodeAudioData rejects 32-bit IEEE float WAVs
    const decodeAudioData = jest.fn(async () => {
      throw new Error('DOMException: Unable to decode audio data (WAVE_FORMAT_IEEE_FLOAT unsupported)');
    });
    const androidCtx = {
      sampleRate: 44100,
      decodeAudioData,
      createBuffer: (channels: number, length: number, sampleRate: number) => {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return {
          numberOfChannels: channels,
          length,
          sampleRate,
          getChannelData: (c: number) => data[c],
        } as unknown as AudioBuffer;
      },
    } as unknown as BaseAudioContext;

    const decoded = await decodeStemWavBuffer(androidCtx, wavBytes);
    expect(decodeAudioData).not.toHaveBeenCalled();
    expect(decoded.numberOfChannels).toBe(2);
    expect(decoded.sampleRate).toBe(44100);
    expect(decoded.length).toBe(4410);

    let peakL = 0;
    let peakR = 0;
    const outL = decoded.getChannelData(0);
    const outR = decoded.getChannelData(1);
    for (let i = 0; i < decoded.length; i++) {
      peakL = Math.max(peakL, Math.abs(outL[i]));
      peakR = Math.max(peakR, Math.abs(outR[i]));
    }
    expect(peakL).toBeGreaterThan(0.74);
    expect(peakL).toBeLessThanOrEqual(0.76);
    expect(peakR).toBeGreaterThan(0.49);
    expect(peakR).toBeLessThanOrEqual(0.51);
  });

  it('D-1106: chordForService normalizes A:flatmaj7 -> Abmaj7, E:flatmaj7 -> Ebmaj7, and F:sharpmin7 -> F#m7', () => {
    expect(chordForService('A:flatmaj7')).toBe('Abmaj7');
    expect(chordForService('E:flatmaj7')).toBe('Ebmaj7');
    expect(chordForService('F:sharpmin7')).toBe('F#m7');
    expect(chordForService('G:7alt')).toBe('G7alt');
    expect(chordForService('C:min7')).toBe('Cm7');
  });

  it('D-1106: copyArrangement preserves auto-<projectId> and BrowserArrangement self-heals pre-Save-As UUID arrangements after Compose track regeneration & Scene 2 addition', async () => {
    localStorage.clear();
    const oldPid = 'browser-init-1';
    const newPid = '0b9da2ce-be9a-40ea-a7f3-c5004248183a';
    localStorage.setItem(activeProjectKey, newPid);
    const store = getBrowserPluginStateStore();
    store.clearTracksAndSceneData();
    const session = new BrowserProjectSession(() => newPid);

    const oldAuto = seedDoc(
      {
        scenes: [{ id: 'scene-1' as never, name: 'BeatA', loopBars: 8, meter: '4/4' }],
        tracks: [{ id: 'deleted-track-old' as never, homeSceneId: 'scene-1' as never, name: 'Old Kick', panelId: '@signalsandsorcery/drum-generator' }],
      },
      null,
      { projectId: oldPid, arrangementId: asArrangementId(`auto-${oldPid}`), name: 'Slow groove test' },
    );

    // 1. New copyArrangement keeps auto-<newPid> instead of stamping a non-auto UUID
    const copied = copyArrangement(oldAuto, newPid);
    expect(String(copied.id)).toBe(`auto-${newPid}`);

    // 2. Simulate an ALREADY-broken project saved on an Android phone before this fix (random UUID + deleted track + new BeatB scene)
    const legacyBrokenArrangement = {
      ...oldAuto,
      projectId: newPid,
      id: asArrangementId('99999999-1111-4444-8888-abcdefabcdef'),
    };
    saveProjectState({
      projectId: newPid,
      bpm: 88,
      activeSceneId: 'scene-2',
      scenes: {
        'scene-1': { id: 'scene-1', name: 'BeatA', bars: 8, timeSignature: '4/4', key: { tonic: 'C', mode: 'minor' }, chords: ['C:min7', 'C:min7', 'C:min7', 'C:min7', 'A:flatmaj7', 'A:flatmaj7', 'A:flatmaj7', 'A:flatmaj7'], updatedAt: new Date().toISOString() },
        'scene-2': { id: 'scene-2', name: 'BeatB', bars: 8, timeSignature: '4/4', key: { tonic: 'C', mode: 'major' }, chords: [], updatedAt: new Date().toISOString() },
      },
      arrangement: legacyBrokenArrangement,
      updatedAt: new Date().toISOString(),
    });
    store.addTrack('@signalsandsorcery/drum-generator', { id: 't-a', name: 'Kick A', role: 'kick', sceneId: 'scene-1', contentType: 'midi', volume: 80, pan: 0 });
    store.save('@signalsandsorcery/drum-generator', 'track:t-a:midi', { notes: [{ pitch: 36, startBeat: 0, durationBeats: 0.5, velocity: 100 }] }, 'scene-1');
    store.addTrack('@signalsandsorcery/synth-generator', { id: 't-b', name: 'Lead B', role: 'lead', sceneId: 'scene-2', contentType: 'midi', volume: 80, pan: 0 });
    store.save('@signalsandsorcery/synth-generator', 'track:t-b:midi', { notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }] }, 'scene-2');

    const fakeEngine = {
      setArranger: () => undefined,
      getState: () => ({ playing: false, bpm: 88, positionBeats: 0, beatsPerBar: 4 }),
      contextNow: () => null,
      soundRate: () => 48000,
    } as unknown as BrowserAudioEngine;

    const arr = createBrowserArrangement(session, fakeEngine, {
      songName: () => 'Slow groove test',
      setSceneLevels: async () => ({ success: true }),
      account: {
        signedIn: async () => true,
        request: async () => new Response('{}', { status: 200 }),
        origin: () => 'https://signalsandsorceryapi.com',
      },
    });

    const list = await arr.transitions.list();
    expect(list.ok).toBe(true);
    if (list.ok) {
      expect(list.data.pairs).toHaveLength(2);
      expect(list.data.pairs.map((p) => `${p.from}->${p.to}`)).toEqual(['BeatA->BeatB', 'BeatB->BeatA']);
      expect(list.data.notInSong).toEqual([]);
    }
    const healed = loadProjectState(newPid);
    expect(String(healed.arrangement?.id)).toBe(`auto-${newPid}`);
  });
});
