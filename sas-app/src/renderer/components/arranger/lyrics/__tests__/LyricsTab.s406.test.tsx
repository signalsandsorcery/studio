/**
 * S-406 — the Lyrics tab over a fake `tools:execute`: it reads lyrics_get, writes through the tools only (lines on
 * blur, role, lock, Repeat, the description), re-reads on `lyrics:changed`, and shows the song-writer button
 * disabled with its reason when no write_song_lyrics skill is registered (enabled and calling it when one is).
 */
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { LyricsTab } from '../LyricsTab';
import { useSongHasWords } from '../useSongHasWords';
import type { SongLyricsSectionView, SongLyricsView } from '../../../../../shared/types/song-lyrics.types';

const section = (instanceId: string, sceneId: string, extra: Partial<SongLyricsSectionView> = {}): SongLyricsSectionView => ({
  instanceId,
  sceneId,
  sceneName: sceneId,
  label: instanceId,
  index: 0,
  occurrence: 1,
  startBar: 1,
  bars: 4,
  lines: [],
  locks: [],
  hints: [],
  role: null,
  sameAs: null,
  take: null,
  renderedSig: null,
  voiceTrackDbId: 'voice',
  status: 'empty',
  inDocument: true,
  ...extra,
});

let view: SongLyricsView;
let calls: Array<{ tool: string; params: Record<string, unknown> }>;
let domainListener: ((e: unknown) => void) | null;
/** The desktop app wraps a tool's answer; the Web app does not. */
let wrapped = true;
let answers: Record<string, unknown> = {};

function install(): void {
  calls = [];
  domainListener = null;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      tools: {
        execute: async (tool: string, params: Record<string, unknown> = {}): Promise<unknown> => {
          calls.push({ tool, params });
          const answer = answers[tool] ?? (tool === 'lyrics_get' ? { success: true, message: '', changes: view } : { success: true, message: 'ok', changes: {} });
          return wrapped ? { success: true, result: answer } : answer;
        },
      },
      events: {
        onDomainEvent: (type: string, cb: (e: unknown) => void): (() => void) => {
          if (type === 'lyrics:changed') domainListener = cb;
          return () => undefined;
        },
      },
    },
  });
}

const writes = (): Array<{ tool: string; params: Record<string, unknown> }> => calls.filter((c) => c.tool !== 'lyrics_get');

beforeEach(() => {
  wrapped = true;
  answers = {};
  view = {
    projectId: 'p',
    arrangementId: 'a',
    description: '',
    sections: [
      section('c1', 'C', { label: 'Chorus', role: 'chorus', lines: ['la la', 'la'], status: 'written' }),
      section('c2', 'C', { label: 'Chorus (2)', role: 'chorus' }),
      section('i1', 'I', { label: 'Intro', voiceTrackDbId: null, inDocument: false }),
    ],
    spare: [],
    updatedAt: 1,
    songWriters: [],
  };
  install();
});

function renderTab(onOpen: jest.Mock = jest.fn(), onSelect: jest.Mock = jest.fn()): void {
  render(<LyricsTab boundProjectId="p" arrangementDoc={{}} selection={[]} onSelectSection={onSelect} onOpenSection={onOpen} />);
}

describe('LyricsTab (S-406)', () => {
  it('cards in song order with status; the song writer is disabled with an honest reason when none is registered', async () => {
    renderTab();
    await screen.findByTestId('lyrics-card-c1');
    expect(screen.getByTestId('lyrics-status-c1').textContent).toBe('written');
    const write = screen.getByTestId('lyrics-write-song') as HTMLButtonElement;
    expect(write.disabled).toBe(true);
    expect(write.title).toMatch(/not registered/);
    expect(screen.getByTestId('lyrics-add-vocals-i1')).toBeTruthy(); // instrumental: greyed, + add vocals
  });

  it.each([['the desktop app', true], ['the Web app', false]])('in %s it shows the lines, and a refused edit says why', async (_where, wraps) => {
    wrapped = wraps;
    answers.lyrics_set_section = { success: false, message: 'This section is being sung.', error: 'busy', changes: {} };
    renderTab();
    const lines = within(await screen.findByTestId('lyrics-card-c1')).getAllByRole('textbox').find((box) => (box as HTMLTextAreaElement).value.includes('la la'))!;
    fireEvent.change(lines, { target: { value: 'oh oh' } });
    await act(async () => { fireEvent.blur(lines); });
    expect(await screen.findByText(/This section is being sung/)).toBeTruthy();
  });

  it.each([['the desktop app', true], ['the Web app', false]])('in %s the arranger knows whether the song has words', async (_where, wraps) => {
    wrapped = wraps;
    const doc = {};
    const words = renderHook(() => useSongHasWords('p', doc));
    await waitFor(() => expect(words.result.current).toBe(true));
    view = { ...view, sections: view.sections.map((s) => ({ ...s, lines: [] })) };
    act(() => domainListener?.({ type: 'lyrics:changed' }));
    await waitFor(() => expect(words.result.current).toBe(false));
  });

  it('every edit is a tools:execute call: lines on blur, role, a lock, Repeat <section>, the description', async () => {
    renderTab();
    const lines = (await screen.findByTestId('lyrics-lines-c1')) as HTMLTextAreaElement;
    fireEvent.change(lines, { target: { value: 'new one\nnew two\n' } });
    fireEvent.blur(lines);
    await waitFor(() => expect(writes()[0]).toEqual({ tool: 'lyrics_set_section', params: { instanceId: 'c1', lines: ['new one', 'new two'] } }));

    fireEvent.click(screen.getByTestId('lyrics-lock-c1-1'));
    await waitFor(() => expect(writes()[1]).toEqual({ tool: 'lyrics_set_section', params: { instanceId: 'c1', locks: [1] } }));

    fireEvent.click(screen.getByTestId('lyrics-repeat-c2'));
    await waitFor(() => expect(writes()[2]).toEqual({ tool: 'lyrics_set_section', params: { instanceId: 'c2', sameAs: 'c1', vary: true } }));

    const role = screen.getByTestId('lyrics-role-c2') as HTMLInputElement;
    fireEvent.change(role, { target: { value: 'Bridge' } });
    fireEvent.blur(role);
    await waitFor(() => expect(writes()[3]).toEqual({ tool: 'lyrics_set_section', params: { instanceId: 'c2', role: 'Bridge' } }));

    const desc = screen.getByTestId('lyrics-description') as HTMLInputElement;
    fireEvent.change(desc, { target: { value: 'a confession' } });
    fireEvent.blur(desc);
    await waitFor(() => expect(writes()[4]).toEqual({ tool: 'lyrics_set_description', params: { description: 'a confession' } }));
  });

  it('re-reads on lyrics:changed; "+ add vocals" opens the section; a registered writer is called by the button', async () => {
    const onOpen = jest.fn();
    renderTab(onOpen);
    await screen.findByTestId('lyrics-card-c1');
    fireEvent.click(screen.getByTestId('lyrics-add-vocals-i1'));
    expect(onOpen).toHaveBeenCalledWith('i1');

    view = { ...view, songWriters: ['plugin:@x/vocals:write_song_lyrics'] };
    const reads = calls.filter((c) => c.tool === 'lyrics_get').length;
    await act(async () => {
      domainListener?.({ type: 'lyrics:changed' });
    });
    await waitFor(() => expect(calls.filter((c) => c.tool === 'lyrics_get').length).toBeGreaterThan(reads));
    const write = screen.getByTestId('lyrics-write-song') as HTMLButtonElement;
    await waitFor(() => expect(write.disabled).toBe(false));
    fireEvent.click(write);
    await waitFor(() => expect(writes()).toContainEqual({ tool: 'plugin:@x/vocals:write_song_lyrics', params: {} }));
  });
});
