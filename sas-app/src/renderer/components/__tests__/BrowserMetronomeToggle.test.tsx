import React from 'react';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { fireEvent, render, screen } from '@testing-library/react';
import { BrowserMetronomeToggle } from '../BrowserMetronomeToggle';
import { METRONOME_STORAGE_KEY } from '../../services/browserMetronome';
import * as browserAudioEngine from '../../services/browserAudioEngine';

describe('BrowserMetronomeToggle', () => {
  const origBrowserAudio = (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    if (origBrowserAudio === undefined) {
      delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    } else {
      (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = origBrowserAudio;
    }
    jest.restoreAllMocks();
  });

  it('renders nothing in Electron mode (when __SAS_BROWSER_AUDIO__ is absent)', () => {
    delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    const { container } = render(<BrowserMetronomeToggle />);
    expect(container.firstChild).toBeNull();
  });

  it('defaults to aria-pressed="false", toggles to "true", and persists in localStorage', () => {
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    const engine = new browserAudioEngine.BrowserAudioEngine(() => null);
    jest.spyOn(browserAudioEngine, 'getBrowserAudioEngine').mockReturnValue(engine);

    const { unmount } = render(<BrowserMetronomeToggle />);
    const btn = screen.getByTestId('web-metronome-toggle');
    expect(btn.getAttribute('aria-pressed')).toBe('false');
    expect(btn.getAttribute('aria-label')).toBe('Toggle metronome');

    fireEvent.click(btn);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(engine.isMetronomeEnabled()).toBe(true);
    expect(localStorage.getItem(METRONOME_STORAGE_KEY)).toBe('1');

    // Remount reads persisted enabled state
    unmount();
    const reloaded = new browserAudioEngine.BrowserAudioEngine(() => null);
    jest.spyOn(browserAudioEngine, 'getBrowserAudioEngine').mockReturnValue(reloaded);
    render(<BrowserMetronomeToggle />);
    const reloadedBtn = screen.getByTestId('web-metronome-toggle');
    expect(reloadedBtn.getAttribute('aria-pressed')).toBe('true');

    // Click again -> turns back off and persists '0'
    fireEvent.click(reloadedBtn);
    expect(reloadedBtn.getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem(METRONOME_STORAGE_KEY)).toBe('0');
  });
});
