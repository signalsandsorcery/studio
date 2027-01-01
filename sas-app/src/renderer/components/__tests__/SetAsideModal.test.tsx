/** The list of set-aside edits: what is picked comes back, with what it needs, and the answer is shown. */
import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { SetAsideModal } from '../SetAsideModal';

const edit = (seq: number, what: string, more: object = {}): object => ({ seq, at: 0, what, canRestore: true, needs: [], ...more });
const list = (edits: object[], more: object = {}): object => ({ success: true, changes: { sets: [{ saved: 'trash/a', edits, forgotten: 0 }], unread: 0, writable: true, restorable: 1, ...more } });
const execute = jest.fn<Promise<unknown>, [string, Record<string, unknown>]>();
const asked = (): unknown[] => execute.mock.calls.filter(([name]) => name === 'project_set_aside_restore').map(([, params]) => params);

beforeEach(() => {
  execute.mockReset();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { tools: { execute } } });
});

test('an edit goes with what it was built on, and only what is picked is asked for', async () => {
  const before = list([edit(1, 'Add audio'), edit(2, 'Change details', { needs: [1] }), edit(3, 'Change volume'), edit(4, 'Mute', { canRestore: false, reason: 'You changed it later.' })]);
  execute.mockResolvedValueOnce(before);
  render(<SetAsideModal onClose={jest.fn()} />);
  const row = async (what: string): Promise<HTMLInputElement> => screen.findByRole<HTMLInputElement>('checkbox', { name: new RegExp(`^${what}`) });
  expect((await row('Mute')).disabled).toBe(true);
  screen.getByText('You changed it later.');
  const press = screen.getByTestId<HTMLButtonElement>('set-aside-bring-back');
  expect(press.textContent).toBe('Bring Back 3 Edits');
  fireEvent.click(await row('Add audio'));
  expect((await row('Change details')).checked).toBe(false);
  expect(press.textContent).toBe('Bring Back 1 Edit');
  fireEvent.click(await row('Change details'));
  expect((await row('Add audio')).checked).toBe(true);
  fireEvent.click(await row('Change volume'));

  execute.mockResolvedValueOnce({ success: true, message: 'Brought back 2 edits.' }).mockResolvedValueOnce(list([edit(1, 'Add audio', { canRestore: false, reason: 'It is back already.' })]));
  fireEvent.click(press);
  await screen.findByText('Brought back 2 edits.');
  expect(asked()).toEqual([{ saved: 'trash/a', seqs: [1, 2] }]);
  await within(screen.getByTestId('set-aside-set')).findByText('It is back already.');
  expect(press.disabled).toBe(true);
});

test('a refusal and a list that cannot be read are said, not shown as an empty list', async () => {
  execute.mockResolvedValueOnce({ success: false, message: 'The engine is busy.' });
  render(<SetAsideModal onClose={jest.fn()} />);
  expect((await screen.findByRole('alert')).textContent).toBe('The engine is busy.');
  expect(screen.queryByTestId('set-aside-none')).toBeNull();
});

test('a read-only project offers nothing to press; Escape closes', async () => {
  const onClose = jest.fn();
  execute.mockResolvedValueOnce(list([edit(1, 'Add audio')], { writable: false }));
  render(<SetAsideModal onClose={onClose} />);
  await screen.findByText(/read-only/);
  expect(screen.getByTestId<HTMLButtonElement>('set-aside-bring-back').disabled).toBe(true);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledTimes(1);
});
