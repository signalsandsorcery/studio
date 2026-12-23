/** @jest-environment jsdom */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SONG_ROOM } from '../../services/browserStorageRoom';
import { StorageRoomNotice } from '../StorageRoomNotice';

const fill = (share: number): void => localStorage.setItem('song', 'x'.repeat(Math.round(share * SONG_ROOM)));
const wait = (ms: number): void => { act(() => { jest.advanceTimersByTime(ms); }); };
const notice = (): HTMLElement | null => screen.queryByTestId('storage-room-notice');

describe('StorageRoomNotice', () => {
  beforeEach(() => { jest.useFakeTimers(); localStorage.clear(); });
  afterEach(() => { jest.useRealTimers(); localStorage.clear(); });

  it('says nothing below 60 %, and how much is used above it', () => {
    fill(0.55);
    render(<StorageRoomNotice />);
    wait(3000);
    expect(notice()).toBeNull();
    fill(0.63);
    wait(60_000);
    expect(notice()?.textContent).toContain('About 63% is used');
  });

  it('stays closed until clearly more is used', () => {
    fill(0.63);
    render(<StorageRoomNotice />);
    wait(3000);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(notice()).toBeNull();
    fill(0.7);
    wait(60_000);
    expect(notice()).toBeNull();
    fill(0.75);
    wait(60_000);
    expect(notice()?.textContent).toContain('About 75% is used');
  });
});
