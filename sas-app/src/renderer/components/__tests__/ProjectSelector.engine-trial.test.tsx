/**
 * U3 in the project selector (Steve D-448): one New button, sending no argument (S-880 P10b: every New is a core
 * package; the "New Project (new engine)" button that only rendered with the retired switch on is gone). S-906 (Steve
 * 2026-11-25: "there is no distinction, remove labels around 'new'"): core rows carry no chip, whatever the reply holds.
 */

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockUseBinding = jest.fn();
jest.mock('../../contexts/BindingContext', () => ({ useBinding: () => mockUseBinding() }));

const mockListProjects = jest.fn();
const mockNewProject = jest.fn();
const mockSaveProjectAs = jest.fn();

beforeAll(() => {
  (global.window as unknown as Record<string, unknown>).electronAPI = {
    binding: {
      listProjects: mockListProjects,
      openProject: jest.fn(),
      removeProject: jest.fn(),
      saveProjectAs: mockSaveProjectAs,
      newProject: mockNewProject,
      openProjectFile: jest.fn(),
    },
  };
});

import { ProjectSelector } from '../ProjectSelector';

const legacyRow = { id: 'legacy-album', name: 'The Album', boundProjectPath: '/u/projects/album.sasproj', updatedAt: new Date().toISOString(), fileExists: true };

describe('ProjectSelector: New and the engine chips', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseBinding.mockReturnValue({
      boundProject: null,
      isLoading: false,
      engineConnected: false,
      refreshState: jest.fn().mockResolvedValue(undefined),
    });
  });

  it('one New button, which sends no argument; legacy rows carry no core chip', async () => {
    mockListProjects.mockResolvedValue({ success: true, projects: [legacyRow] });
    mockNewProject.mockResolvedValue({ success: true });
    render(<ProjectSelector />);
    await waitFor(() => expect(screen.getByText('The Album')).toBeTruthy());
    expect(screen.queryByTestId('project-selector-new-engine')).toBeNull();
    expect(screen.queryByTestId('project-new-engine-chip')).toBeNull();
    expect(document.querySelector('.project-engine-chip')).toBeNull();
    fireEvent.click(screen.getByText('+ New Project'));
    expect(mockNewProject).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('project-selector-new-name-input'), { target: { value: 'Neon Sketch' } });
    fireEvent.click(screen.getByTestId('project-selector-create-confirm'));
    await waitFor(() => expect(mockNewProject).toHaveBeenCalledTimes(1));
    expect(mockNewProject.mock.calls[0]).toEqual([{ name: 'Neon Sketch' }]);
  });

  it('S-906: core rows carry no "new" chip (even from a stale main that still sends one); refused legacy rows keep theirs; one New button', async () => {
    mockListProjects.mockResolvedValue({
      success: true,
      engineImpl: 'core', // a stale field from an older main process: ignored
      projects: [
        { ...legacyRow, kind: 'legacy', openable: false, engineLabel: 'Legacy engine', engineTooltip: 'old engine' },
        { id: 'core:/m/New engine/Song.sasproject', name: 'Song', boundProjectPath: '/m/New engine/Song.sasproject', updatedAt: new Date().toISOString(), fileExists: true, kind: 'core', openable: true, engineLabel: 'New engine', engineTooltip: 'new' },
      ],
    });
    mockNewProject.mockResolvedValue({ success: false, error: 'stop' });
    render(<ProjectSelector />);
    await waitFor(() => expect(screen.getByText('Song')).toBeTruthy());
    expect(screen.queryByTestId('project-new-engine-chip')).toBeNull();
    expect(screen.queryByText('New engine')).toBeNull();
    expect(document.querySelectorAll('.project-engine-chip')).toHaveLength(1);
    expect(screen.getByText('Legacy engine')).toBeTruthy();
    expect(screen.queryByTestId('project-selector-new-engine')).toBeNull();
    expect(screen.queryByText('+ New Project (new engine)')).toBeNull();
    fireEvent.click(screen.getByText('+ New Project'));
    fireEvent.change(screen.getByTestId('project-selector-new-name-input'), { target: { value: 'Second Sketch' } });
    fireEvent.click(screen.getByTestId('project-selector-create-confirm'));
    await waitFor(() => expect(mockNewProject).toHaveBeenCalledTimes(1));
    expect(mockNewProject.mock.calls[0]).toEqual([{ name: 'Second Sketch' }]);
  });
});
