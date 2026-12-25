/** Whose songs the Publish dialog shows, when the account was changed. */
import React from 'react';
import { render, screen } from '@testing-library/react';
import type { SongPublishing } from '../../../../shared/types/song-publish.types';
import { SongPublishDialog } from '../SongPublishDialog';

const shown = async (switchedTo?: string): Promise<string | null> => {
  const context = async () => ({ ok: true as const, data: { title: 'Song', seconds: 60, transitions: 0, signedIn: true, songs: [], switchedTo } });
  render(<SongPublishDialog publishing={{ context } as unknown as SongPublishing} arrangementName="Song" onClose={jest.fn()} />);
  await screen.findByDisplayValue('Song');
  return screen.queryByTestId('publish-account')?.textContent ?? null;
};

it('says who is signed in when another account has songs of this project', async () => {
  expect(await shown('ben@example.com')).toMatch(/^You are signed in as ben@example\.com\. Another account has published songs from this project too\./);
});
it('says so without a name when the service does not tell it', async () => {
  expect(await shown('')).toMatch(/^You are signed in with another account than before\./);
});
it('says nothing when nobody changed the account', async () => {
  expect(await shown()).toBeNull();
});
it('does not call an unreadable list empty', async () => {
  const context = async () => ({ ok: true as const, data: { title: 'Song', seconds: 60, transitions: 0, signedIn: true, songs: [], songsUnread: true as const } });
  render(<SongPublishDialog publishing={{ context } as unknown as SongPublishing} arrangementName="Song" onClose={jest.fn()} />);
  expect((await screen.findByTestId('publish-songs-unread')).textContent).toMatch(/cannot be read just now/);
});
