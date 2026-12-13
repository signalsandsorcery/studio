import React from 'react';
import { render, screen } from '@testing-library/react';
import { ProjectLoadingOverlay } from '../ProjectLoadingOverlay';

describe('ProjectLoadingOverlay', () => {
  it('renders overlay when visible is true', () => {
    render(<ProjectLoadingOverlay visible={true} />);

    expect(screen.getByTestId('project-loading-overlay')).toBeTruthy();
    expect(screen.getByText('Loading project...')).toBeTruthy();
  });

  it('does not render when visible is false', () => {
    render(<ProjectLoadingOverlay visible={false} />);

    expect(screen.queryByTestId('project-loading-overlay')).toBeNull();
  });

  it('contains a spinner element', () => {
    render(<ProjectLoadingOverlay visible={true} />);

    const overlay = screen.getByTestId('project-loading-overlay');
    const spinner = overlay.querySelector('.animate-spin');
    expect(spinner).toBeTruthy();
  });
});
