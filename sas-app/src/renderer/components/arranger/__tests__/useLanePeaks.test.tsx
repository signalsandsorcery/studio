/**
 * The lanes' waveforms in the renderer (S-101): the reply merge keeps an
 * unchanged track's object (the timeline only redraws on a real change), and
 * the hook re-asks — sending the keys it holds — when the stems or the
 * playable layers change.
 */
import { act, renderHook } from '@testing-library/react';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';

import type { ArrangementPeaksReply, ArrangementPeaksRequest, ArrangementStemPeaks } from '../../../../shared/types/arrangement-editor.types';
import { EMPTY_PEAKS, PEAKS_REFRESH_MS, docLayerKey, mergePeaks, useLanePeaks } from '../useLanePeaks';

const peaks = (key: string, frames = 128): ArrangementStemPeaks => ({
  key,
  loopFrames: frames,
  sampleRate: 48000,
  levels: [{ samplesPerPeak: 64, min: new Float32Array(Math.ceil(frames / 64)), max: new Float32Array(Math.ceil(frames / 64)) }],
});

describe('mergePeaks', () => {
  it('adopts new peaks, keeps a `same` track\'s object, drops a track the reply lacks', () => {
    const one = mergePeaks(EMPTY_PEAKS, { tracks: { a: peaks('a1'), b: peaks('b1') } });
    expect(Object.keys(one.peaks)).toEqual(['a', 'b']);
    expect(one.keys).toEqual({ a: 'a1', b: 'b1' });

    const two = mergePeaks(one, { tracks: { a: { key: 'a1', same: true }, b: peaks('b2', 256) } });
    expect(two.peaks.a).toBe(one.peaks.a);
    expect(two.peaks.b.loopFrames).toBe(256);
    expect(two.keys.b).toBe('b2');

    const three = mergePeaks(two, { tracks: { a: { key: 'a1', same: true } } });
    expect(Object.keys(three.peaks)).toEqual(['a']);
  });

  it('nothing changed → the SAME state object (no redraw)', () => {
    const one = mergePeaks(EMPTY_PEAKS, { tracks: { a: peaks('a1') } });
    expect(mergePeaks(one, { tracks: { a: { key: 'a1', same: true } } })).toBe(one);
  });
});

const doc = (variants: Record<string, { sceneId: string; layers?: Record<string, unknown> }>): ArrangementDoc =>
  ({
    id: 'arr',
    variants: Object.fromEntries(Object.entries(variants).map(([id, v]) => [id, { id, lengthBars: 4, newLayers: 'on', layers: {}, ...v }])),
    instances: {},
  }) as unknown as ArrangementDoc;

describe('docLayerKey', () => {
  it('names the host scenes and guests — not lengths, fades or instances', () => {
    const a = docLayerKey(doc({ v1: { sceneId: 's1' }, v2: { sceneId: 's2', layers: { t9: { fadeInBeats: 4 } } } }));
    const b = docLayerKey(doc({ v2: { sceneId: 's2', layers: { t9: { fadeInBeats: 8 } } }, v1: { sceneId: 's1' } }));
    expect(a).toBe(b);
    expect(a).toContain('t:t9');
    expect(docLayerKey(doc({ v1: { sceneId: 's1' } }))).not.toBe(a);
    expect(docLayerKey(null)).toBe('');
  });
});

describe('useLanePeaks', () => {
  let getPeaks: jest.Mock<Promise<{ ok: true; data: ArrangementPeaksReply }>, [ArrangementPeaksRequest]>;
  let reply: ArrangementPeaksReply;

  beforeEach(() => {
    jest.useFakeTimers();
    reply = { tracks: { a: peaks('a1') } };
    getPeaks = jest.fn(async (_req: ArrangementPeaksRequest) => ({ ok: true as const, data: reply }));
    (window as unknown as { electronAPI: unknown }).electronAPI = { arrangement: { getPeaks } };
  });
  afterEach(() => {
    jest.useRealTimers();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  const flush = async (): Promise<void> => {
    await act(async () => {
      jest.advanceTimersByTime(PEAKS_REFRESH_MS + 1);
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('asks once the layers are known, then re-asks with its keys when the stems change', async () => {
    const d = doc({ v1: { sceneId: 's1' } });
    const { result, rerender } = renderHook(({ stems }: { stems: unknown }) => useLanePeaks('p1', d, stems), {
      initialProps: { stems: { a: 'stale' } as unknown },
    });
    expect(result.current).toBeNull();
    await flush();
    expect(getPeaks).toHaveBeenCalledTimes(1);
    expect(getPeaks.mock.calls[0][0]).toEqual({ have: {} });
    const first = result.current;
    expect(first?.['a' as never]).toMatchObject({ loopFrames: 128 });

    // A render finished (a new stems-status object): the hook sends what it holds.
    reply = { tracks: { a: { key: 'a1', same: true } } };
    rerender({ stems: { a: 'fresh' } });
    await flush();
    expect(getPeaks).toHaveBeenCalledTimes(2);
    expect(getPeaks.mock.calls[1][0]).toEqual({ have: { a: 'a1' } });
    expect(result.current).toBe(first); // unchanged → the same object
  });

  it('a burst of changes asks once (debounced)', async () => {
    const d = doc({ v1: { sceneId: 's1' } });
    const { rerender } = renderHook(({ stems }: { stems: unknown }) => useLanePeaks('p1', d, stems), { initialProps: { stems: {} as unknown } });
    for (let i = 0; i < 5; i++) rerender({ stems: { i } });
    await flush();
    expect(getPeaks).toHaveBeenCalledTimes(1);
  });

  it('without a project or a doc it never asks', async () => {
    renderHook(() => useLanePeaks(null, doc({ v1: { sceneId: 's1' } }), {}));
    renderHook(() => useLanePeaks('p1', null, {}));
    await flush();
    expect(getPeaks).not.toHaveBeenCalled();
  });
});
