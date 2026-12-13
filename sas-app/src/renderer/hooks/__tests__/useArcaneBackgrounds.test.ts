/**
 * Tests for useArcaneBackgrounds hook
 */

import { renderHook } from '@testing-library/react';
import { useArcaneBackgrounds, _resetArcanePool } from '../useArcaneBackgrounds';
import { ARCANE_BACKGROUNDS } from '../../assets/arcane-backgrounds';

beforeEach(() => {
  _resetArcanePool();
});

describe('useArcaneBackgrounds', () => {
  it('returns a getBackgroundStyle function', () => {
    const { result } = renderHook(() => useArcaneBackgrounds());
    expect(typeof result.current.getBackgroundStyle).toBe('function');
  });

  it('returns a style object with --arcane-bg for known section IDs', () => {
    const { result } = renderHook(() => useArcaneBackgrounds());
    const style = result.current.getBackgroundStyle('scenes');
    expect(style).toHaveProperty('--arcane-bg');
    expect((style as Record<string, string>)['--arcane-bg']).toMatch(/^url\(/);
  });

  it('assigns unique images to different section IDs', () => {
    const { result } = renderHook(() => useArcaneBackgrounds());
    const ids = ['scenes', 'chords', '@signalsandsorcery/synth-generator', '@signalsandsorcery/loops', 'performance'];
    const urls = ids.map((id: string): string => {
      const style = result.current.getBackgroundStyle(id) as Record<string, string>;
      return style['--arcane-bg'];
    });

    // All should have values
    for (const url of urls) {
      expect(url).toBeTruthy();
    }

    // All must be unique — no two panes share the same background
    expect(new Set(urls).size).toBe(urls.length);
  });

  it('returns the same image for the same section ID across calls', () => {
    const { result } = renderHook(() => useArcaneBackgrounds());
    const style1 = result.current.getBackgroundStyle('scenes') as Record<string, string>;
    const style2 = result.current.getBackgroundStyle('scenes') as Record<string, string>;
    expect(style1['--arcane-bg']).toBe(style2['--arcane-bg']);
  });

  it('shares assignments across multiple hook instances', () => {
    const { result: hook1 } = renderHook(() => useArcaneBackgrounds());
    const { result: hook2 } = renderHook(() => useArcaneBackgrounds());

    // hook1 assigns 'scenes'
    const style1 = hook1.current.getBackgroundStyle('scenes') as Record<string, string>;
    // hook2 asks for 'scenes' — should get the same image
    const style2 = hook2.current.getBackgroundStyle('scenes') as Record<string, string>;
    expect(style1['--arcane-bg']).toBe(style2['--arcane-bg']);

    // hook2 assigns 'performance' — should be different from 'scenes'
    const style3 = hook2.current.getBackgroundStyle('performance') as Record<string, string>;
    expect(style3['--arcane-bg']).not.toBe(style1['--arcane-bg']);
  });

  it('returns empty style when pool is exhausted (no wrapping)', () => {
    const { result } = renderHook(() => useArcaneBackgrounds());
    // Exhaust all images
    for (let i = 0; i < ARCANE_BACKGROUNDS.length; i++) {
      const style = result.current.getBackgroundStyle(`section-${i}`);
      expect(style).toHaveProperty('--arcane-bg');
    }
    // Next request exceeds pool — should return empty (not wrap)
    const overflow = result.current.getBackgroundStyle('overflow-section');
    expect(overflow).toEqual({});
  });
});
