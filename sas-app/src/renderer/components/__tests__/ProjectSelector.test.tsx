/**
 * Unit tests for ProjectSelector component
 *
 * Tests the project selection UI for the "SAS as Controller" feature:
 * - Loading state
 * - Empty project list
 * - Project list rendering
 * - Bind to current project
 * - Open saved project
 * - Remove project from list
 * - Missing file handling
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Mock the BindingContext
const mockUseBinding = jest.fn();

jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => mockUseBinding()
}));

// Mock window.electronAPI
const mockListProjects = jest.fn();
const mockOpenProject = jest.fn();
const mockRemoveProject = jest.fn();
const mockSaveProjectAs = jest.fn();
const mockNewProject = jest.fn();
const mockOpenProjectFile = jest.fn();

beforeAll(() => {
  (global.window as unknown as Record<string, unknown>).electronAPI = {
    binding: {
      listProjects: mockListProjects,
      openProject: mockOpenProject,
      removeProject: mockRemoveProject,
      saveProjectAs: mockSaveProjectAs,
      newProject: mockNewProject,
      openProjectFile: mockOpenProjectFile
    }
  };
});

// Import component after mocks are set up
import { ProjectSelector } from '../ProjectSelector';

// Test data
const mockProjects = [
  {
    id: 'proj-1',
    name: 'My Song',
    boundProjectPath: '/path/to/my-song.rpp',
    updatedAt: new Date().toISOString(),
    fileExists: true
  },
  {
    id: 'proj-2',
    name: 'Old Beat',
    boundProjectPath: '/path/to/old-beat.rpp',
    updatedAt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(), // 1 week ago
    fileExists: true
  },
  {
    id: 'proj-3',
    name: 'Missing Project',
    boundProjectPath: '/path/to/missing.rpp',
    updatedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), // 1 month ago
    fileExists: false
  }
];

describe('ProjectSelector', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    // Default mock for useBinding
    mockUseBinding.mockReturnValue({
      boundProject: null,
      isLoading: false,
      engineConnected: false,
      refreshState: jest.fn().mockResolvedValue(undefined),
    });

    // Default mock for listProjects
    mockListProjects.mockResolvedValue({
      success: true,
      projects: []
    });
  });

  describe('row names and paths (binding:listProjects sends boundProjectPath)', () => {
    it('an "Untitled Project" row with no path shows a clear name instead of throwing (D-872)', async () => {
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [{ id: 'p-untitled', name: 'Untitled Project', updatedAt: '2026-12-01T00:00:00Z', fileExists: true }],
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.getByText('Untitled Project')).toBeTruthy();
      });
    });

    it('an "Untitled Project" row names itself from boundProjectPath, which is also the row tooltip', async () => {
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [{
          id: 'p-path', name: 'Untitled Project', boundProjectPath: '/songs/Night Drive.sasproj',
          updatedAt: '2026-12-01T00:00:00Z', fileExists: true,
        }],
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.getByText('Night Drive')).toBeTruthy();
      });
      expect(screen.getByText('Night Drive').closest('button')?.getAttribute('title')).toBe('/songs/Night Drive.sasproj');
    });
  });

  describe('Loading state', () => {
    it('should show loading message while fetching projects', async () => {
      // Create a promise that takes time to resolve
      mockListProjects.mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve({ success: true, projects: [] }), 100))
      );

      render(<ProjectSelector />);

      expect(screen.getByText('Loading projects...')).toBeTruthy();
    });
  });

  describe('Empty project list', () => {
    it('should show empty state when no saved projects and no current project', async () => {
      mockListProjects.mockResolvedValue({ success: true, projects: [] });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.getByText('No saved projects found.')).toBeTruthy();
        expect(screen.getByText('Create a new project to get started.')).toBeTruthy();
      });
    });

    it('should not show empty message when project is detected', async () => {
      mockUseBinding.mockReturnValue({
        boundProject: { projectId: 'core:/p/Current Project.sasproject', projectName: 'Current Project', path: '/p/Current Project.sasproject' },
        isLoading: false,
        engineConnected: true
      });
      mockListProjects.mockResolvedValue({ success: true, projects: [] });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.queryByText('No saved projects found.')).toBeNull();
      });
    });
  });

  describe('Project list rendering', () => {
    it('should render list of saved projects', async () => {
      mockListProjects.mockResolvedValue({ success: true, projects: mockProjects });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.getByText('My Song')).toBeTruthy();
        expect(screen.getByText('Old Beat')).toBeTruthy();
        expect(screen.getByText('Missing Project')).toBeTruthy();
      });
    });

    it('should show relative dates for projects', async () => {
      mockListProjects.mockResolvedValue({ success: true, projects: mockProjects });

      render(<ProjectSelector />);

      await waitFor(() => {
        // Should show relative timestamps like "just now", "1 week ago"
        expect(screen.getByText(/just now|mins ago|hours ago/)).toBeTruthy();
        expect(screen.getByText(/1 week ago/)).toBeTruthy();
        expect(screen.getByText(/1 month ago/)).toBeTruthy();
      });
    });

    it('should show remove button for each project', async () => {
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        const removeButton = screen.getByTitle('Remove from list');
        expect(removeButton).toBeTruthy();
        expect(removeButton.textContent).toBe('×');
      });
    });
  });

  describe('Missing file handling', () => {
    it('should show "File missing" label for missing projects', async () => {
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[2]] // Missing project
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.getByText('(File missing)')).toBeTruthy();
      });
    });

    it('should disable click for missing projects', async () => {
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[2]]
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        const projectButton = screen.getByRole('button', { name: /^(?!Remove).*Missing Project/i });
        expect(projectButton.hasAttribute('disabled')).toBe(true);
      });
    });
  });

  describe('Open saved project', () => {
    it('should call openProject when project clicked', async () => {
      mockOpenProject.mockResolvedValue({ success: true });
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        const projectButton = screen.getByRole('button', { name: /^(?!Remove).*My Song/i });
        fireEvent.click(projectButton);
      });

      expect(mockOpenProject).toHaveBeenCalledWith('proj-1');
    });

    it('should show error when openProject fails', async () => {
      mockOpenProject.mockResolvedValue({
        success: false,
        error: 'Failed to open project'
      });
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        const projectButton = screen.getByRole('button', { name: /^(?!Remove).*My Song/i });
        fireEvent.click(projectButton);
      });

      await waitFor(() => {
        expect(screen.getByText('Failed to open project')).toBeTruthy();
      });
    });
  });

  describe('Remove project from list', () => {
    it('should call removeProject when remove button clicked', async () => {
      mockRemoveProject.mockResolvedValue({ success: true });
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        const removeButton = screen.getByTitle('Remove from list');
        fireEvent.click(removeButton);
      });

      expect(mockRemoveProject).toHaveBeenCalledWith('proj-1');
    });

    it('should refresh list after removing project', async () => {
      mockRemoveProject.mockResolvedValue({ success: true });
      mockListProjects
        .mockResolvedValueOnce({ success: true, projects: [mockProjects[0]] })
        .mockResolvedValueOnce({ success: true, projects: [] }); // After removal

      render(<ProjectSelector />);

      await waitFor(() => {
        const removeButton = screen.getByTitle('Remove from list');
        fireEvent.click(removeButton);
      });

      await waitFor(() => {
        // listProjects should be called again after removal
        expect(mockListProjects).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('Error handling', () => {
    it('should show error when listProjects fails', async () => {
      mockListProjects.mockResolvedValue({
        success: false,
        error: 'Database error'
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.getByText('Database error')).toBeTruthy();
      });
    });

    it('should handle exception in listProjects', async () => {
      mockListProjects.mockRejectedValue(new Error('Network error'));

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.getByText('Network error')).toBeTruthy();
      });
    });
  });

  describe('Divider rendering', () => {
    it('should show divider when both current project and saved projects exist', async () => {
      mockUseBinding.mockReturnValue({
        boundProject: null,
        isLoading: false,
        engineConnected: true
      });
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.getByText('Load Existing Project')).toBeTruthy();
      });
    });

    it('should not show divider when no projects exist', async () => {
      mockListProjects.mockResolvedValue({
        success: true,
        projects: []
      });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.queryByText('Load Existing Project')).toBeNull();
      });
    });
  });

  describe('Callback handling', () => {
    it('should call onProjectBound when opening project succeeds', async () => {
      const onProjectBound = jest.fn();
      mockOpenProject.mockResolvedValue({ success: true });
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector onProjectBound={onProjectBound} />);

      await waitFor(() => {
        const projectButton = screen.getByRole('button', { name: /^(?!Remove).*My Song/i });
        fireEvent.click(projectButton);
      });

      await waitFor(() => {
        expect(onProjectBound).toHaveBeenCalled();
      });
    });

    it('should call onProjectSwitched with projectId when opening project succeeds', async () => {
      const onProjectSwitched = jest.fn();
      mockOpenProject.mockResolvedValue({ success: true, projectId: 'proj-1' });
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector onProjectSwitched={onProjectSwitched} />);

      await waitFor(() => {
        const projectButton = screen.getByRole('button', { name: /^(?!Remove).*My Song/i });
        fireEvent.click(projectButton);
      });

      await waitFor(() => {
        expect(onProjectSwitched).toHaveBeenCalledWith('proj-1');
      });
    });

    it('should call onProjectSwitched before onProjectBound', async () => {
      const callOrder: string[] = [];
      const onProjectBound = jest.fn(() => callOrder.push('onProjectBound'));
      const onProjectSwitched = jest.fn(() => callOrder.push('onProjectSwitched'));
      mockOpenProject.mockResolvedValue({ success: true, projectId: 'proj-1' });
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector onProjectBound={onProjectBound} onProjectSwitched={onProjectSwitched} />);

      await waitFor(() => {
        const projectButton = screen.getByRole('button', { name: /^(?!Remove).*My Song/i });
        fireEvent.click(projectButton);
      });

      await waitFor(() => {
        expect(callOrder).toEqual(['onProjectSwitched', 'onProjectBound']);
      });
    });

    it('should not call onProjectSwitched when projectId is not returned', async () => {
      const onProjectSwitched = jest.fn();
      mockOpenProject.mockResolvedValue({ success: true }); // No projectId
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector onProjectSwitched={onProjectSwitched} />);

      await waitFor(() => {
        const projectButton = screen.getByRole('button', { name: /^(?!Remove).*My Song/i });
        fireEvent.click(projectButton);
      });

      await waitFor(() => {
        // Should not be called because no projectId was returned
        expect(onProjectSwitched).not.toHaveBeenCalled();
      });
    });

    it('should not call onProjectSwitched when opening project fails', async () => {
      const onProjectSwitched = jest.fn();
      mockOpenProject.mockResolvedValue({ success: false, error: 'Failed' });
      mockListProjects.mockResolvedValue({
        success: true,
        projects: [mockProjects[0]]
      });

      render(<ProjectSelector onProjectSwitched={onProjectSwitched} />);

      await waitFor(() => {
        const projectButton = screen.getByRole('button', { name: /^(?!Remove).*My Song/i });
        fireEvent.click(projectButton);
      });

      await waitFor(() => {
        expect(onProjectSwitched).not.toHaveBeenCalled();
      });
    });
  });

  describe('Switch mode', () => {
    it('should show "Switch Project" title when mode is switch', async () => {
      mockListProjects.mockResolvedValue({ success: true, projects: mockProjects });

      render(<ProjectSelector mode="switch" onCancel={() => {}} />);

      await waitFor(() => {
        expect(screen.getByText('Switch Project')).toBeTruthy();
      });
    });

    it('should show "Select a Project" title when mode is bind', async () => {
      mockListProjects.mockResolvedValue({ success: true, projects: mockProjects });

      render(<ProjectSelector mode="bind" />);

      await waitFor(() => {
        expect(screen.getByText('Select a Project')).toBeTruthy();
      });
    });

    it('should show Cancel button when onCancel is provided', async () => {
      const onCancel = jest.fn();
      mockListProjects.mockResolvedValue({ success: true, projects: mockProjects });

      render(<ProjectSelector mode="switch" onCancel={onCancel} />);

      await waitFor(() => {
        expect(screen.getByText('Cancel')).toBeTruthy();
      });
    });

    it('should call onCancel when Cancel button is clicked', async () => {
      const onCancel = jest.fn();
      mockListProjects.mockResolvedValue({ success: true, projects: mockProjects });

      render(<ProjectSelector mode="switch" onCancel={onCancel} />);

      await waitFor(() => {
        const cancelButton = screen.getByText('Cancel');
        fireEvent.click(cancelButton);
      });

      expect(onCancel).toHaveBeenCalled();
    });

    it('should filter out currently bound project in switch mode', async () => {
      mockUseBinding.mockReturnValue({
        boundProject: { projectId: 'proj-1', projectName: 'My Song' },
        isLoading: false,
        engineConnected: false
      });
      mockListProjects.mockResolvedValue({ success: true, projects: mockProjects });

      render(<ProjectSelector mode="switch" onCancel={() => {}} />);

      await waitFor(() => {
        // Should NOT show the currently bound project
        expect(screen.queryByText('My Song')).toBeNull();
        // Should show other projects
        expect(screen.getByText('Old Beat')).toBeTruthy();
        expect(screen.getByText('Missing Project')).toBeTruthy();
      });
    });

    it('should show "No other projects available" when all projects are filtered', async () => {
      mockUseBinding.mockReturnValue({
        boundProject: { projectId: 'proj-1', projectName: 'My Song' },
        isLoading: false,
        engineConnected: false
      });
      mockListProjects.mockResolvedValue({ success: true, projects: [mockProjects[0]] }); // Only the bound project

      render(<ProjectSelector mode="switch" onCancel={() => {}} />);

      await waitFor(() => {
        expect(screen.getByText('No other projects available.')).toBeTruthy();
      });
    });
  });

  describe('New project (S-591C: every New is a new-engine project)', () => {
    it('a non-core reply is an error; no legacy bind or Save As runs', async () => {
      mockNewProject.mockResolvedValue({ success: true });
      render(<ProjectSelector />);
      await waitFor(() => {
        fireEvent.click(screen.getByText('+ New Project'));
      });
      fireEvent.change(screen.getByTestId('project-selector-new-name-input'), { target: { value: 'My New Song' } });
      fireEvent.click(screen.getByTestId('project-selector-create-confirm'));
      await waitFor(() => {
        expect(screen.getByText('The new project could not be opened.')).toBeTruthy();
      });
      expect(mockSaveProjectAs).not.toHaveBeenCalled();
    });

    it('a core New prompts for a name and is opened by the core: the binding refreshes and the selector closes', async () => {
      const onProjectBound = jest.fn();
      mockNewProject.mockResolvedValue({ success: true, kind: 'core', projectId: 'core:/p/Midnight Acid.sasproject' });
      render(<ProjectSelector onProjectBound={onProjectBound} />);
      await waitFor(() => {
        fireEvent.click(screen.getByText('+ New Project'));
      });
      fireEvent.change(screen.getByTestId('project-selector-new-name-input'), { target: { value: 'Midnight Acid' } });
      fireEvent.click(screen.getByTestId('project-selector-create-confirm'));
      await waitFor(() => {
        expect(onProjectBound).toHaveBeenCalled();
      });
      expect(mockNewProject).toHaveBeenCalledWith({ name: 'Midnight Acid' });
      expect(mockSaveProjectAs).not.toHaveBeenCalled();
    });

    it('backing out of the New Project name prompt never creates an Untitled project', async () => {
      render(<ProjectSelector />);
      await waitFor(() => {
        fireEvent.click(screen.getByText('+ New Project'));
      });
      const confirmBtn = screen.getByTestId('project-selector-create-confirm') as HTMLButtonElement;
      expect(confirmBtn.disabled).toBe(true);
      fireEvent.click(screen.getByTestId('project-selector-new-back'));
      expect(mockNewProject).not.toHaveBeenCalled();
      expect(screen.getByText('+ New Project')).toBeTruthy();
    });
  });

  describe('Open from disk', () => {
    it('should render an "Open from Disk" button in bind mode', async () => {
      mockListProjects.mockResolvedValue({ success: true, projects: [] });

      render(<ProjectSelector />);

      await waitFor(() => {
        expect(screen.getByText(/Open from Disk/i)).toBeTruthy();
      });
    });

    it('should also render the button in switch mode', async () => {
      mockListProjects.mockResolvedValue({ success: true, projects: mockProjects });

      render(<ProjectSelector mode="switch" onCancel={() => {}} />);

      await waitFor(() => {
        expect(screen.getByText(/Open from Disk/i)).toBeTruthy();
      });
    });

    it.each([['Win32', true], ['Linux x86_64', true], ['MacIntel', false]])('on %s "Open a File" is there: %s', async (platform, there) => {
      const was = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
      Object.defineProperty(window.navigator, 'platform', { value: platform, configurable: true });
      try {
        mockListProjects.mockResolvedValue({ success: true, projects: [] });
        mockOpenProjectFile.mockResolvedValue({ success: false, error: 'Open cancelled' });
        render(<ProjectSelector />);
        await waitFor(() => expect(screen.getByText(/Open from Disk/i)).toBeTruthy());
        const file = screen.queryByTestId('project-selector-open-file');
        expect(!!file).toBe(there);
        if (!file) return;
        fireEvent.click(file);
        await waitFor(() => expect(mockOpenProjectFile).toHaveBeenCalledWith('file'));
      } finally {
        if (was) Object.defineProperty(window.navigator, 'platform', was); else delete (window.navigator as unknown as Record<string, unknown>).platform;
      }
    });

    it('should call openProjectFile when clicked', async () => {
      mockOpenProjectFile.mockResolvedValue({ success: true, projectId: 'disk-proj' });
      mockListProjects.mockResolvedValue({ success: true, projects: [] });

      render(<ProjectSelector />);

      await waitFor(() => {
        const btn = screen.getByText(/Open from Disk/i);
        fireEvent.click(btn);
      });

      expect(mockOpenProjectFile).toHaveBeenCalled();
    });

    it('should call onProjectSwitched then onProjectBound on success', async () => {
      const callOrder: string[] = [];
      const onProjectBound = jest.fn(() => callOrder.push('onProjectBound'));
      const onProjectSwitched = jest.fn(() => callOrder.push('onProjectSwitched'));
      mockOpenProjectFile.mockResolvedValue({ success: true, projectId: 'disk-proj' });
      mockListProjects.mockResolvedValue({ success: true, projects: [] });

      render(<ProjectSelector onProjectBound={onProjectBound} onProjectSwitched={onProjectSwitched} />);

      await waitFor(() => {
        fireEvent.click(screen.getByText(/Open from Disk/i));
      });

      await waitFor(() => {
        expect(onProjectSwitched).toHaveBeenCalledWith('disk-proj');
        expect(onProjectBound).toHaveBeenCalled();
      });
      expect(callOrder).toEqual(['onProjectSwitched', 'onProjectBound']);
    });

    it('should still close (call onProjectBound) when success returns no projectId', async () => {
      const onProjectBound = jest.fn();
      const onProjectSwitched = jest.fn();
      mockOpenProjectFile.mockResolvedValue({ success: true }); // No projectId
      mockListProjects.mockResolvedValue({ success: true, projects: [] });

      render(<ProjectSelector onProjectBound={onProjectBound} onProjectSwitched={onProjectSwitched} />);

      await waitFor(() => {
        fireEvent.click(screen.getByText(/Open from Disk/i));
      });

      await waitFor(() => {
        expect(onProjectBound).toHaveBeenCalled();
      });
      expect(onProjectSwitched).not.toHaveBeenCalled();
    });

    it('should show an error when opening from disk fails', async () => {
      mockOpenProjectFile.mockResolvedValue({ success: false, error: 'Corrupt .sasproj archive' });
      mockListProjects.mockResolvedValue({ success: true, projects: [] });

      render(<ProjectSelector />);

      await waitFor(() => {
        fireEvent.click(screen.getByText(/Open from Disk/i));
      });

      await waitFor(() => {
        expect(screen.getByText('Corrupt .sasproj archive')).toBeTruthy();
      });
    });

    it('should not show an error or close when the user cancels the dialog', async () => {
      const onProjectBound = jest.fn();
      mockOpenProjectFile.mockResolvedValue({ success: false, error: 'Open cancelled' });
      mockListProjects.mockResolvedValue({ success: true, projects: [] });

      render(<ProjectSelector onProjectBound={onProjectBound} />);

      await waitFor(() => {
        fireEvent.click(screen.getByText(/Open from Disk/i));
      });

      await waitFor(() => {
        expect(mockOpenProjectFile).toHaveBeenCalled();
      });
      expect(screen.queryByText('Open cancelled')).toBeNull();
      expect(onProjectBound).not.toHaveBeenCalled();
    });
  });

  describe('Web: a song with changes here that the account lacks, and a newer version there', () => {
    const ask = async (): Promise<void> => {
      mockListProjects.mockResolvedValue({ success: true, projects: mockProjects });
      mockOpenProject.mockResolvedValueOnce({ success: false, cancelled: true, unsavedHere: { name: 'My Song' } }).mockResolvedValue({ success: true, projectId: 'proj-1' });
      render(<ProjectSelector />);
      fireEvent.click(await screen.findByText('My Song'));
      await screen.findByRole('dialog', { name: 'Two versions of \u201cMy Song\u201d' });
    };

    it.each([['Open the one from this browser', 'keep'], ['Open the one from my account', 'account']])('%s', async (button, which) => {
      await ask();
      expect(mockOpenProject.mock.calls).toEqual([['proj-1']]);
      fireEvent.click(screen.getByRole('button', { name: button }));
      await waitFor(() => expect(mockOpenProject.mock.calls).toEqual([['proj-1'], ['proj-1', which]]));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('opens nothing on Escape', async () => {
      await ask();
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(mockOpenProject).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });
});
