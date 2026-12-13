/**
 * @jest-environment jsdom
 *
 * S-406: "Takes in order" warns first when the song has words — the song's take pins keep each section's words with
 * it, and clearing them re-deals the words by position. Cancel changes nothing; "Put in order" applies as before.
 * Without words the button applies at once (unchanged). useSongHasWords reads lyrics_get through tools:execute.
 */
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';

import type { AssignTakesOutcome } from '../../../../shared/types/assign-takes.types';
import { AssignTakesControl, TAKES_IN_ORDER_LYRICS_WARNING } from '../AssignTakes';
import { useSongHasWords } from '../lyrics/useSongHasWords';

const outcome = (status: AssignTakesOutcome['status']): AssignTakesOutcome => ({ status, groups: [], applied: status === 'applied' ? 1 : 0, dropped: [], pruned: 0, summary: status });

let assignTakes: jest.Mock;
let lyricsLines: string[];
beforeEach(() => {
  lyricsLines = [];
  assignTakes = jest.fn(async (req: { apply?: boolean }) => ({ ok: true, data: outcome(req.apply === false ? 'planned' : 'applied') }));
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    arrangement: { assignTakes },
    tools: {
      execute: jest.fn(async () => ({
        success: true,
        message: '',
        changes: {
          projectId: 'p',
          arrangementId: 'a',
          description: '',
          spare: [],
          updatedAt: 1,
          songWriters: [],
          sections: [
            {
              instanceId: 'i1',
              sceneId: 's',
              sceneName: 's',
              label: 'Verse',
              index: 0,
              occurrence: 1,
              startBar: 1,
              bars: 4,
              lines: lyricsLines,
              locks: [],
              hints: [],
              role: null,
              sameAs: null,
              take: null,
              renderedSig: null,
              voiceTrackDbId: null,
              status: lyricsLines.length > 0 ? 'written' : 'empty',
              inDocument: true,
            },
          ],
        },
      })),
    },
  };
});
afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const applies = (): number => assignTakes.mock.calls.filter(([req]) => req.apply === true).length;

it('with words: the click asks first; Cancel changes nothing; "Put in order" applies', async () => {
  render(<AssignTakesControl doc={{ id: 'a' }} onUndo={jest.fn()} songHasWords />);
  const run = await screen.findByTestId('assign-takes-run');
  await waitFor(() => expect((run as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(run);
  expect(screen.getByTestId('assign-takes-lyrics-warning').textContent).toContain(TAKES_IN_ORDER_LYRICS_WARNING);
  fireEvent.click(screen.getByTestId('assign-takes-cancel'));
  expect(screen.queryByTestId('assign-takes-lyrics-warning')).toBeNull();
  expect(applies()).toBe(0);
  fireEvent.click(run);
  fireEvent.click(screen.getByTestId('assign-takes-confirm'));
  await waitFor(() => expect(applies()).toBe(1));
});

it('without words: the click applies at once (as before)', async () => {
  render(<AssignTakesControl doc={{ id: 'a' }} onUndo={jest.fn()} />);
  const run = await screen.findByTestId('assign-takes-run');
  await waitFor(() => expect((run as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(run);
  expect(screen.queryByTestId('assign-takes-lyrics-warning')).toBeNull();
  await waitFor(() => expect(applies()).toBe(1));
});

const DOC_A = { id: 'a' };
const DOC_B = { id: 'b' };

it('useSongHasWords: true when a section has lines, false when none does, false without a project or a tool door', async () => {
  lyricsLines = ['sung'];
  const words = renderHook(() => useSongHasWords('p', DOC_A));
  await waitFor(() => expect(words.result.current).toBe(true));
  lyricsLines = [];
  const none = renderHook(() => useSongHasWords('p', DOC_B));
  await waitFor(() => expect((window as unknown as { electronAPI: { tools: { execute: jest.Mock } } }).electronAPI.tools.execute).toHaveBeenCalledTimes(2));
  expect(none.result.current).toBe(false);
  expect(renderHook(() => useSongHasWords(null, DOC_A)).result.current).toBe(false);
  (window as unknown as { electronAPI: unknown }).electronAPI = {};
  expect(renderHook(() => useSongHasWords('p', DOC_A)).result.current).toBe(false);
});
