/** A scene as a file on Web: which tracks it holds, and its level. The sound itself is tests/e2e-web/scene-export.spec.ts. */
import { decodeSamples, parseWavHeader } from '../../../shared/audio/loop-wav';
import { exportedTracks, exportSceneFile, sceneWav } from '../browserSceneExport';

const track = (id: string, altGroupId?: string, altGroupOrder?: number, muted = false) => ({ id, altGroupId, altGroupOrder, muted });
const ids = (tracks: ReturnType<typeof track>[]) => exportedTracks(tracks).map((t) => t.id);

describe('the tracks in the file', () => {
  it('are all of them, muted ones too, as on Desktop', () => {
    expect(ids([track('a'), track('b', undefined, undefined, true)])).toEqual(['a', 'b']);
  });
  it('hold one alternative of each group: the first that is not muted', () => {
    expect(ids([track('a', 'g', 0, true), track('b', 'g', 1), track('b2', 'g', 1), track('c', 'g', 2), track('d', 'h', 5)])).toEqual(['b', 'b2', 'd']);
    expect(ids([track('a', 'g', 0, true), track('b', 'g', 1, true)])).toEqual(['a']);
  });
});

describe('the level of the file', () => {
  const tone = (amplitude: number) => Float32Array.from({ length: 48000 }, (_, i) => amplitude * Math.sin(i / 10));
  const read = (wav: Uint8Array) => {
    const fmt = parseWavHeader(wav);
    const samples = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
    return { fmt, db: 10 * Math.log10(samples.reduce((sum, x) => sum + x * x, 0) / samples.length), peak: samples.reduce((max, x) => Math.max(max, Math.abs(x)), 0) };
  };
  it('is -14 dB for a quiet and a loud scene alike, in 24-bit stereo', () => {
    for (const amplitude of [0.01, 0.9]) {
      const { fmt, db } = read(sceneWav(tone(amplitude), tone(amplitude), 0));
      expect(fmt).toMatchObject({ audioFormat: 1, channels: 2, sampleRate: 48000, bitsPerSample: 24, dataSize: 48000 * 6 });
      expect(Math.abs(db + 14)).toBeLessThan(0.1);
    }
  });
  it("has the scene's level on top, and never passes the ceiling", () => {
    expect(read(sceneWav(tone(0.5), tone(0.5), -6)).db).toBeCloseTo(-20, 1);
    const click = new Float32Array(48000);
    click[100] = 0.5;
    expect(read(sceneWav(click, click, 0)).peak).toBeCloseTo(10 ** (-0.3 / 20), 4);
  });
  it('refuses a sound that is no number', () => {
    expect(() => sceneWav(Float32Array.of(NaN), Float32Array.of(0), 0)).toThrow('could not be worked out');
  });
});

it('says why there is no file', async () => {
  const settled = jest.fn(async () => undefined);
  const scene = { id: 's', name: 'S' } as never;
  expect(await exportSceneFile({ settled, read: () => null }, { sceneId: 's' })).toEqual({ success: false, error: 'Scene not found.' });
  expect(await exportSceneFile({ settled, read: () => ({ scene, tracks: [], bpm: 120 }) }, { sceneId: 's' })).toEqual({ success: false, error: 'This scene has no tracks.' });
  expect(settled).toHaveBeenCalledTimes(2);
});
