/** Whose songs the Publish dialog shows, when the account was changed. */
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SongPublishing } from '../../../../shared/types/song-publish.types';
import { SongPublishDialog } from '../SongPublishDialog';

const shown = async (switchedTo?: string): Promise<string | null> => {
  const context = async () => ({ ok: true as const, data: { title: 'Song', seconds: 60, transitions: 0, signedIn: true, songs: [], switchedTo } });
  render(<SongPublishDialog publishing={{ context } as unknown as SongPublishing} arrangementName="Song" onClose={jest.fn()} />);
  await screen.findByDisplayValue('Song');
  return screen.queryByTestId('publish-account')?.textContent ?? null;
};

it('says who is signed in when another account has songs of this project', async () => {
  expect(await shown('ben of the band')).toMatch(/^You are signed in as ben of the band\. Another account has published songs from this project too\./);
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
it('a site that could not be asked after publishing can be asked again', async () => {
  const song = { id: 'abcdefghij012345', title: 'Song', link: 'https://music.test/s/abcdefghij012345', publishedAt: '2026-01-01T00:00:00.000Z', listed: false };
  const state = jest.fn().mockResolvedValueOnce({ ok: false, error: 'The music site could not be asked about this song just now.' }).mockResolvedValueOnce({ ok: true, data: { state: 'live', retryAfter: 15 } });
  const publishing = {
    context: async () => ({ ok: true as const, data: { title: 'Song', seconds: 60, transitions: 0, signedIn: true, songs: [] } }),
    publish: async () => ({ ok: true as const, data: { song, again: false } }), state,
  };
  render(<SongPublishDialog publishing={publishing as unknown as SongPublishing} arrangementName="Song" onClose={jest.fn()} />);
  await screen.findByDisplayValue('Song');
  fireEvent.click(screen.getByTestId('publish-start'));
  fireEvent.click(await screen.findByTestId('publish-ask-again'));
  await waitFor(() => expect(screen.getByTestId('publish-state').textContent).toBe('It plays now.'));
  expect(screen.queryByTestId('publish-ask-again')).toBeNull();
});
it('shows both the 64 MB and 30 minute limits and warns above 30 minutes', async () => {
  const context = async () => ({ ok: true as const, data: { title: 'Long Song', seconds: 1860, transitions: 0, signedIn: true, songs: [] } });
  render(<SongPublishDialog publishing={{ context } as unknown as SongPublishing} arrangementName="Long Song" onClose={jest.fn()} />);
  const size = await screen.findByTestId('publish-size');
  expect(size.textContent).toContain('64 MB');
  expect(size.textContent).toContain('30 minutes');
  expect(size.textContent).toContain('longer than 30 minutes');
});
