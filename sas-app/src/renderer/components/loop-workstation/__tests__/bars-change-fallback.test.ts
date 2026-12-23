import { describe, it, expect, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { applyLocalBarsChange, shouldFallbackToLocalBars } from '../bars-change-fallback';

describe('bars-change-fallback (signed-out browser mode local bars resize)', () => {
  const browserShim = { __isBrowserShim: true };
  const desktopApi = {};

  it('triggers fallback only in browser mode on auth / no_token errors', () => {
    expect(
      shouldFallbackToLocalBars(
        browserShim,
        'Please sign in to use Signals & Sorcery AI features.',
        'no_token',
      ),
    ).toBe(true);
    expect(shouldFallbackToLocalBars(browserShim, 'unauthenticated', 'no_token')).toBe(true);
    expect(shouldFallbackToLocalBars(browserShim, 'Session expired', 'auth')).toBe(true);
    expect(
      shouldFallbackToLocalBars(browserShim, 'Please sign in to use Signals & Sorcery AI features.', undefined),
    ).toBe(true);

    // Non-auth errors in browser mode should NOT silently fall back
    expect(shouldFallbackToLocalBars(browserShim, 'Daily usage limit reached', 'quota')).toBe(false);
    expect(shouldFallbackToLocalBars(browserShim, 'Network timeout', 'network')).toBe(false);

    // Desktop mode should NOT fall back
    expect(
      shouldFallbackToLocalBars(
        desktopApi,
        'Please sign in to use Signals & Sorcery AI features.',
        'no_token',
      ),
    ).toBe(false);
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
