import React from 'react';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { render, screen, waitFor } from '@testing-library/react';
import { BrowserSamplePackStatusBadge } from '../BrowserSamplePackStatusBadge';
import { getBrowserSamplePackCache } from '../../services/browserSamplePackCache';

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
});
