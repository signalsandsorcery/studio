import React from 'react';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserSamplePackStatusBadge } from '../BrowserSamplePackStatusBadge';
import { getBrowserSamplePackCache } from '../../services/browserSamplePackCache';
import * as browserSamplePlayer from '../../services/browserSamplePlayer';
import * as browserAudioEngine from '../../services/browserAudioEngine';

describe('BrowserSamplePackStatusBadge', () => {
  const origBrowserAudio = (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
  const origStorage = navigator.storage;

  afterEach(() => {
    if (origBrowserAudio === undefined) {
      delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    } else {
      (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = origBrowserAudio;
    }
    Object.defineProperty(navigator, 'storage', {
      value: origStorage,
      configurable: true,
    });
  });

  beforeEach(() => {
    Object.defineProperty(navigator, 'storage', {
      value: undefined,
      configurable: true,
    });
  });

  it('renders nothing in Electron mode (when __SAS_BROWSER_AUDIO__ is absent)', () => {
    delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    const { container } = render(<BrowserSamplePackStatusBadge packId="sas-drum-pack" />);
    expect(container.firstChild).toBeNull();
  });

  it('shows "Synth fallback (0 KB)" when uncached in browser mode', async () => {
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    render(<BrowserSamplePackStatusBadge packId="uncached-test-pack" />);

    const badge = await screen.findByTestId('web-sample-pack-status-badge');
    await waitFor(() => {
      expect(badge.textContent).toBe('Synth fallback (0 KB)');
      expect(badge.getAttribute('data-pack-location')).toBe('none');
    });
  });

  it('shows OPFS location and formatted size when cached in OPFS', async () => {
    const mockFile = { size: 4096, arrayBuffer: async () => new ArrayBuffer(4096) };
    const mockFh = { getFile: async () => mockFile };
    const mockDir = { getFileHandle: async () => mockFh };
    Object.defineProperty(navigator, 'storage', {
      value: { getDirectory: async () => ({ getDirectoryHandle: async () => mockDir }) },
      configurable: true,
    });
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};

    render(<BrowserSamplePackStatusBadge pluginId="@signalsandsorcery/drum-generator" />);

    const badge = await screen.findByTestId('web-sample-pack-status-badge');
    await waitFor(() => {
      expect(badge.textContent).toBe('OPFS (4.0 KB)');
      expect(badge.getAttribute('data-pack-location')).toBe('opfs');
      expect(badge.getAttribute('data-pack-id')).toBe('sas-drum-pack');
    });
  });

  it('shows Memory location and formatted size when cached in memory', async () => {
    await getBrowserSamplePackCache().put('mem-pack-test', new Uint8Array([1, 2, 3, 4, 5]));
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};

    render(<BrowserSamplePackStatusBadge packId="mem-pack-test" />);

    const badge = await screen.findByTestId('web-sample-pack-status-badge');
    await waitFor(() => {
      expect(badge.textContent).toBe('Memory (5 B)');
      expect(badge.getAttribute('data-pack-location')).toBe('memory');
    });
  });

  it('loads a local audio file via BYOS button, shows Loaded feedback, and refreshes badge', async () => {
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    const mockCtx = { decodeAudioData: jest.fn() } as unknown as AudioContext;
    jest.spyOn(browserAudioEngine, 'getBrowserAudioEngine').mockReturnValue({
      ensureContext: () => mockCtx,
    } as unknown as browserAudioEngine.BrowserAudioEngine);
    const loadSpy = jest
      .spyOn(browserSamplePlayer, 'loadLocalSampleIntoEngine')
      .mockImplementation(async (key, _file) => {
        await getBrowserSamplePackCache().put(key, new Uint8Array([1, 2, 3, 4]));
        return {
          ok: true,
          key,
          buffer: {} as AudioBuffer,
          byteSize: 4,
          stored: 'memory',
        };
      });

    render(<BrowserSamplePackStatusBadge packId="sas-drum-pack" />);
    const badge = await screen.findByTestId('web-sample-pack-status-badge');
    await waitFor(() => {
      expect(badge.textContent).toBe('Synth fallback (0 KB)');
    });
    const input = await screen.findByTestId('web-local-sample-input');
    expect(input.getAttribute('aria-label')).toBe('Load local audio sample');
    const file = new File([new Uint8Array([1, 2, 3, 4])], 'kick.wav', { type: 'audio/wav' });
    fireEvent.change(input, { target: { files: [file] } });

    const feedback = await screen.findByTestId('web-load-sample-feedback');
    expect(loadSpy).toHaveBeenCalledWith('local-custom-drum', file, mockCtx);
    expect(feedback.textContent).toBe('Loaded kick.wav');
    expect(feedback.getAttribute('data-feedback-kind')).toBe('ok');

    await waitFor(() => {
      expect(badge.getAttribute('data-pack-id')).toBe('local-custom-drum');
      expect(badge.textContent).toBe('Memory (4 B)');
    });
    loadSpy.mockRestore();
    jest.restoreAllMocks();
  });

  it('shows inline error label when BYOS sample loading fails', async () => {
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    jest.spyOn(browserAudioEngine, 'getBrowserAudioEngine').mockReturnValue({
      ensureContext: () => null,
    } as unknown as browserAudioEngine.BrowserAudioEngine);
    const loadSpy = jest
      .spyOn(browserSamplePlayer, 'loadLocalSampleIntoEngine')
      .mockResolvedValueOnce({
        ok: false,
        code: 'OVERSIZED',
        error: 'Sample file exceeds 15 MiB',
      });

    render(<BrowserSamplePackStatusBadge packId="sas-drum-pack" />);
    const input = await screen.findByTestId('web-local-sample-input');
    const file = new File([new Uint8Array([1])], 'huge.wav', { type: 'audio/wav' });
    fireEvent.change(input, { target: { files: [file] } });

    const feedback = await screen.findByTestId('web-load-sample-feedback');
    expect(feedback.textContent).toBe('Sample file exceeds 15 MiB');
    expect(feedback.getAttribute('data-feedback-kind')).toBe('error');
    loadSpy.mockRestore();
    jest.restoreAllMocks();
  });

  it('hides Clear when uncached, shows Clear after Load Sample, and resets to Synth fallback (0 KB)', async () => {
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    const mockCtx = { decodeAudioData: jest.fn() } as unknown as AudioContext;
    jest.spyOn(browserAudioEngine, 'getBrowserAudioEngine').mockReturnValue({
      ensureContext: () => mockCtx,
    } as unknown as browserAudioEngine.BrowserAudioEngine);
    const loadSpy = jest
      .spyOn(browserSamplePlayer, 'loadLocalSampleIntoEngine')
      .mockImplementation(async (key) => {
        await getBrowserSamplePackCache().put(key, new Uint8Array([9, 8, 7, 6]));
        return {
          ok: true,
          key,
          buffer: {} as AudioBuffer,
          byteSize: 4,
          stored: 'memory',
        };
      });
    const removeSpy = jest
      .spyOn(browserSamplePlayer, 'removeLocalSampleFromEngine')
      .mockImplementation(async (key) => {
        await getBrowserSamplePackCache().delete(key);
        return {
          ok: true,
          key,
          evictedBuffer: true,
          removedPersisted: true,
        };
      });

    render(<BrowserSamplePackStatusBadge packId="uncached-clear-pack" />);
    const badge = await screen.findByTestId('web-sample-pack-status-badge');
    await waitFor(() => {
      expect(badge.textContent).toBe('Synth fallback (0 KB)');
    });
    expect(screen.queryByTestId('web-clear-sample-button')).toBeNull();

    const input = await screen.findByTestId('web-local-sample-input');
    const file = new File([new Uint8Array([9, 8, 7, 6])], 'snare.wav', { type: 'audio/wav' });
    fireEvent.change(input, { target: { files: [file] } });

    const clearBtn = await screen.findByTestId('web-clear-sample-button');
    expect(clearBtn.textContent).toBe('Clear');
    expect(badge.textContent).toBe('Memory (4 B)');

    fireEvent.click(clearBtn);
    await waitFor(() => {
      expect(removeSpy).toHaveBeenCalledWith('local-custom-drum');
      expect(screen.queryByTestId('web-clear-sample-button')).toBeNull();
      expect(screen.queryByTestId('web-load-sample-feedback')).toBeNull();
      expect(badge.getAttribute('data-pack-id')).toBe('uncached-clear-pack');
      expect(badge.textContent).toBe('Synth fallback (0 KB)');
    });
    loadSpy.mockRestore();
    removeSpy.mockRestore();
    jest.restoreAllMocks();
  });
});
