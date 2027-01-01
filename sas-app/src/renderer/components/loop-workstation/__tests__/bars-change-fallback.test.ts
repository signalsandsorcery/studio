import { describe, it, expect, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { applyLocalBarsChange, chordsFillScene, shouldFallbackToLocalBars, withChordAt } from '../bars-change-fallback';

describe('bars-change-fallback (signed-out browser mode local bars resize)', () => {
  const browserShim = { __isBrowserShim: true };
  const desktopApi = {};

  it('is taken only on Web, and only when somebody has to sign in', () => {
    expect(shouldFallbackToLocalBars(browserShim, 'SIGNED_OUT')).toBe(true);
    expect(shouldFallbackToLocalBars(browserShim, 'LIMIT')).toBe(false);
    expect(shouldFallbackToLocalBars(browserShim, undefined)).toBe(false);
    expect(shouldFallbackToLocalBars(desktopApi, 'SIGNED_OUT')).toBe(false);
  });

  it('updates local scene bars, service, and state when setBars succeeds', async () => {
    const setBars = jest.fn(async () => ({ success: true }));
    const updateServiceBars = jest.fn();
    const onChordsCleared = jest.fn();
    const applyStateBars = jest.fn();
    const onErrorToast = jest.fn();

    const ok = await applyLocalBarsChange({
      sceneId: 'scene-1',
      bars: 8,
      setBars,
      updateServiceBars,
      applyStateBars,
      onChordsCleared,
      onErrorToast,
    });

    expect(ok).toBe(true);
    expect(setBars).toHaveBeenCalledWith('scene-1', 8);
    expect(updateServiceBars).toHaveBeenCalledWith('scene-1', 8, false);
    expect(applyStateBars).toHaveBeenCalledWith('scene-1', 8, false);
    expect(onChordsCleared).not.toHaveBeenCalled();
    expect(onErrorToast).not.toHaveBeenCalled();

    const clearing = jest.fn(async () => ({ success: true, chordProgressionCleared: true }));
    expect(await applyLocalBarsChange({ sceneId: 'scene-1', bars: 2, setBars: clearing, updateServiceBars, applyStateBars, onChordsCleared }))
      .toBe(true);
    expect(updateServiceBars).toHaveBeenLastCalledWith('scene-1', 2, true);
    expect(applyStateBars).toHaveBeenLastCalledWith('scene-1', 2, true);
    expect(onChordsCleared).toHaveBeenCalledTimes(1);
  });

  it('shows error toast and skips state update if setBars fails', async () => {
    const setBars = jest.fn(async () => ({ success: false, error: 'Storage full' }));
    const updateServiceBars = jest.fn();
    const applyStateBars = jest.fn();
    const onErrorToast = jest.fn();

    const ok = await applyLocalBarsChange({
      sceneId: 'scene-1',
      bars: 8,
      setBars,
      updateServiceBars,
      applyStateBars,
      onErrorToast,
    });

    expect(ok).toBe(false);
    expect(updateServiceBars).not.toHaveBeenCalled();
    expect(applyStateBars).not.toHaveBeenCalled();
    expect(onErrorToast).toHaveBeenCalledWith('Set Bars Failed', 'Storage full');
  });

  it('wires shouldFallbackToLocalBars into LoopWorkstation.tsx', () => {
    const lwPath = path.resolve(__dirname, '../../LoopWorkstation.tsx');
    const src = fs.readFileSync(lwPath, 'utf8');
    expect(src).toContain('shouldFallbackToLocalBars(window.electronAPI');
    expect(src).toContain('await applyLocalBarsChange(');
  });
});

describe('chordsFillScene', () => {
  it.each<[string | null | undefined, number]>([['4/4', 4], [null, 4], [undefined, 4], ['3/4', 3], ['6/8', 6]])('in %s a bar has %i chords, and one too few or too many is refused', (meter, inBar) => {
    for (const bars of [2, 4, 8, 16]) {
      expect(chordsFillScene(Array(bars * inBar).fill('C:maj'), bars, meter)).toBe(true);
      expect(chordsFillScene(Array(bars * inBar - 1).fill('C:maj'), bars, meter)).toBe(false);
      expect(chordsFillScene(Array(bars * inBar + 1).fill('C:maj'), bars, meter)).toBe(false);
    }
  });
});

describe('withChordAt', () => {
  it.each<[string | null, number]>([['4/4', 4], [null, 4], ['3/4', 3], ['6/8', 6]])('in %s, where a bar has %i beats, only the beat that was pressed gets the chord', (meter, inBar) => {
    const chords = Array.from({ length: 4 * inBar }, (_, i) => `was ${i}`);
    for (const beat of [0, inBar - 1]) {
      const changed = withChordAt(chords, 1, 'C:maj', meter, [beat, beat + 1]);
      expect(changed.flatMap((chord, i) => (chord === chords[i] ? [] : [i]))).toEqual([inBar + beat]);
    }
    expect(withChordAt(chords, 3, 'C:maj', meter).flatMap((chord, i) => (chord === 'C:maj' ? [i] : []))).toEqual(Array.from({ length: inBar }, (_, i) => 3 * inBar + i));
  });
});
