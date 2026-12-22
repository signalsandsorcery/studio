import React from 'react';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DesktopMetronomeToggle, METRONOME_SETTING_KEY } from '../DesktopMetronomeToggle';

type Win = { electronAPI?: unknown; __SAS_BROWSER_AUDIO__?: unknown };
const win = window as unknown as Win;

/** The tool door as main answers it, over an engine with or without a click. */
function install(opts: { supported: boolean; enabled?: boolean; refuseSet?: string }) {
  const state = { enabled: opts.enabled ?? false };
  const calls: Array<[string, unknown]> = [];
  const listeners: Array<(event: { payload?: Record<string, unknown> }) => void> = [];
  const unsupported = 'This version of the audio engine has no metronome yet. Nothing was changed.';
  win.electronAPI = {
    tools: {
      execute: jest.fn(async (method: string, params?: Record<string, unknown>) => {
        calls.push([method, params]);
        if (method === 'metronome_get') {
          return { success: true, result: { success: true, changes: opts.supported ? { enabled: state.enabled, supported: true } : { enabled: false, supported: false, reason: unsupported } } };
        }
        if (!opts.supported) return { success: true, result: { success: false, error: 'METRONOME_UNAVAILABLE', message: unsupported } };
        if (opts.refuseSet) return { success: true, result: { success: false, error: 'ENGINE_ERROR', message: opts.refuseSet } };
        state.enabled = params?.enabled === true;
        return { success: true, result: { success: true, changes: { enabled: state.enabled, supported: true } } };
      }),
    },
    events: { onDomainEvent: (type: string, cb: (event: { payload?: Record<string, unknown> }) => void) => { if (type === 'settings:changed') listeners.push(cb); return () => undefined; } },
  };
  return { state, calls, announce: (key: string) => { for (const l of listeners) l({ payload: { key } }); } };
}

describe('DesktopMetronomeToggle', () => {
  const before = { api: win.electronAPI, web: win.__SAS_BROWSER_AUDIO__ };

  beforeEach(() => {
    delete win.__SAS_BROWSER_AUDIO__;
  });

  afterEach(() => {
    win.electronAPI = before.api;
    if (before.web === undefined) delete win.__SAS_BROWSER_AUDIO__;
    else win.__SAS_BROWSER_AUDIO__ = before.web;
  });

  it('renders nothing on Web (the browser has its own button) and nothing without the tool door', () => {
    install({ supported: true });
    win.__SAS_BROWSER_AUDIO__ = {};
    expect(render(<DesktopMetronomeToggle />).container.firstChild).toBeNull();
    delete win.__SAS_BROWSER_AUDIO__;
    win.electronAPI = {};
    expect(render(<DesktopMetronomeToggle />).container.firstChild).toBeNull();
  });

  it('reads the state through metronome_get and switches through metronome_set, showing what the engine answered', async () => {
    const door = install({ supported: true });
    render(<DesktopMetronomeToggle />);
    const button = screen.getByTestId('desktop-metronome-toggle');
    await waitFor(() => expect(button.getAttribute('data-supported')).toBe('true'));
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.getAttribute('title')).toBe('Metronome off');

    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'));
    expect(button.getAttribute('title')).toBe('Metronome on');
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('false'));
    expect(door.calls).toEqual([['metronome_get', {}], ['metronome_set', { enabled: true }], ['metronome_set', { enabled: false }]]);
  });

  it('starts pressed when the click is already on', async () => {
    install({ supported: true, enabled: true });
    render(<DesktopMetronomeToggle />);
    await waitFor(() => expect(screen.getByTestId('desktop-metronome-toggle').getAttribute('aria-pressed')).toBe('true'));
  });

  it('on an engine without a click: shown, disabled, not pressed, and it says why; a click on it sends nothing', async () => {
    const door = install({ supported: false });
    render(<DesktopMetronomeToggle />);
    const button = screen.getByTestId('desktop-metronome-toggle') as HTMLButtonElement;
    await waitFor(() => expect(button.getAttribute('title')).toMatch(/no metronome yet/));
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.getAttribute('data-supported')).toBe('false');
    fireEvent.click(button);
    expect(door.calls).toEqual([['metronome_get', {}]]);
  });

  it('a refused switch leaves the button where the engine is and says why', async () => {
    install({ supported: true, refuseSet: 'The metronome could not be switched on: no answer in 5 s' });
    render(<DesktopMetronomeToggle />);
    const button = screen.getByTestId('desktop-metronome-toggle');
    await waitFor(() => expect(button.getAttribute('data-supported')).toBe('true'));
    fireEvent.click(button);
    await waitFor(() => expect(button.getAttribute('title')).toMatch(/could not be switched on/));
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  it('follows a switch made elsewhere (an agent): the setting\u2019s event makes it read again, another setting\u2019s does not', async () => {
    const door = install({ supported: true });
    render(<DesktopMetronomeToggle />);
    const button = screen.getByTestId('desktop-metronome-toggle');
    await waitFor(() => expect(button.getAttribute('data-supported')).toBe('true'));
    door.state.enabled = true;
    act(() => { door.announce('audioDevice.recordingLatencyOffsetSamples'); });
    expect(door.calls).toHaveLength(1);
    act(() => { door.announce(METRONOME_SETTING_KEY); });
    await waitFor(() => expect(button.getAttribute('aria-pressed')).toBe('true'));
    expect(door.calls).toHaveLength(2);
  });
});
