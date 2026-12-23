import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { OtherTabNotice } from '../OtherTabNotice';
import { BrowserProjectSession } from '../../services/browserProjectSession';
import { browserStorageKey } from '../../services/browserClerkLoader';

const revision = browserStorageKey('sas-browser-writer-revision');
const otherTab = (key: string, value: string | null): void => act(() => {
  if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
  window.dispatchEvent(new StorageEvent('storage', { key }));
});

beforeEach(() => localStorage.clear());

it('shows while another tab has saved something newer, and not for a save that was taken back', () => {
  localStorage.setItem(revision, 'mine');
  new BrowserProjectSession();
  render(<OtherTabNotice />);
  expect(screen.queryByRole('alert')).toBeNull();
  otherTab('something-else', '1');
  expect(screen.queryByRole('alert')).toBeNull();
  otherTab(revision, 'theirs');
  expect(screen.getByRole('alert').textContent).toContain('This project changed in another tab');
  expect(screen.getByRole('button', { name: 'Load the latest' })).toBeTruthy();
  otherTab(revision, 'mine');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('shows when another tab opened another project', () => {
  new BrowserProjectSession();
  render(<OtherTabNotice />);
  otherTab(browserStorageKey('sas-browser-active-project'), 'another');
  expect(screen.getByRole('alert')).toBeTruthy();
});
