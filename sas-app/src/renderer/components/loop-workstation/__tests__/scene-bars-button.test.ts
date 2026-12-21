import { describe, it, expect } from '@jest/globals';
import { getSceneBarsButtonState } from '../scene-bars-button';

describe('getSceneBarsButtonState', () => {
  it('applies >=44px mobile tap targets, touch-manipulation, and active press classes', () => {
    const st = getSceneBarsButtonState({
      option: 4,
      activeBars: 4,
      barsLocked: false,
    });
    expect(st.isActive).toBe(true);
    expect(st.isPending).toBe(false);
    expect(st.ariaPressed).toBe(true);
    expect(st.className).toContain('min-h-[44px]');
    expect(st.className).toContain('min-w-[44px]');
    expect(st.className).toContain('sm:min-h-0');
    expect(st.className).toContain('touch-manipulation');
    expect(st.className).toContain('active:');
    expect(st.className).toContain('bg-sas-accent border-sas-accent');
  });

  it('highlights pending bar option optimistically while storedPrompt regen runs', () => {
    const pressed = getSceneBarsButtonState({
      option: 8,
      activeBars: 4,
      pendingBars: 8,
      barsLocked: false,
    });
    const oldActive = getSceneBarsButtonState({
      option: 4,
      activeBars: 4,
      pendingBars: 8,
      barsLocked: false,
    });
    expect(pressed.isActive).toBe(true);
    expect(pressed.isPending).toBe(true);
    expect(pressed.ariaPressed).toBe(true);
    expect(pressed.className).toContain('animate-pulse');
    expect(oldActive.isActive).toBe(false);
    expect(oldActive.ariaPressed).toBe(false);
  });

  it('adds disabled styling when barsLocked is true', () => {
    const locked = getSceneBarsButtonState({
      option: 2,
      activeBars: 4,
      barsLocked: true,
    });
    expect(locked.className).toContain('opacity-50 cursor-not-allowed');
  });
});
