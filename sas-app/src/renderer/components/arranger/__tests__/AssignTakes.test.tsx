/**
 * @jest-environment jsdom
 *
 * S-318 / S-320 (lyrics per verse): the arranger's "Takes in order" button — takes play by position by
 * themselves (contract 0.11.0), so the button shows only when a section has a pinned take (a plan, apply:false,
 * asked on each arrangement change, says 'planned'); one click clears the pins (one undo step) and says which
 * take each section plays, with Undo; a refusal is one plain line.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import type { AssignTakesOutcome } from '../../../../shared/types/assign-takes.types';
import { AssignTakesControl } from '../AssignTakes';

const group = {
  sceneId: 'verse',
  sceneName: 'Verse',
  groupId: 'g1',
  takes: 3,
  instances: [1, 2, 3].map((k) => ({ instanceId: `i${k}`, label: `Verse (${k})`, ordinal: k, take: k, picked: false, changed: k === 3 })),
};
const outcome = (status: AssignTakesOutcome['status'], summary: string): AssignTakesOutcome => ({
  status,
  groups: status === 'nothing-to-assign' ? [] : [group],
  applied: status === 'applied' ? 1 : 0,
  dropped: [],
  pruned: 0,
  summary,
});

let api: { assignTakes: jest.Mock };

beforeEach(() => {
  api = {
    assignTakes: jest.fn(async (req: { apply?: boolean }) =>
      req.apply === false
        ? { ok: true, data: outcome('planned', 'Would put the takes back in order — Verse: takes 1 · 2 · 3.') }
        : { ok: true, data: outcome('applied', 'Takes play in order — Verse: takes 1 · 2 · 3.') }
    ),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = { arrangement: api };
});
afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

it.each([
  ['no scene has takes', outcome('nothing-to-assign', 'No takes here — nothing to change.')],
  ['the takes already play in order', outcome('already-assigned', 'Takes already play in order — Verse: takes 1 · 2 · 3.')],
])('is hidden when %s', async (_why, plan) => {
  api.assignTakes.mockResolvedValue({ ok: true, data: plan });
  render(<AssignTakesControl doc={{ id: 'a' }} onUndo={jest.fn()} />);
  await waitFor(() => expect(api.assignTakes).toHaveBeenCalledWith({ apply: false }));
  expect(screen.queryByTestId('assign-takes')).toBeNull();
});

it('is hidden with no arrangement (and asks nothing)', () => {
  render(<AssignTakesControl doc={null} onUndo={jest.fn()} />);
  expect(screen.queryByTestId('assign-takes')).toBeNull();
  expect(api.assignTakes).not.toHaveBeenCalled();
});

it('a pinned take shows it; one click puts the takes back in order, with Undo; the result line stays after the reload', async () => {
  const onUndo = jest.fn();
  const onApplied = jest.fn();
  const view = render(<AssignTakesControl doc={{ id: 'a' }} onUndo={onUndo} onApplied={onApplied} />);
  await waitFor(() => expect(screen.getByTestId('assign-takes-run')).toBeTruthy());
  expect(screen.getByTestId('assign-takes-run').textContent).toBe('Takes in order');
  expect(screen.getByTestId('assign-takes-run').getAttribute('title')).toContain('Would put the takes back in order');
  await act(async () => {
    fireEvent.click(screen.getByTestId('assign-takes-run'));
  });
  await waitFor(() => expect(screen.getByTestId('assign-takes-result')).toBeTruthy());
  expect(api.assignTakes).toHaveBeenLastCalledWith({ apply: true });
  expect(screen.getByTestId('assign-takes-result').textContent).toContain('Takes play in order — Verse: takes 1 · 2 · 3.');
  expect(onApplied).toHaveBeenCalledTimes(1);
  // The editor reloads: the new plan has nothing left to do — the result + Undo stay, the button is disabled.
  api.assignTakes.mockResolvedValue({ ok: true, data: outcome('already-assigned', 'Takes already play in order — Verse: takes 1 · 2 · 3.') });
  view.rerender(<AssignTakesControl doc={{ id: 'b' }} onUndo={onUndo} onApplied={onApplied} />);
  await waitFor(() => expect((screen.getByTestId('assign-takes-run') as HTMLButtonElement).disabled).toBe(true));
  fireEvent.click(screen.getByTestId('assign-takes-undo'));
  expect(onUndo).toHaveBeenCalledTimes(1);
});

it('a refusal is one plain line', async () => {
  render(<AssignTakesControl doc={{ id: 'a' }} onUndo={jest.fn()} />);
  await waitFor(() => expect(screen.getByTestId('assign-takes-run')).toBeTruthy());
  api.assignTakes.mockResolvedValue({ ok: false, errorCode: 'ARRANGEMENT_EMPTY', userMessage: 'This project has no arrangement yet — Arrange first.' });
  await act(async () => {
    fireEvent.click(screen.getByTestId('assign-takes-run'));
  });
  await waitFor(() => expect(screen.getByTestId('assign-takes-error').textContent).toBe('This project has no arrangement yet — Arrange first.'));
});
