/**
 * ProjectSaveProgressModal — blocking "Saving Project…" overlay driven by
 * `project:save-progress` pushes. Verifies the anti-flash timing contract:
 * appears only when a save outlives the show delay, lingers a minimum time
 * once shown, and never appears for fast saves.
 */
import React from 'react';
import { render, screen, act } from '@testing-library/react';
import { ProjectSaveProgressModal } from '../ProjectSaveProgressModal';

type SaveProgressEvent = { active: boolean; projectId?: string; filePath?: string };

let listener: ((data: SaveProgressEvent) => void) | null = null;
const unsubscribe = jest.fn();

beforeEach(() => {
  jest.useFakeTimers();
  listener = null;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    binding: {
      onSaveProgress: (cb: (data: SaveProgressEvent) => void): (() => void) => {
        listener = cb;
        return unsubscribe;
      },
    },
  };
});

afterEach(() => {
  jest.useRealTimers();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const modal = (): HTMLElement | null => screen.queryByTestId('project-save-progress-modal');

it('appears after the show delay, blocks while saving, and lingers before hiding', () => {
  render(<ProjectSaveProgressModal />);
  expect(modal()).toBeNull();

  act(() => listener!({ active: true, filePath: '/albums/set.sas' }));
  expect(modal()).toBeNull(); // inside the show delay — no flash yet

  act(() => jest.advanceTimersByTime(250));
  expect(modal()).not.toBeNull();
  expect(screen.getByText('Saving Project…')).toBeTruthy();
  expect(screen.getByText('/albums/set.sas')).toBeTruthy();

  // Save lands → modal lingers (completes to "Project Saved") instead of
  // vanishing the same frame.
  act(() => listener!({ active: false, filePath: '/albums/set.sas' }));
  expect(modal()).not.toBeNull();
  expect(screen.getByText('Project Saved')).toBeTruthy();

  act(() => jest.advanceTimersByTime(700));
  expect(modal()).toBeNull();
});

it('never appears for a save faster than the show delay', () => {
  render(<ProjectSaveProgressModal />);

  act(() => listener!({ active: true, filePath: '/albums/set.sas' }));
  act(() => listener!({ active: false, filePath: '/albums/set.sas' }));
  act(() => jest.advanceTimersByTime(5000));

  expect(modal()).toBeNull();
});

it('stays up across back-to-back saves instead of flickering', () => {
  render(<ProjectSaveProgressModal />);

  act(() => listener!({ active: true, filePath: '/a.sas' }));
  act(() => jest.advanceTimersByTime(250));
  expect(modal()).not.toBeNull();

  // First save ends; a second one starts during the linger window.
  act(() => listener!({ active: false, filePath: '/a.sas' }));
  act(() => listener!({ active: true, filePath: '/a.sas' }));
  act(() => jest.advanceTimersByTime(2000));
  expect(modal()).not.toBeNull(); // still saving — hide timer was cancelled

  act(() => listener!({ active: false, filePath: '/a.sas' }));
  act(() => jest.advanceTimersByTime(700));
  expect(modal()).toBeNull();
});

it('renders nothing and stays idle without the preload bridge', () => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  render(<ProjectSaveProgressModal />);
  act(() => jest.advanceTimersByTime(5000));
  expect(modal()).toBeNull();
});
