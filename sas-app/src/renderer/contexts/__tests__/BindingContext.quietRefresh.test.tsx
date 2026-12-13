/**
 * @jest-environment jsdom
 *
 * S-222 (D-094): the 30 s binding health refresh used to re-render every consumer — the whole
 * workstation — twice a minute even when nothing changed (a fresh boundProject object, a loading
 * toggle, an unmemoized context value). Unchanged data now keeps the context value; a real change
 * still renders.
 */
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { BindingProvider, sameBoundProject, useBinding } from '../BindingContext';

jest.mock('../ConnectionContext', () => ({ useConnection: () => ({ isAllSystemsConnected: true }) }));

const project = { projectId: 'p1', projectName: 'yapyap', path: '/x.sasproject', documentId: 'd1' };
const mockGetState = jest.fn();

beforeAll(() => {
  (global.window as unknown as Record<string, unknown>).electronAPI = {
    binding: { getState: mockGetState, bind: jest.fn(), unbind: jest.fn(), launchProject: jest.fn() },
  };
});

let renders = 0;
function Consumer(): React.ReactElement {
  const { boundProject } = useBinding();
  renders += 1;
  return <span data-testid="name">{boundProject?.projectName ?? 'none'}</span>;
}

const stateWith = (name: string): Record<string, unknown> => ({
  success: true,
  state: 'BOUND',
  boundProject: { ...project, projectName: name },
  engineConnected: true,
  canOperate: true,
  requiredAction: 'none',
});

describe('sameBoundProject', () => {
  it('equal field by field; any moved field, or bound ⇄ unbound, is a change', () => {
    expect(sameBoundProject(project, { ...project })).toBe(true);
    expect(sameBoundProject(null, null)).toBe(true);
    expect(sameBoundProject(project, { ...project, projectName: 'yapyap 2' })).toBe(false);
    expect(sameBoundProject(project, { ...project, path: '/y.sasproject' })).toBe(false);
    expect(sameBoundProject(project, null)).toBe(false);
  });
});

describe('the 30 s health refresh', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    renders = 0;
    mockGetState.mockReset();
    mockGetState.mockResolvedValue(stateWith('yapyap'));
  });
  afterEach(() => jest.useRealTimers());

  it('unchanged data: no consumer re-render; a real change still renders', async () => {
    render(
      <BindingProvider>
        <Consumer />
      </BindingProvider>
    );
    await waitFor(() => expect(screen.getByTestId('name').textContent).toBe('yapyap'));
    await act(async () => {
      await Promise.resolve();
    });
    const settled = renders;

    await act(async () => {
      jest.advanceTimersByTime(30_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockGetState.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(renders).toBe(settled); // same project, same engine project: nothing re-rendered

    mockGetState.mockResolvedValue(stateWith('yapyap renamed'));
    await act(async () => {
      jest.advanceTimersByTime(30_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('name').textContent).toBe('yapyap renamed');
  });
});
