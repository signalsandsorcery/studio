/**
 * Tests for the SDK's SamplePackCTACard + DownloadPackButton.
 *
 * These components moved into `@signalsandsorcery/plugin-sdk` (W9 — plugins must
 * reach the app only through PluginHost, not window.electronAPI). They now drive
 * the download via `host.startSamplePackDownload` / `host.onSamplePackProgress`,
 * so we pass a MOCK HOST and drive it through every status transition
 * (downloading → extracting → installing → complete / error).
 *
 * (The test lives here, in the app, because the SDK has no jest/testing-library
 * setup; it imports the components from the built SDK package.)
 */

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DownloadPackButton, SamplePackCTACard, type SamplePackCardInfo } from '@signalsandsorcery/plugin-sdk';
import type { PluginHost } from '@signalsandsorcery/plugin-sdk';

// ── Test pack fixture (a SamplePackCardInfo) ──────────────────────────────
const TEST_PACK: SamplePackCardInfo = {
  packId: 'sas-drum-pack',
  sizeBytes: 1_500_000_000,
  displayName: 'Drum Sample Library',
  description: 'Kicks, snares, hats, percussion',
};

// ── Mock host ─────────────────────────────────────────────────────────────
//
// onSamplePackProgress stores the callback per-packId so the test can fire
// events directly (no real IPC). startSamplePackDownload resolves success.
interface ProgressEvent {
  packId?: string;
  status: 'idle' | 'downloading' | 'verifying' | 'extracting' | 'installing' | 'complete' | 'error';
  progress: number;
  message: string;
  error?: string;
}

interface MockHost {
  startSamplePackDownload: jest.Mock<Promise<{ success: boolean; error?: string }>, [string]>;
  onSamplePackProgress: jest.Mock<() => void, [string, (p: ProgressEvent) => void]>;
  /** Fire a progress event to all callbacks subscribed for `packId`. */
  __emit: (packId: string, event: Omit<ProgressEvent, 'packId'>) => void;
}

function makeMockHost(): MockHost {
  const subs = new Map<string, Array<(p: ProgressEvent) => void>>();
  const startSamplePackDownload = jest.fn(async (_packId: string) => ({ success: true }));
  const onSamplePackProgress = jest.fn((packId: string, cb: (p: ProgressEvent) => void) => {
    const list = subs.get(packId) ?? [];
    list.push(cb);
    subs.set(packId, list);
    return () => {
      const i = list.indexOf(cb);
      if (i >= 0) list.splice(i, 1);
    };
  });
  return {
    startSamplePackDownload: startSamplePackDownload as unknown as MockHost['startSamplePackDownload'],
    onSamplePackProgress: onSamplePackProgress as unknown as MockHost['onSamplePackProgress'],
    __emit: (packId, event) => {
      for (const cb of subs.get(packId) ?? []) cb({ packId, ...event });
    },
  };
}

let host: MockHost;
const asHost = (h: MockHost): PluginHost => h as unknown as PluginHost;

beforeEach(() => {
  host = makeMockHost();
});

// ──────────────────────────────────────────────────────────────────────────
//  SamplePackCTACard — empty-state copy
// ──────────────────────────────────────────────────────────────────────────

describe('SamplePackCTACard', () => {
  it('shows the "checking" placeholder when status === checking', () => {
    render(<SamplePackCTACard host={asHost(host)} pack={TEST_PACK} status="checking" />);
    expect(screen.getByText(/Checking sample library/i)).toBeTruthy();
  });

  it('shows the "not installed" CTA when status === missing', () => {
    render(<SamplePackCTACard host={asHost(host)} pack={TEST_PACK} status="missing" />);
    expect(screen.getByText('Sample library not installed')).toBeTruthy();
    expect(screen.getByText(/Drum Sample Library not installed/i)).toBeTruthy();
    expect(screen.getByText(/Kicks, snares, hats/i)).toBeTruthy();
    expect(screen.getByTestId('download-pack-button-sas-drum-pack')).toBeTruthy();
  });

  it('shows the "update available" CTA when status === stale', () => {
    render(<SamplePackCTACard host={asHost(host)} pack={TEST_PACK} status="stale" />);
    expect(screen.getByText('Update available')).toBeTruthy();
    expect(screen.getByText(/Drum Sample Library update available/i)).toBeTruthy();
    expect(screen.getByText(/newer version is available/i)).toBeTruthy();
    expect(screen.getByTestId('download-pack-button-sas-drum-pack')).toBeTruthy();
  });

  it('includes the pack size in the download button label (large variant)', () => {
    render(<SamplePackCTACard host={asHost(host)} pack={TEST_PACK} status="missing" />);
    // Size is formatted base-1024 (GiB) to match the host's SamplePackDownloader
    // and the sample-packs.ts size comments: 1.5e9 bytes → 1.4 GB, not 1.5 GB.
    expect(screen.getByText(/Download Drum Sample Library \(1\.4 GB\)/i)).toBeTruthy();
  });
});

// ──────────────────────────────────────────────────────────────────────────
//  DownloadPackButton — state transitions + interactions
// ──────────────────────────────────────────────────────────────────────────

describe('DownloadPackButton', () => {
  it('shows "Download" in the idle state', () => {
    render(<DownloadPackButton host={asHost(host)} packId={TEST_PACK.packId} displayName="Drums" sizeBytes={1_500_000_000} />);
    const btn = screen.getByTestId('download-pack-button-sas-drum-pack');
    expect(btn.textContent).toMatch(/Download/i);
    expect((btn as HTMLButtonElement).disabled).toBe(false);
  });

  it('invokes host.startSamplePackDownload on click', () => {
    render(<DownloadPackButton host={asHost(host)} packId={TEST_PACK.packId} displayName="Drums" />);
    fireEvent.click(screen.getByTestId('download-pack-button-sas-drum-pack'));
    expect(host.startSamplePackDownload).toHaveBeenCalledWith(TEST_PACK.packId);
  });

  it('reflects download progress via the progress channel', () => {
    render(<DownloadPackButton host={asHost(host)} packId={TEST_PACK.packId} displayName="Drums" />);

    act(() => {
      host.__emit(TEST_PACK.packId, { status: 'downloading', progress: 42, message: '' });
    });
    expect(screen.getByTestId('download-pack-button-sas-drum-pack').textContent).toMatch(/42%/);

    act(() => {
      host.__emit(TEST_PACK.packId, { status: 'extracting', progress: 80, message: '' });
    });
    expect(screen.getByTestId('download-pack-button-sas-drum-pack').textContent).toMatch(/Extracting/);

    act(() => {
      host.__emit(TEST_PACK.packId, { status: 'installing', progress: 95, message: '' });
    });
    expect(screen.getByTestId('download-pack-button-sas-drum-pack').textContent).toMatch(/Installing/);
  });

  it('disables the button while a download is in flight', () => {
    render(<DownloadPackButton host={asHost(host)} packId={TEST_PACK.packId} displayName="Drums" />);
    act(() => {
      host.__emit(TEST_PACK.packId, { status: 'downloading', progress: 50, message: '' });
    });
    const btn = screen.getByTestId('download-pack-button-sas-drum-pack') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it('shows "Retry" + error inline (large variant) on error', () => {
    render(<DownloadPackButton host={asHost(host)} packId={TEST_PACK.packId} displayName="Drums" variant="large" />);
    act(() => {
      host.__emit(TEST_PACK.packId, { status: 'error', progress: 0, message: 'Network timeout' });
    });
    expect(screen.getByTestId('download-pack-button-sas-drum-pack').textContent).toMatch(/Retry/i);
    expect(screen.getByTestId(`download-pack-error-${TEST_PACK.packId}`).textContent).toMatch(/Network timeout/);
  });

  it('clicking Retry after error invokes startSamplePackDownload again', () => {
    render(<DownloadPackButton host={asHost(host)} packId={TEST_PACK.packId} displayName="Drums" />);
    act(() => {
      host.__emit(TEST_PACK.packId, { status: 'error', progress: 0, message: 'oops' });
    });
    fireEvent.click(screen.getByTestId('download-pack-button-sas-drum-pack'));
    expect(host.startSamplePackDownload).toHaveBeenCalledTimes(1);
    expect(host.startSamplePackDownload).toHaveBeenLastCalledWith(TEST_PACK.packId);
  });

  it('fires onDownloadComplete after the complete event (after the brief delay)', async () => {
    const onDone = jest.fn();
    render(<DownloadPackButton host={asHost(host)} packId={TEST_PACK.packId} displayName="Drums" onDownloadComplete={onDone} />);
    act(() => {
      host.__emit(TEST_PACK.packId, { status: 'complete', progress: 100, message: '' });
    });
    expect(screen.getByTestId('download-pack-button-sas-drum-pack').textContent).toMatch(/Done/i);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1), { timeout: 1000 });
  });

  it('does NOT respond to progress events for OTHER packs', () => {
    render(<DownloadPackButton host={asHost(host)} packId="sas-drum-pack" displayName="Drums" />);
    act(() => {
      host.__emit('sas-instrument-pack', { status: 'downloading', progress: 50, message: '' });
    });
    expect(screen.getByTestId('download-pack-button-sas-drum-pack').textContent).toMatch(/Download/);
  });

  it('handles a non-success result from startSamplePackDownload by surfacing the error', async () => {
    host.startSamplePackDownload.mockResolvedValueOnce({ success: false, error: 'A download is already in progress' });
    render(<DownloadPackButton host={asHost(host)} packId={TEST_PACK.packId} displayName="Drums" variant="large" />);
    fireEvent.click(screen.getByTestId('download-pack-button-sas-drum-pack'));
    await waitFor(() => {
      expect(screen.getByTestId(`download-pack-error-${TEST_PACK.packId}`).textContent).toMatch(/already in progress/i);
    });
  });
});
