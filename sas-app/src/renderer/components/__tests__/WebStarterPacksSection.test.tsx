/** @jest-environment jsdom */
import React from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WebStarterPacksSection } from '../Settings/WebStarterPacksSection';
import type { WebStarterPackSummary } from '../../services/browserStarterPacks';

function makePacks(installedIds = new Set<string>()): WebStarterPackSummary[] {
  return [
    {
      packId: 'starter-drums',
      category: 'drums',
      displayName: 'Starter Drums',
      description: 'Drum one-shots.',
      byteSize: 2048,
      soundCount: 4,
      version: '1',
      installed: installedIds.has('starter-drums'),
      location: installedIds.has('starter-drums') ? 'opfs' : 'none',
    },
    {
      packId: 'starter-keys',
      category: 'instruments',
      displayName: 'Starter Keys',
      description: 'Piano zones.',
      byteSize: 4096,
      soundCount: 3,
      version: '1',
      installed: installedIds.has('starter-keys'),
      location: installedIds.has('starter-keys') ? 'opfs' : 'none',
    },
    {
      packId: 'starter-loops',
      category: 'loops',
      displayName: 'Starter Loops',
      description: 'First-song loops.',
      byteSize: 8192,
      soundCount: 2,
      version: '1',
      installed: installedIds.has('starter-loops'),
      location: installedIds.has('starter-loops') ? 'opfs' : 'none',
    },
  ];
}

describe('WebStarterPacksSection', () => {
  let installed: Set<string>;
  let invokeMock: jest.Mock<(channel: string, ...args: unknown[]) => Promise<unknown>>;

  beforeEach(() => {
    installed = new Set();
    invokeMock = jest.fn(async (channel: string, packId?: unknown) => {
      if (channel === 'web-starter-packs:list') {
        return { success: true, packs: makePacks(installed) };
      }
      if (channel === 'web-starter-packs:install' && typeof packId === 'string') {
        installed.add(packId);
        return { success: true, packId, byteSize: 2048 };
      }
      if (channel === 'web-starter-packs:remove' && typeof packId === 'string') {
        installed.delete(packId);
        return { success: true, removed: true, loopsRemoved: 0 };
      }
      return { success: false, error: 'unexpected' };
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { invoke: invokeMock },
    });
  });

  it('lists starter packs without auto-downloading and downloads/removes on click', async () => {
    render(<WebStarterPacksSection />);

    expect(await screen.findByText('Starter Drums')).toBeTruthy();
    expect(screen.getByText('Starter Keys')).toBeTruthy();
    expect(screen.getByText('Starter Loops')).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('web-starter-packs:list');

    fireEvent.click(screen.getByTestId('web-starter-pack-download-starter-loops'));
    await waitFor(() => {
      expect(screen.getByTestId('web-starter-pack-remove-starter-loops')).toBeTruthy();
    });
    expect(invokeMock).toHaveBeenCalledWith('web-starter-packs:install', 'starter-loops');

    fireEvent.click(screen.getByTestId('web-starter-pack-remove-starter-loops'));
    await waitFor(() => {
      expect(screen.getByTestId('web-starter-pack-download-starter-loops')).toBeTruthy();
    });
    expect(invokeMock).toHaveBeenCalledWith('web-starter-packs:remove', 'starter-loops');
  });

  it('shows a helpful empty state when the server offers no starter packs', async () => {
    invokeMock.mockResolvedValueOnce({ success: true, packs: [] });
    render(<WebStarterPacksSection />);
    expect(await screen.findByTestId('web-starter-packs-empty')).toBeTruthy();
    expect(screen.queryByTestId('web-starter-packs-retry')).toBeNull();
  });

  it('says that the list did not arrive, not that there is none, and asks again on a press', async () => {
    invokeMock.mockRejectedValueOnce(new Error('The list of starter packs did not arrive. Check your connection and try again.'));
    render(<WebStarterPacksSection />);
    expect((await screen.findByRole('alert')).textContent).toBe('The list of starter packs did not arrive. Check your connection and try again.');
    expect(screen.queryByTestId('web-starter-packs-empty')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Starter Drums')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the list in its place while it is read again after a download', async () => {
    render(<WebStarterPacksSection />);
    const row = await screen.findByTestId('web-starter-pack-starter-loops');
    let answer = (_: unknown): void => undefined;
    invokeMock.mockImplementationOnce(async () => ({ success: true })).mockImplementationOnce(() => new Promise((done) => { answer = done; }));
    fireEvent.click(screen.getByTestId('web-starter-pack-download-starter-loops'));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('web-starter-pack-starter-loops')).toBe(row);
    answer({ success: true, packs: makePacks(new Set(['starter-loops'])) });
    expect(await screen.findByTestId('web-starter-pack-remove-starter-loops')).toBeTruthy();
  });
});
