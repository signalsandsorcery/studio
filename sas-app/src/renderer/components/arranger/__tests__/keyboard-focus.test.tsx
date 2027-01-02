/** With the keyboard alone: where the focus is when a dialog opens and after the button that had it has gone. */
import React, { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { PublishedSong, SongPublishing } from '../../../../shared/types/song-publish.types';
import type { SceneTransitions, TransitionPairList } from '../../../../shared/types/song-transitions.types';
import { SongPublishDialog } from '../SongPublishDialog';
import { TransitionsTab } from '../TransitionsTab';

const song: PublishedSong = { id: 'abcdefghij012345', title: 'One', link: 'https://music.test/s/abcdefghij012345', publishedAt: '2026-01-01T00:00:00.000Z', listed: true };
const press = (element: HTMLElement): Promise<void> => act(async () => { element.focus(); fireEvent.click(element); });
const tab = (shiftKey = false): boolean => fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey });
const at = (): string | null | undefined => document.activeElement?.getAttribute('data-testid');

describe('the Publish dialog', () => {
  let answer!: (reply: object) => void;
  const openIt = async (songs: PublishedSong[] = []): Promise<void> => {
    const publishing = {
      context: async () => ({ ok: true, data: { title: 'Song', seconds: 60, transitions: 0, signedIn: true, songs } }),
      publish: (_: object, progress: (percent: number, message: string) => void) => { progress(40, 'Sending'); return new Promise((resolve) => { answer = resolve; }); },
      state: async () => ({ ok: true, data: { state: 'live', retryAfter: 15 } }),
      takeDown: async () => { songs = []; return { ok: true, data: undefined }; },
    } as unknown as SongPublishing;
    const Page: React.FC = () => {
      const [open, setOpen] = useState(false);
      return <><button data-testid="opener" onClick={(): void => setOpen(true)}>Publish…</button>{open && <SongPublishDialog publishing={publishing} arrangementName="Song" onClose={(): void => setOpen(false)} />}</>;
    };
    render(<Page />);
    await press(screen.getByTestId('opener'));
  };

  it('takes the focus, keeps Tab inside, and gives the focus back on Escape', async () => {
    await openIt();
    expect(at()).toBe('song-publish');
    expect(tab(true)).toBe(false);
    expect(at()).toBe('publish-start');
    expect(tab()).toBe(false);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Dismiss publish dialog');
    expect(tab(true)).toBe(false);
    expect(at()).toBe('publish-start');
    screen.getByTestId('publish-title').focus();
    expect(tab()).toBe(true); // the browser's own step
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
    expect(screen.queryByTestId('song-publish')).toBeNull();
    expect(at()).toBe('opener');
  });

  it('goes from step to step, and says how far it is', async () => {
    await openIt();
    await press(screen.getByTestId('publish-start'));
    expect(at()).toBe('publish-running');
    const bar = screen.getByRole('progressbar', { name: 'Publishing the song' });
    expect([bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuetext')]).toEqual(['40', '40%, Sending']);
    await act(async () => answer({ ok: false, error: 'No connection.' }));
    expect(at()).toBe('publish-failed');
    await press(screen.getByRole('button', { name: 'Back' }));
    expect(at()).toBe('song-publish');
    await press(screen.getByTestId('publish-start'));
    await act(async () => answer({ ok: true, data: { song, again: false } }));
    expect(at()).toBe('publish-done');
    expect(screen.getByRole('group', { name: 'Published. This is its link:' })).toBe(document.activeElement);
  });

  it('leaves the focus where somebody works when a step ends', async () => {
    await openIt();
    await press(screen.getByTestId('publish-start'));
    const other = screen.getByTestId('opener');
    other.focus();
    await act(async () => answer({ ok: true, data: { song, again: false } }));
    expect(document.activeElement).toBe(other);
  });

  it('asks about the song before it is taken down, and not on the button that does it', async () => {
    await openIt([song]);
    await press(screen.getByTestId('publish-take-down'));
    expect(screen.getByRole('group', { name: 'Take down One?' }).contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.tagName).toBe('SPAN');
    await press(screen.getByTestId('publish-take-down-yes'));
    expect(screen.queryByTestId('publish-songs')).toBeNull();
    expect(at()).toBe('song-publish');
  });
});

describe('the Transitions tab', () => {
  let finish!: () => void;
  const openIt = async (): Promise<void> => {
    const pair = (id: string, made: object[] = []) => ({ id, from: id[0].toUpperCase(), to: id[2].toUpperCase(), inSong: 1, bars: [1, 2], proposals: [{ type: 'riser', bars: 2, why: '' }], made, chosen: [] });
    let list = { projectId: 'p', pairs: [pair('a>b'), pair('b>a', [{ id: 't1', type: 'riser', bars: 1 }])], notInSong: [], left: 7, signedIn: true, making: [] } as unknown as TransitionPairList;
    const reply = async () => ({ ok: true, data: list });
    render(<TransitionsTab transitions={{
      list: reply, choose: reply, stop: async () => undefined, onProgress: () => () => undefined, onChanged: () => () => undefined,
      remove: async () => { list = { ...list, pairs: [pair('a>b'), pair('b>a')] as never }; return { ok: true, data: list }; },
      make: () => new Promise((resolve) => { finish = () => resolve({ ok: true, data: { list, made: [{ option: 't2' }, { option: 't3' }] } } as never); }),
    } as unknown as SceneTransitions} boundProjectId="p" arrangement={{}} />);
    await act(async () => undefined);
  };

  it('the question has the focus, not its Yes; Escape takes it back', async () => {
    await openIt();
    await press(screen.getByTestId('transitions-generate-all'));
    expect(at()).toBe('transitions-ask');
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); });
    expect(screen.queryByTestId('transitions-ask')).toBeNull();
    expect(document.activeElement?.contains(screen.getByTestId('transitions-generate-all'))).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('says that it makes them and that they were made, in one place that is always there', async () => {
    await openIt();
    const said = screen.getByTestId('transitions-said');
    expect(said.textContent).toBe('');
    await press(screen.getByTestId('transitions-generate-all'));
    await press(screen.getByTestId('transitions-make-yes'));
    expect(said.textContent).toBe('Making 2 transitions…');
    expect(document.activeElement?.contains(screen.getByTestId('transition-cancel'))).toBe(true);
    await act(async () => finish());
    expect(said.textContent).toBe('2 transitions were made.');
  });

  it('a deleted transition leaves the focus in its row', async () => {
    await openIt();
    await press(screen.getByTestId('transition-remove'));
    expect(screen.queryByTestId('transition-made')).toBeNull();
    expect(document.activeElement?.closest('li')?.dataset.way).toBe('B to A');
  });
});
