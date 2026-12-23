import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { UnreadableProjectNotice } from '../UnreadableProjectNotice';

const SCENES = 'sas_browser_project_state::';
const ACTIVE = 'sas-browser-active-project';

beforeEach(() => { localStorage.clear(); });

it('shows nothing for a project that can be read', () => {
  localStorage.setItem(ACTIVE, 'song');
  localStorage.setItem(`${SCENES}song`, '{"scenes":{}}');
  render(<UnreadableProjectNotice />);
  expect(screen.queryByTestId('unreadable-project')).toBeNull();
});

it('says so on opening, downloads exactly the stored text, and goes when another project opens', async () => {
  localStorage.setItem(ACTIVE, 'song');
  localStorage.setItem(`${SCENES}song`, '{"scenes":{"a"');
  let saved: Blob | undefined;
  URL.createObjectURL = jest.fn((blob: Blob) => { saved = blob; return 'blob:x'; }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = jest.fn();
  const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  render(<UnreadableProjectNotice />);
  expect(screen.getByRole('alert').textContent).toContain("This project can't be read");

  fireEvent.click(screen.getByText('Download its data'));
  expect(click).toHaveBeenCalledTimes(1);
  expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('unreadable-project-song.txt');
  const text = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.readAsText(saved!); });
  expect(text).toBe('{"scenes":{"a"');

  localStorage.setItem(ACTIVE, 'other');
  act(() => { window.dispatchEvent(new CustomEvent('sas:project-switched')); });
  expect(screen.queryByTestId('unreadable-project')).toBeNull();
});
