/**
 * S-903 (D-721, Steve: "Offer normally"): the update notice offers the download and, when the manifest names them,
 * a "Release notes" link that opens in the browser. Rendered through the real Toast.
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { updateNoticeToast } from '../update-notice';
import { ToastProvider, useToast } from '../../contexts/ToastContext';
import { ToastContainer } from '../../components/ToastContainer';
import type { ToastOptions } from '../../types/toast';

const BASE = { currentVersion: '5.1.0', latestVersion: '6.0.0', downloadUrl: 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-6_0_0-arm64.dmg' };
const NOTES = 'https://signalsandsorcery.com/release-notes/6.0.0.html';

function Show({ opts }: { opts: ToastOptions }): null {
  const { showToast } = useToast();
  React.useEffect(() => {
    showToast(opts);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}

describe('updateNoticeToast', () => {
  it('with releaseNotesUrl: Download opens the DMG, Release notes opens the notes page', () => {
    const open = jest.fn();
    const opts = updateNoticeToast({ ...BASE, releaseNotesUrl: NOTES }, open);
    render(
      <ToastProvider>
        <Show opts={opts} />
        <ToastContainer />
      </ToastProvider>
    );
    expect(screen.getByText('Version 6.0.0 is available (you have 5.1.0).')).toBeTruthy();
    fireEvent.click(screen.getByText('Release notes'));
    expect(open).toHaveBeenLastCalledWith(NOTES);
    fireEvent.click(screen.getByText('Download'));
    expect(open).toHaveBeenLastCalledWith(BASE.downloadUrl);
  });

  it('without releaseNotesUrl (older manifests): no notes link', () => {
    const opts = updateNoticeToast(BASE, jest.fn());
    expect(opts.secondaryAction).toBeUndefined();
    render(
      <ToastProvider>
        <Show opts={opts} />
        <ToastContainer />
      </ToastProvider>
    );
    expect(screen.getByText('Download')).toBeTruthy();
    expect(screen.queryByText('Release notes')).toBeNull();
  });
});
