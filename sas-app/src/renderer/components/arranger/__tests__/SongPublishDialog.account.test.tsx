/** Whose songs the Publish dialog shows, when the account was changed. */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
it('after a broken connection the same song goes again with one press, its title and who may hear it as they were set', async () => {
  const publish = jest.fn().mockResolvedValue({ ok: false, error: 'The connection broke.', errorCode: 'CONNECTION' });
  const context = async () => ({ ok: true as const, data: { title: 'Song', seconds: 60, transitions: 0, signedIn: true, songs: [] } });
  render(<SongPublishDialog publishing={{ context, publish } as unknown as SongPublishing} arrangementName="Song" onClose={jest.fn()} />);
  fireEvent.change(await screen.findByDisplayValue('Song'), { target: { value: 'Mine' } });
  fireEvent.click(screen.getByTestId('publish-listed'));
  fireEvent.click(screen.getByTestId('publish-start'));
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  expect(publish.mock.calls.map(([request]) => request)).toEqual([{ title: 'Mine', listed: true }, { title: 'Mine', listed: true }]);
  fireEvent.click(await screen.findByRole('button', { name: 'Back' }));
  expect(screen.getByTestId<HTMLInputElement>('publish-title').value).toBe('Mine');
  expect(screen.getByTestId<HTMLInputElement>('publish-listed').checked).toBe(true);
});
it('offers no second try where the answer would be the same', async () => {
  const publish = async () => ({ ok: false as const, error: 'You have published as many songs as one day allows.', errorCode: 'publish_rate_limited' });
  const context = async () => ({ ok: true as const, data: { title: 'Song', seconds: 60, transitions: 0, signedIn: true, songs: [] } });
  render(<SongPublishDialog publishing={{ context, publish } as unknown as SongPublishing} arrangementName="Song" onClose={jest.fn()} />);
  await screen.findByDisplayValue('Song');
  fireEvent.click(screen.getByTestId('publish-start'));
  await screen.findByTestId('publish-failed');
  expect(screen.queryByTestId('publish-again')).toBeNull();
});
it('in Web Lab too, a song without a transition can be published, and the dialog says how it plays', async () => {
  const before = window.electronAPI;
  Object.assign(window, { electronAPI: { __isBrowserShim: true } });
  try {
    await shown();
    expect(screen.getByTestId('publish-transitions').textContent).toContain('Without transitions: the scenes follow each other as arranged.');
    expect(screen.getByTestId<HTMLButtonElement>('publish-start').disabled).toBe(false);
  } finally {
    Object.assign(window, { electronAPI: before });
  }
});
it('shows both the 64 MB and 30 minute limits and warns above 30 minutes', async () => {
  const context = async () => ({ ok: true as const, data: { title: 'Long Song', seconds: 1860, transitions: 0, signedIn: true, songs: [] } });
  render(<SongPublishDialog publishing={{ context } as unknown as SongPublishing} arrangementName="Long Song" onClose={jest.fn()} />);
  const size = await screen.findByTestId('publish-size');
  expect(size.textContent).toContain('64 MB');
  expect(size.textContent).toContain('30 minutes');
  expect(size.textContent).toContain('longer than 30 minutes');
});
it('updates the Glyphs of one song at a time, and says what became of them', async () => {
  const songs = ['One', 'Two'].map((title, at) => ({ id: `abcdefghij01234${at}`, title, link: `https://music.test/s/abcdefghij01234${at}`, publishedAt: '2026-01-01T00:00:00.000Z', listed: true }));
  let answer!: (reply: object) => void;
  const updateGlyphs = jest.fn(() => new Promise((resolve) => { answer = resolve; }));
  const context = async () => ({ ok: true as const, data: { title: 'Song', seconds: 60, transitions: 0, signedIn: true, songs } });
  render(<SongPublishDialog publishing={{ context, updateGlyphs } as unknown as SongPublishing} arrangementName="Song" onClose={jest.fn()} />);
  const two = await screen.findByRole('button', { name: 'Update the Glyphs of Two' });
  const one = screen.getByRole('button', { name: 'Update the Glyphs of One' });
  fireEvent.click(two);
  expect(two.textContent).toBe('Updating…');
  expect([one, two].every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
  await act(async () => answer({ ok: true, data: { scenes: 2 } }));
  expect(screen.getByTestId('publish-glyphs-state').textContent).toBe('“Two” shows the Glyphs of this project now. Its sound and its link stay as they are.');
  fireEvent.click(one);
  await act(async () => answer({ ok: false, error: 'The music site did not take the Glyphs, so the song keeps the ones it has. Try again in a moment.' }));
  expect(screen.getByTestId('publish-problem').textContent).toMatch(/keeps the ones it has/);
  expect(screen.getByTestId('publish-glyphs-state').textContent).toBe('');
  expect(updateGlyphs.mock.calls).toEqual([[songs[1].id], [songs[0].id]]);
});
it('says what the song will not have before it is published: a Solo that was left on, and a scene without any sound', async () => {
  const leftOut = { soloedRows: [{ name: 'Lead (Verse)' }], silencedRows: [{ name: 'Kick (Drop)' }], silentScenes: [{ name: 'Drop' }] };
  const context = async () => ({ ok: true as const, data: { title: 'Song', seconds: 60, transitions: 0, signedIn: true, songs: [], leftOut } });
  render(<SongPublishDialog publishing={{ context } as unknown as SongPublishing} arrangementName="Song" onClose={jest.fn()} />);
  const told = (await screen.findByTestId('publish-left-out')).textContent;
  expect(told).toContain('Solo is on in the Arranger for Lead (Verse). Nothing is heard in the scene Drop.');
  expect(told).toContain('Kick (Drop)');
  expect((screen.getByTestId('publish-start') as HTMLButtonElement).disabled).toBe(false);
});
