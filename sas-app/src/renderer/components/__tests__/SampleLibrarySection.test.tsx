/**
 * SampleLibrarySection — the Settings → Sample Library pack list.
 *
 * Guards the "Imported from <sourcePath>" provenance line on each pack row
 * (users need to know which on-disk folder was the import SOURCE — it is
 * disposable after the copy-on-import — vs. the app-managed copy) and the
 * backup guidance copy (must not claim third-party sync like Dropbox handles
 * backups; the app's own Back Up My Samples… zip is the supported path).
 */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { SampleLibrarySection } from '../Settings/SampleLibrarySection';
import type { UserSamplePackSummary } from '../../../shared/types/user-samples.types';

function makePack(overrides: Partial<UserSamplePackSummary> = {}): UserSamplePackSummary {
  return {
    packId: 'user-drums-hq-samples',
    kind: 'drums',
    displayName: 'hq-samples',
    slug: 'hq-samples',
    rootPath: '/data/user-samples/drums/hq-samples',
    createdAt: '2026-06-27T04:38:48.341Z',
    updatedAt: '2026-06-27T04:38:48.341Z',
    fileCount: 38505,
    totalBytes: 7_408_000_000,
    sourcePath: '/Users/someone/Desktop/hq-samples',
    ...overrides,
  };
}

const mockInvoke = jest.fn();
const mockOnProgress = jest.fn(() => jest.fn());

Object.defineProperty(window, 'electronAPI', {
  value: {
    invoke: mockInvoke,
    pack: { onProgress: mockOnProgress },
  },
  writable: true,
});

function wirePacks(packs: UserSamplePackSummary[]): void {
  mockInvoke.mockImplementation((channel: string) => {
    if (channel === 'user-samples:list-packs') {
      return Promise.resolve({ success: true, packs });
    }
    return Promise.resolve(undefined);
  });
}

describe('SampleLibrarySection — pack provenance + backup copy', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('shows where each pack was imported from', async () => {
    wirePacks([makePack()]);
    render(<SampleLibrarySection />);

    expect(await screen.findByText('hq-samples')).toBeTruthy();
    expect(
      screen.getByText('Imported from /Users/someone/Desktop/hq-samples'),
    ).toBeTruthy();
  });

  it('omits the provenance line when a legacy manifest has no sourcePath', async () => {
    wirePacks([makePack({ sourcePath: '' })]);
    render(<SampleLibrarySection />);

    expect(await screen.findByText('hq-samples')).toBeTruthy();
    expect(screen.queryByText(/Imported from/u)).toBeNull();
  });

  it('backup guidance points at the in-app zip, not third-party sync tools', async () => {
    wirePacks([]);
    render(<SampleLibrarySection />);

    expect(await screen.findByText('No imported packs yet.')).toBeTruthy();
    expect(screen.queryByText(/Dropbox/u)).toBeNull();
    expect(screen.queryByText(/Time Machine/u)).toBeNull();
    expect(screen.getByText(/Back Up My Samples/u, { selector: 'p' })).toBeTruthy();
  });
});

it('a removed pack is put back, or deleted for good after a question', async () => {
  const gone = { ...makePack({ displayName: 'Gone', packId: 'user-drums-gone', totalBytes: 2048 }), removedAt: '2026-07-01T00:00:00.000Z' };
  mockInvoke.mockImplementation(async (channel: string) =>
    channel === 'user-samples:list-packs' ? { success: true, packs: [], removed: [gone] } : { success: true });
  render(<SampleLibrarySection />);
  const aside = within(await screen.findByTestId('removed-packs'));
  fireEvent.click(aside.getByRole('button', { name: 'Put back Gone' }));
  expect(await screen.findByText('Put back Gone.')).toBeTruthy();
  expect(mockInvoke).toHaveBeenCalledWith('user-samples:put-back', 'user-drums-gone');

  fireEvent.click(aside.getByRole('button', { name: 'Free 2 KB…' }));
  expect(mockInvoke).not.toHaveBeenCalledWith('user-samples:purge-removed', undefined);
  fireEvent.click(aside.getByRole('button', { name: 'Delete for good' }));
  expect(await screen.findByText('Deleted the removed packs for good.')).toBeTruthy();
  expect(mockInvoke).toHaveBeenCalledWith('user-samples:purge-removed', undefined);
});

it('the library that came with Studio is brought back when it was set aside', async () => {
  mockInvoke.mockImplementation(async (channel: string) =>
    channel === 'user-samples:list-packs' ? { success: true, packs: [], factoryAside: ['drums'] } : { success: true });
  render(<SampleLibrarySection />);
  fireEvent.click(await screen.findByRole('button', { name: 'Bring it back' }));
  expect(await screen.findByText('It is back. Restart Studio to use it.')).toBeTruthy();
  expect(mockInvoke).toHaveBeenCalledWith('user-samples:enable-factory-pack', 'drums');
});
