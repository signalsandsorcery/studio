/**
 * Unit tests for AccordionSection component
 *
 * Tests the accordion section with:
 * - Collapsed state (header only visible)
 * - Expanded state (header + content visible)
 * - Toggle functionality
 * - Keyboard accessibility
 * - Header content slot
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { AccordionSection } from '../AccordionSection';

describe('AccordionSection', () => {
  const defaultProps = {
    id: 'test-section',
    title: 'Test Section',
    isExpanded: true,
    onToggle: jest.fn(),
    children: <div data-testid="test-content">Test Content</div>,
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('Rendering', () => {
    it('should render the section with title', () => {
      render(<AccordionSection {...defaultProps} />);
      expect(screen.getByText('Test Section')).toBeTruthy();
    });

    it('should render content when expanded', () => {
      render(<AccordionSection {...defaultProps} isExpanded={true} />);
      expect(screen.getByTestId('test-content')).toBeTruthy();
      expect(screen.getByText('Test Content')).toBeTruthy();
    });

    it('should keep content in DOM when collapsed but hide via h-0', () => {
      render(<AccordionSection {...defaultProps} isExpanded={false} />);
      // Content stays mounted (not unmounted) so child state is preserved
      expect(screen.getByTestId('test-content')).toBeTruthy();
      // Container hides content via h-0 overflow-hidden
      const contentContainer = screen.getByTestId('accordion-content-test-section');
      expect(contentContainer.className).toContain('h-0');
    });

    it('should preserve child component identity across collapse/expand', () => {
      // This is the exact scenario that was broken: progress bars resetting on accordion toggle
      const { rerender } = render(
        <AccordionSection {...defaultProps} isExpanded={true} />
      );

      const contentBefore = screen.getByTestId('test-content');

      // Collapse
      rerender(<AccordionSection {...defaultProps} isExpanded={false} />);

      // Child should still be in DOM (not unmounted)
      const contentCollapsed = screen.getByTestId('test-content');
      expect(contentCollapsed).toBe(contentBefore); // Same DOM node, not remounted

      // Re-expand
      rerender(<AccordionSection {...defaultProps} isExpanded={true} />);

      const contentAfter = screen.getByTestId('test-content');
      expect(contentAfter).toBe(contentBefore); // Still the same DOM node
    });

    it('should render with custom testId', () => {
      render(<AccordionSection {...defaultProps} testId="custom-test-id" />);
      expect(screen.getByTestId('custom-test-id')).toBeTruthy();
    });

    it('should render with default testId based on id', () => {
      render(<AccordionSection {...defaultProps} />);
      expect(screen.getByTestId('accordion-section-test-section')).toBeTruthy();
    });
  });

  describe('Header content', () => {
    it('should render header content when provided', () => {
      const headerContent = <button data-testid="header-btn">Add</button>;
      render(<AccordionSection {...defaultProps} headerContent={headerContent} />);
      expect(screen.getByTestId('header-btn')).toBeTruthy();
    });

    it('should not render header content area when not provided', () => {
      render(<AccordionSection {...defaultProps} />);
      // Header should still render, just without the extra content
      expect(screen.getByTestId('accordion-header-test-section')).toBeTruthy();
    });

    it('should stop click propagation on header content', () => {
      const headerButtonClick = jest.fn();
      const headerContent = (
        <button data-testid="header-btn" onClick={headerButtonClick}>
          Add
        </button>
      );
      render(<AccordionSection {...defaultProps} headerContent={headerContent} />);

      fireEvent.click(screen.getByTestId('header-btn'));

      // Header button click should work
      expect(headerButtonClick).toHaveBeenCalledTimes(1);
      // But onToggle should not be called (propagation stopped)
      expect(defaultProps.onToggle).not.toHaveBeenCalled();
    });
  });

  describe('Toggle functionality', () => {
    it('should call onToggle when header is clicked', () => {
      const onToggle = jest.fn();
      render(<AccordionSection {...defaultProps} onToggle={onToggle} />);

      fireEvent.click(screen.getByTestId('accordion-header-test-section'));
      expect(onToggle).toHaveBeenCalledWith('test-section');
      expect(onToggle).toHaveBeenCalledTimes(1);
    });

    it('should toggle on Enter key press', () => {
      const onToggle = jest.fn();
      render(<AccordionSection {...defaultProps} onToggle={onToggle} />);

      const header = screen.getByTestId('accordion-header-test-section');
      fireEvent.keyDown(header, { key: 'Enter' });

      expect(onToggle).toHaveBeenCalledWith('test-section');
    });

    it('should toggle on Space key press', () => {
      const onToggle = jest.fn();
      render(<AccordionSection {...defaultProps} onToggle={onToggle} />);

      const header = screen.getByTestId('accordion-header-test-section');
      fireEvent.keyDown(header, { key: ' ' });

      expect(onToggle).toHaveBeenCalledWith('test-section');
    });

    it('should not toggle on other key presses', () => {
      const onToggle = jest.fn();
      render(<AccordionSection {...defaultProps} onToggle={onToggle} />);

      const header = screen.getByTestId('accordion-header-test-section');
      fireEvent.keyDown(header, { key: 'Tab' });
      fireEvent.keyDown(header, { key: 'Escape' });
      fireEvent.keyDown(header, { key: 'a' });

      expect(onToggle).not.toHaveBeenCalled();
    });
  });

  describe('Accessibility', () => {
    it('should have role="button" on header', () => {
      render(<AccordionSection {...defaultProps} />);
      const header = screen.getByTestId('accordion-header-test-section');
      expect(header.getAttribute('role')).toBe('button');
    });

    it('should have tabIndex=0 for keyboard navigation', () => {
      render(<AccordionSection {...defaultProps} />);
      const header = screen.getByTestId('accordion-header-test-section');
      expect(header.getAttribute('tabIndex')).toBe('0');
    });

    it('should have aria-expanded=true when expanded', () => {
      render(<AccordionSection {...defaultProps} isExpanded={true} />);
      const header = screen.getByTestId('accordion-header-test-section');
      expect(header.getAttribute('aria-expanded')).toBe('true');
    });

    it('should have aria-expanded=false when collapsed', () => {
      render(<AccordionSection {...defaultProps} isExpanded={false} />);
      const header = screen.getByTestId('accordion-header-test-section');
      expect(header.getAttribute('aria-expanded')).toBe('false');
    });

    it('should have aria-controls pointing to content id', () => {
      render(<AccordionSection {...defaultProps} />);
      const header = screen.getByTestId('accordion-header-test-section');
      expect(header.getAttribute('aria-controls')).toBe('accordion-content-test-section');
    });
  });

  describe('Loading indicator', () => {
    it('should show spinner when isLoading is true', () => {
      render(<AccordionSection {...defaultProps} isLoading={true} />);
      const spinner = screen.getByTestId('accordion-loading-test-section');
      expect(spinner).toBeTruthy();
    });

    it('should not show spinner when isLoading is false', () => {
      render(<AccordionSection {...defaultProps} isLoading={false} />);
      expect(screen.queryByTestId('accordion-loading-test-section')).toBeNull();
    });

    it('should not show spinner when isLoading is omitted', () => {
      render(<AccordionSection {...defaultProps} />);
      expect(screen.queryByTestId('accordion-loading-test-section')).toBeNull();
    });

    it('should show spinner when collapsed', () => {
      render(<AccordionSection {...defaultProps} isExpanded={false} isLoading={true} />);
      const spinner = screen.getByTestId('accordion-loading-test-section');
      expect(spinner).toBeTruthy();
    });

    it('should have animate-spin class on spinner', () => {
      render(<AccordionSection {...defaultProps} isLoading={true} />);
      const spinner = screen.getByTestId('accordion-loading-test-section');
      expect(spinner.className).toContain('animate-spin');
    });
  });

  describe('Subtitle', () => {
    it('should show subtitle when collapsed and subtitle is provided', () => {
      render(<AccordionSection {...defaultProps} isExpanded={false} subtitle="describe a mood to begin" />);
      expect(screen.getByTestId('accordion-subtitle-test-section')).toBeTruthy();
      expect(screen.getByText(/describe a mood to begin/)).toBeTruthy();
    });

    it('should hide subtitle when expanded', () => {
      render(<AccordionSection {...defaultProps} isExpanded={true} subtitle="describe a mood to begin" />);
      expect(screen.queryByTestId('accordion-subtitle-test-section')).toBeNull();
    });

    it('should not render subtitle element when subtitle is not provided', () => {
      render(<AccordionSection {...defaultProps} isExpanded={false} />);
      expect(screen.queryByTestId('accordion-subtitle-test-section')).toBeNull();
    });
  });

  describe('CSS classes', () => {
    it('should have flex-1 class when expanded', () => {
      render(<AccordionSection {...defaultProps} isExpanded={true} />);
      const section = screen.getByTestId('accordion-section-test-section');
      expect(section.className).toContain('flex-1');
    });

    it('should have flex-shrink-0 class when collapsed', () => {
      render(<AccordionSection {...defaultProps} isExpanded={false} />);
      const section = screen.getByTestId('accordion-section-test-section');
      expect(section.className).toContain('flex-shrink-0');
    });

    it('should have rotate-180 class on chevron when expanded', () => {
      render(<AccordionSection {...defaultProps} isExpanded={true} />);
      const chevron = screen.getByTestId('accordion-header-test-section').querySelector('svg');
      // SVG elements have className as SVGAnimatedString, need to check classList
      expect(chevron?.classList.contains('rotate-180')).toBe(true);
    });

    it('should not have rotate-180 class on chevron when collapsed', () => {
      render(<AccordionSection {...defaultProps} isExpanded={false} />);
      const chevron = screen.getByTestId('accordion-header-test-section').querySelector('svg');
      // SVG elements have className as SVGAnimatedString, need to check classList
      expect(chevron?.classList.contains('rotate-180')).toBe(false);
    });
  });
});
