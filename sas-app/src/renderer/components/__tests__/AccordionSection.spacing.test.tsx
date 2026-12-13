/**
 * AccordionSection — vertical space budget + scroll-into-view
 *
 * Guards the fix for "the working panel is too small": 13 builtin panels +
 * Scenes + Contract share one column, and before this the expanded section was
 * the only flex child that could shrink (`flex-1 min-h-[80px]`), so every panel
 * added shrank the one you were actually working in.
 *
 * The contract now is:
 *   - collapsed sections are CHEAP (22px header, not 30px)
 *   - the expanded section has a height FLOOR (--sas-panel-focus-min-h)
 *   - opening a section scrolls it into view, because the rail scrolls
 *
 * Sibling file AccordionSection.test.tsx covers the pre-existing behaviour
 * (flex-1 / flex-shrink-0, toggling, keyboard, always-mounted children).
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { AccordionSection } from '../AccordionSection';

describe('AccordionSection — space budget', () => {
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

  describe('expanded height floor', () => {
    it('gives the expanded section the focus-panel min-height var', () => {
      render(<AccordionSection {...defaultProps} isExpanded={true} />);
      const section = screen.getByTestId('accordion-section-test-section');
      expect(section.className).toContain('min-h-[var(--sas-panel-focus-min-h)]');
    });

    it('does NOT put a min-height on a collapsed section', () => {
      render(<AccordionSection {...defaultProps} isExpanded={false} />);
      const section = screen.getByTestId('accordion-section-test-section');
      expect(section.className).not.toContain('min-h-[var(--sas-panel-focus-min-h)]');
    });

    it('never reintroduces the old fixed 80px floor', () => {
      // The floor is a CSS var so it can scale with window height and be tuned
      // in one place (index.css). A hardcoded px value here is the regression.
      render(<AccordionSection {...defaultProps} isExpanded={true} />);
      const section = screen.getByTestId('accordion-section-test-section');
      expect(section.className).not.toContain('min-h-[80px]');
    });
  });

  describe('collapsed header cost', () => {
    it('renders a 22px header when collapsed', () => {
      render(<AccordionSection {...defaultProps} isExpanded={false} />);
      const header = screen.getByTestId('accordion-header-test-section');
      expect(header.className).toContain('h-[22px]');
      expect(header.className).not.toContain('h-[30px]');
    });

    it('keeps the roomier 30px header when expanded', () => {
      // The open section's header hosts the panel's own controls (Generate,
      // Freeze All, spinners) — those are ~20px tall and clip below 30px.
      render(<AccordionSection {...defaultProps} isExpanded={true} />);
      const header = screen.getByTestId('accordion-header-test-section');
      expect(header.className).toContain('h-[30px]');
      expect(header.className).not.toContain('h-[22px]');
    });

    it('still renders header content on a collapsed 22px header', () => {
      // Buttons must survive the shrink, not get dropped.
      render(
        <AccordionSection
          {...defaultProps}
          isExpanded={false}
          headerContent={<button data-testid="header-btn">Add</button>}
        />
      );
      expect(screen.getByTestId('header-btn')).toBeTruthy();
    });

    it('still renders the subtitle when collapsed', () => {
      // Load-bearing, not decoration: the SDK 2.50.0 meter gate renders
      // header-only and puts its ENTIRE explanation in the subtitle, as do
      // "needs a contract" / "select a scene first".
      render(
        <AccordionSection
          {...defaultProps}
          isExpanded={false}
          subtitle="not available in 7/8 — supports 4/4"
        />
      );
      expect(screen.getByTestId('accordion-subtitle-test-section')).toBeTruthy();
      expect(screen.getByText(/not available in 7\/8/)).toBeTruthy();
    });
  });

  describe('scroll-into-view on open', () => {
    /** jsdom implements no scrollIntoView, so tests install their own. */
    function stubScrollIntoView(): jest.Mock {
      const spy = jest.fn();
      (Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = spy;
      return spy;
    }

    afterEach(() => {
      delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
    });

    it('scrolls the section into view on the collapse→expand edge', () => {
      const spy = stubScrollIntoView();
      const { rerender } = render(
        <AccordionSection {...defaultProps} isExpanded={false} />
      );
      expect(spy).not.toHaveBeenCalled();

      rerender(<AccordionSection {...defaultProps} isExpanded={true} />);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ block: 'start' }));
    });

    it('does not scroll when a section collapses', () => {
      const spy = stubScrollIntoView();
      const { rerender } = render(
        <AccordionSection {...defaultProps} isExpanded={true} />
      );
      spy.mockClear();

      rerender(<AccordionSection {...defaultProps} isExpanded={false} />);

      expect(spy).not.toHaveBeenCalled();
    });

    it('does not re-scroll on re-renders that leave isExpanded alone', () => {
      // Otherwise every parent re-render (meter ticks, scene reloads) would
      // yank the rail back to this section.
      const spy = stubScrollIntoView();
      const { rerender } = render(
        <AccordionSection {...defaultProps} isExpanded={false} />
      );
      rerender(<AccordionSection {...defaultProps} isExpanded={true} />);
      spy.mockClear();

      rerender(<AccordionSection {...defaultProps} isExpanded={true} title="Renamed" />);
      rerender(<AccordionSection {...defaultProps} isExpanded={true} isLoading={true} />);

      expect(spy).not.toHaveBeenCalled();
    });

    it('scrolls again when the same section is reopened', () => {
      const spy = stubScrollIntoView();
      const { rerender } = render(
        <AccordionSection {...defaultProps} isExpanded={false} />
      );
      rerender(<AccordionSection {...defaultProps} isExpanded={true} />);
      rerender(<AccordionSection {...defaultProps} isExpanded={false} />);
      spy.mockClear();

      rerender(<AccordionSection {...defaultProps} isExpanded={true} />);

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('does not throw when scrollIntoView is unavailable (bare jsdom)', () => {
      // No stub installed — this is the real jsdom shape, and the guard is the
      // only thing standing between it and a crash on every panel open.
      delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
      const { rerender } = render(
        <AccordionSection {...defaultProps} isExpanded={false} />
      );
      expect(() =>
        rerender(<AccordionSection {...defaultProps} isExpanded={true} />)
      ).not.toThrow();
    });

    it('does not throw when matchMedia is unavailable (bare jsdom)', () => {
      const spy = stubScrollIntoView();
      const originalMatchMedia = window.matchMedia;
      // @ts-expect-error — deliberately modelling the jsdom default
      delete window.matchMedia;
      try {
        const { rerender } = render(
          <AccordionSection {...defaultProps} isExpanded={false} />
        );
        expect(() =>
          rerender(<AccordionSection {...defaultProps} isExpanded={true} />)
        ).not.toThrow();
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it('honours prefers-reduced-motion by scrolling without animation', () => {
      const spy = stubScrollIntoView();
      const originalMatchMedia = window.matchMedia;
      window.matchMedia = jest.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
      try {
        const { rerender } = render(
          <AccordionSection {...defaultProps} isExpanded={false} />
        );
        rerender(<AccordionSection {...defaultProps} isExpanded={true} />);
        expect(spy).toHaveBeenCalledWith({ block: 'start', behavior: 'auto' });
      } finally {
        window.matchMedia = originalMatchMedia;
      }
    });

    it('keeps children mounted through the open that triggers the scroll', () => {
      // Re-asserted at this boundary: the scroll effect must not become a
      // reason to unmount/remount panel bodies (in-flight generation progress).
      stubScrollIntoView();
      const { rerender } = render(
        <AccordionSection {...defaultProps} isExpanded={false} />
      );
      const before = screen.getByTestId('test-content');
      rerender(<AccordionSection {...defaultProps} isExpanded={true} />);
      expect(screen.getByTestId('test-content')).toBe(before);
    });
  });

  describe('toggling still works at the smaller header size', () => {
    it('fires onToggle when a collapsed 22px header is clicked', () => {
      const onToggle = jest.fn();
      render(
        <AccordionSection {...defaultProps} isExpanded={false} onToggle={onToggle} />
      );
      fireEvent.click(screen.getByTestId('accordion-header-test-section'));
      expect(onToggle).toHaveBeenCalledWith('test-section');
    });
  });
});
