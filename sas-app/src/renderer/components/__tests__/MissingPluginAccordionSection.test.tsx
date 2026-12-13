import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { MissingPluginAccordionSection } from '../MissingPluginAccordionSection';

describe('MissingPluginAccordionSection', () => {
  const defaultProps = {
    pluginId: '@example/missing',
    affectedTrackCount: 3,
    requiresRuntime: false,
    isExpanded: true,
    onToggle: jest.fn(),
  };

  it('renders the plugin id as the section title', () => {
    render(<MissingPluginAccordionSection {...defaultProps} />);
    expect(screen.getByText('@example/missing')).toBeTruthy();
  });

  it('reads the read-only subtitle for baked content when collapsed', () => {
    render(<MissingPluginAccordionSection {...defaultProps} isExpanded={false} />);
    expect(screen.getByText(/3 tracks · read-only/i)).toBeTruthy();
  });

  it('reads the muted subtitle when requiresRuntime is true', () => {
    render(
      <MissingPluginAccordionSection
        {...defaultProps}
        isExpanded={false}
        requiresRuntime={true}
      />
    );
    expect(screen.getByText(/3 tracks · muted/i)).toBeTruthy();
  });

  it('uses singular "track" for affectedTrackCount=1', () => {
    render(
      <MissingPluginAccordionSection
        {...defaultProps}
        isExpanded={false}
        affectedTrackCount={1}
      />
    );
    expect(screen.getByText(/1 track · read-only/i)).toBeTruthy();
  });

  it('explains baked fallback in the expanded card', () => {
    render(<MissingPluginAccordionSection {...defaultProps} />);
    expect(
      screen.getByText(/Existing content keeps playing/i)
    ).toBeTruthy();
  });

  it('explains muted policy when plugin requires runtime', () => {
    render(
      <MissingPluginAccordionSection {...defaultProps} requiresRuntime={true} />
    );
    expect(
      screen.getByText(/This plugin generates audio live/i)
    ).toBeTruthy();
  });

  it('fires onInstall when the Install button is clicked', () => {
    const onInstall = jest.fn();
    render(
      <MissingPluginAccordionSection {...defaultProps} onInstall={onInstall} />
    );
    fireEvent.click(screen.getByText('Install'));
    expect(onInstall).toHaveBeenCalledTimes(1);
  });

  it('fires onDismiss when the Dismiss button is clicked', () => {
    const onDismiss = jest.fn();
    render(
      <MissingPluginAccordionSection {...defaultProps} onDismiss={onDismiss} />
    );
    fireEvent.click(screen.getByText('Dismiss'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('hides Install and Dismiss buttons when their callbacks are not provided', () => {
    render(<MissingPluginAccordionSection {...defaultProps} />);
    expect(screen.queryByText('Install')).toBeNull();
    expect(screen.queryByText('Dismiss')).toBeNull();
  });
});
