import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { DRUM_PACK, PATCH_INDEX_PACK } from '../../../shared/constants/sample-packs';
import { SamplePacksDialog } from '../SamplePacksDialog';

it('offers sample packs on request and shows a failed installation in its row', async () => {
  const originalApi = window.electronAPI;
  const getAvailable = jest.fn().mockResolvedValue([DRUM_PACK, PATCH_INDEX_PACK]);
  const startDownload = jest.fn().mockResolvedValue({ success: false, error: 'Free up disk space to install this pack.' });
  window.electronAPI = {
    ...originalApi,
    pack: {
      ...originalApi?.pack,
      getAvailable,
      startDownload,
      getInstalledVersion: jest.fn().mockResolvedValue(null),
      getStatus: jest.fn().mockResolvedValue({ status: 'idle', progress: 0, message: '' }),
      onProgress: jest.fn().mockReturnValue(() => undefined),
    },
  };
  try {
    const { container, unmount } = render(<SamplePacksDialog disabled={false} />);
    const dialog = container.querySelector('dialog')!;
    dialog.showModal = () => { dialog.open = true; };
    expect(dialog.open).toBe(false);
    expect(startDownload).not.toHaveBeenCalled();
    expect(await screen.findByText('0 of 1 sample packs up to date')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Install sample packs…' }));
    expect(await screen.findByText(DRUM_PACK.displayName)).toBeTruthy();
    expect(screen.queryByText(PATCH_INDEX_PACK.displayName)).toBeNull();
    expect(startDownload).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: 'Install' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Free up disk space');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(startDownload).toHaveBeenCalledWith(DRUM_PACK.packId);
    unmount();
  } finally {
    window.electronAPI = originalApi;
  }
});
