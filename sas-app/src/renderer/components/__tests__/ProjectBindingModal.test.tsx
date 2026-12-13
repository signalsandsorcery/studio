/**
 * Unit tests for ProjectBindingModal component
 *
 * The modal's two live modes (S-591C removed the legacy bind / not-found / awaiting-save modes and the unbind button):
 * - no project open: the Project Selector;
 * - the open project's engine is down: "Audio Engine Not Connected" with Open Project.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

// Mock the BindingContext
const mockLaunchBoundProject = jest.fn();
const mockRefreshState = jest.fn();
const mockUseBinding = jest.fn();

jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => mockUseBinding()
}));

// Mock the ProjectSelector component
jest.mock('../ProjectSelector', () => ({
  ProjectSelector: ({ onProjectBound }: { onProjectBound?: () => void }) => (
    <div data-testid="project-selector">
      <button onClick={onProjectBound} data-testid="mock-bind-button">
        Mock ProjectSelector
      </button>
    </div>
  )
}));

// Import component after mocks are set up
import { ProjectBindingModal } from '../ProjectBindingModal';

// Test data
const mockBoundProject = {
  projectId: 'core:/p/My Bound Project.sasproject',
  projectName: 'My Bound Project',
  path: '/p/My Bound Project.sasproject',
};

function binding(state: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    state,
    boundProject: state === 'UNBOUND' ? null : mockBoundProject,
    engineConnected: state === 'BOUND_CONNECTED',
    isLoading: false,
    launchBoundProject: mockLaunchBoundProject,
    refreshState: mockRefreshState,
    ...overrides,
  };
}

describe('ProjectBindingModal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: BOUND_CONNECTED (no modal shown)
    mockUseBinding.mockReturnValue(binding('BOUND_CONNECTED'));
    mockLaunchBoundProject.mockResolvedValue(true);
    mockRefreshState.mockResolvedValue(undefined);
  });

  describe('Mode detection', () => {
    it('should not render when state is BOUND_CONNECTED', () => {
      const { container } = render(<ProjectBindingModal />);
      expect(container.firstChild).toBeNull();
    });

    it('should show select mode when state is UNBOUND', () => {
      mockUseBinding.mockReturnValue(binding('UNBOUND'));
      render(<ProjectBindingModal />);
      expect(screen.getByTestId('project-selector')).toBeTruthy();
    });

    it('should show disconnected modal when state is BOUND_DISCONNECTED', () => {
      mockUseBinding.mockReturnValue(binding('BOUND_DISCONNECTED'));
      render(<ProjectBindingModal />);
      expect(screen.getByText('Audio Engine Not Connected')).toBeTruthy();
    });
  });

  describe('Forced mode', () => {
    it('should use forced mode when provided', () => {
      render(<ProjectBindingModal mode="disconnected" />);
      expect(screen.getByText('Audio Engine Not Connected')).toBeTruthy();
    });
  });

  describe('Disconnected modal content', () => {
    beforeEach(() => {
      mockUseBinding.mockReturnValue(binding('BOUND_DISCONNECTED'));
    });

    it('should display bound project name', () => {
      render(<ProjectBindingModal />);
      expect(screen.getByText('My Bound Project')).toBeTruthy();
    });

    it('should call launchBoundProject when Open Project is clicked', async () => {
      render(<ProjectBindingModal />);
      fireEvent.click(screen.getByText('Open Project'));
      await waitFor(() => {
        expect(mockLaunchBoundProject).toHaveBeenCalled();
      });
    });

    it('offers no "Choose Different Project" (the legacy unbind is removed)', () => {
      render(<ProjectBindingModal />);
      expect(screen.queryByText('Choose Different Project')).toBeNull();
    });

    it('should show loading state on Open Project button', () => {
      mockUseBinding.mockReturnValue(binding('BOUND_DISCONNECTED', { isLoading: true }));
      render(<ProjectBindingModal />);
      expect(screen.getByText('Opening...')).toBeTruthy();
    });
  });

  describe('Select mode (ProjectSelector)', () => {
    beforeEach(() => {
      mockUseBinding.mockReturnValue(binding('UNBOUND'));
    });

    it('should render ProjectSelector component', () => {
      render(<ProjectBindingModal />);
      expect(screen.getByTestId('project-selector')).toBeTruthy();
    });

    it('should pass onProjectBound callback to ProjectSelector', async () => {
      const onBindSuccess = jest.fn();
      render(<ProjectBindingModal onBindSuccess={onBindSuccess} />);
      fireEvent.click(screen.getByTestId('mock-bind-button'));
      await waitFor(() => {
        expect(onBindSuccess).toHaveBeenCalled();
      });
    });
  });

  describe('Modal structure', () => {
    it('should render modal overlay and modal container', () => {
      mockUseBinding.mockReturnValue(binding('BOUND_DISCONNECTED'));
      const { container } = render(<ProjectBindingModal />);
      expect(container.querySelector('.binding-modal-overlay')).toBeTruthy();
      expect(container.querySelector('.binding-modal')).toBeTruthy();
    });
  });
});
