import React from 'react';
import { render } from '@testing-library/react';
import { DroppedFilesNotice } from '../DroppedFilesNotice';

const showToast = jest.fn();
jest.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ showToast }) }));

const drag = (kind: 'dragover' | 'drop', types: string[]): Event => {
  const event = Object.assign(new Event(kind, { bubbles: true, cancelable: true }), { dataTransfer: { types } });
  document.body.dispatchEvent(event);
  return event;
};

beforeEach(() => showToast.mockClear());

it('answers dropped files in words and keeps the page', () => {
  render(<DroppedFilesNotice />);
  expect(drag('dragover', ['Files']).defaultPrevented).toBe(true);
  expect(showToast).not.toHaveBeenCalled();
  expect(drag('drop', ['Files']).defaultPrevented).toBe(true);
  expect(showToast).toHaveBeenCalledTimes(1);
});

it('leaves rows dragged inside Studio, and dragged text, alone', () => {
  render(<DroppedFilesNotice />);
  for (const kind of ['dragover', 'drop'] as const) expect(drag(kind, ['text/plain']).defaultPrevented).toBe(false);
  expect(showToast).not.toHaveBeenCalled();
});
