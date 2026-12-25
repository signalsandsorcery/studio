import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ChordPreviewPlayer } from '../chord-preview-player';

const mockOpen = jest.fn<(context: unknown, id: string) => Promise<unknown>>();
jest.mock('../browserGrimoireControl', () => ({ usesGrimoire: () => true }));
jest.mock('../browserGrimoireSampler', () => ({ openTrackVoice: (context: unknown, id: string) => mockOpen(context, id) }));
jest.mock('../browserDiagnostics', () => ({ recordDiagnostic: () => undefined, observePreview: () => () => undefined }));

const newVoice = () => ({ node: { port: { postMessage: jest.fn() } }, fader: { output: { connect: jest.fn() } }, close: jest.fn() });
const newPlayer = (): ChordPreviewPlayer => new ChordPreviewPlayer({
  // No oscillator can be made here: asking for one would throw.
  audioContextFactory: () => ({
    state: 'running', currentTime: 1, sampleRate: 1000, destination: {},
    createGain: () => ({ gain: { value: 0 }, connect: () => undefined, disconnect: () => undefined }),
  }) as unknown as AudioContext,
});

describe('the chord preview on Web', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockOpen.mockReset();
    (window as unknown as { electronAPI: unknown }).electronAPI = { __isBrowserShim: true };
  });
  afterEach(() => {
    jest.useRealTimers();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it('gives the engine every note of every chord at its place, and lets go of the voice at the end', async () => {
    const voice = newVoice();
    mockOpen.mockResolvedValue(voice);
    const player = newPlayer();
    await player.play({ segments: [{ symbol: 'C:maj', startQn: 0, endQn: 2 }, { symbol: 'A:min', startQn: 2, endQn: 4 }], bpm: 120 });
    expect(mockOpen).toHaveBeenCalledWith(expect.anything(), 'keys-warm-ep');
    const [[{ type, notes }]] = voice.node.port.postMessage.mock.calls as unknown as [[{ type: string; notes: { id: number; key: number; frame: number; end: number }[] }]];
    expect(type).toBe('notes');
    expect(notes.map(({ key, frame, end }) => [key % 12, frame, end])).toEqual([[0, 1050, 2050], [4, 1050, 2050], [7, 1050, 2050], [9, 2050, 3050], [0, 2050, 3050], [4, 2050, 3050]]);
    expect(new Set(notes.map(({ id }) => id)).size).toBe(6);
    expect(voice.close).not.toHaveBeenCalled();
    jest.advanceTimersByTime(5000);
    expect([player.isPlaying(), voice.close.mock.calls.length]).toEqual([false, 1]);
  });

  it('lets go of a voice that comes after Stop, without a sound', async () => {
    const voice = newVoice();
    let came!: (voice: unknown) => void;
    mockOpen.mockReturnValue(new Promise((resolve) => { came = resolve; }));
    const player = newPlayer();
    const playing = player.play({ chords: ['C:maj'], bpm: 120 });
    player.stop();
    jest.useRealTimers();
    while (!mockOpen.mock.calls.length) await new Promise((turn) => { setTimeout(turn, 1); });
    came(voice);
    await playing;
    expect([player.isPlaying(), voice.close.mock.calls.length, voice.node.port.postMessage.mock.calls.length]).toEqual([false, 1, 0]);
  });
});
