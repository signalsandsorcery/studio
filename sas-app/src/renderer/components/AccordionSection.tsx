/**
 * AccordionSection Component
 *
 * A generic collapsible section wrapper for the LoopWorkstation UI.
 * Supports smooth expand/collapse animations and dynamic space allocation.
 *
 * Space budget (13 builtin panels + Scenes + Contract share one column):
 * collapsed sections are cheap (22px header) and the expanded one is
 * guaranteed a floor via --sas-panel-focus-min-h (see index.css) rather
 * than being the only thing that shrinks. When the rail still doesn't fit,
 * LoopWorkstation's `accordion-panel-rail` scrolls and a newly-opened
 * section scrolls itself into view.
 */

import React, { useEffect, useRef } from 'react';

/**
 * Props for AccordionSection component
 */
interface AccordionSectionProps {
  /** Unique identifier for the section */
  id: string;
  /** Display title shown in the header */
  title: string;
  /** Whether the section is currently expanded */
  isExpanded: boolean;
  /** Callback when the section header is clicked */
  onToggle: (id: string) => void;
  /** Content to render when expanded */
  children: React.ReactNode;
  /** Optional additional content to render in the header (e.g., Add button) */
  headerContent?: React.ReactNode;
  /** Optional test ID override */
  testId?: string;
  /** Whether a generation/loading operation is in progress for this section */
  isLoading?: boolean;
  /** Optional CSS custom properties for arcane background imagery */
  backgroundStyle?: React.CSSProperties;
  /** Optional hint text shown after the title when the section is collapsed */
  subtitle?: string;
}

/**
 * Chevron icon component for expand/collapse indicator
 */
function ChevronIcon({ isExpanded }: { isExpanded: boolean }): React.ReactElement {
  return (
    <svg
      className={`w-4 h-4 text-sas-muted transition-transform duration-300 ${
        isExpanded ? 'rotate-180' : ''
      }`}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
    </svg>
  );
}

/**
 * AccordionSection - A collapsible section with header and content
 *
 * When collapsed: Shows only a 30px header bar with title and chevron
 * When expanded: Shows header + scrollable content area with flex-1
 */
export function AccordionSection({
  id,
  title,
  isExpanded,
  onToggle,
  children,
  headerContent,
  testId,
  isLoading,
  backgroundStyle,
  subtitle,
}: AccordionSectionProps): React.ReactElement {
  const sectionRef = useRef<HTMLDivElement>(null);
  const wasExpandedRef = useRef<boolean>(isExpanded);

  // Bring a newly-opened section into view. The collapsed header rail can be
  // taller than the column, so the rail scrolls — without this, opening a
  // section below the fold expands it off-screen. Fires ONLY on the
  // collapse→expand edge, so ordinary re-renders and collapses never steal the
  // user's scroll position.
  //
  // Safe to run immediately despite the 300ms expand transition: `block:
  // 'start'` targets this section's TOP, which doesn't move — only the
  // sections below it do.
  //
  // This also covers the agent-driven path for free: `orchestrator:expand-section`
  // → setExpanded() (LoopWorkstation) scrolls the panel it pops into view.
  useEffect(() => {
    const justExpanded = isExpanded && !wasExpandedRef.current;
    wasExpandedRef.current = isExpanded;
    if (!justExpanded) return;

    const el = sectionRef.current;
    // jsdom implements neither scrollIntoView nor matchMedia — feature-test
    // both rather than assuming a browser DOM.
    if (!el || typeof el.scrollIntoView !== 'function') return;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    el.scrollIntoView({ block: 'start', behavior: prefersReducedMotion ? 'auto' : 'smooth' });
    if (prefersReducedMotion) return;

    // A browser drops the wheel while such a scroll is under way. Somebody who scrolls has the last word: it ends there.
    const giveWay = (): void => {
      stop();
      for (let box = el.parentElement; box; box = box.parentElement) {
        if (box.scrollHeight > box.clientHeight) box.scrollTo({ top: box.scrollTop, behavior: 'instant' });
      }
    };
    const stop = (): void => {
      clearTimeout(over);
      window.removeEventListener('wheel', giveWay, true);
      window.removeEventListener('touchmove', giveWay, true);
    };
    const over = setTimeout(stop, 1000);
    window.addEventListener('wheel', giveWay, { capture: true, passive: true });
    window.addEventListener('touchmove', giveWay, { capture: true, passive: true });
    return stop;
  }, [isExpanded]);

  const handleHeaderClick = (): void => {
    onToggle(id);
  };

  const handleKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onToggle(id);
    }
  };

  return (
    <div
      ref={sectionRef}
      data-testid={testId || `accordion-section-${id}`}
      className={`
        flex flex-col overflow-hidden transition-all duration-300 ease-in-out
        border border-sas-border rounded-sm
        ${isExpanded ? 'flex-1 min-h-[var(--sas-panel-focus-min-h)]' : 'flex-shrink-0'}
        ${backgroundStyle ? 'accordion-arcane-bg' : ''}
      `}
      style={backgroundStyle}
    >
      {/* Header - always visible. Its buttons stand beside the toggle: a screen reader finds none inside another button. */}
      <div className="flex flex-wrap sm:flex-nowrap items-center min-w-0 flex-shrink-0 bg-sas-panel-alt border-b border-sas-border hover:bg-sas-border/30 transition-colors">
        <div
          data-testid={`accordion-header-${id}`}
          role="button"
          tabIndex={0}
          aria-expanded={isExpanded}
          aria-controls={`accordion-content-${id}`}
          onClick={handleHeaderClick}
          onKeyDown={handleKeyDown}
          className={`
            flex flex-1 items-center justify-between gap-2 px-2 min-w-fit sm:min-w-0
            cursor-pointer select-none
            ${isExpanded ? 'h-[30px] py-1' : 'h-[22px] py-0'}
          `}
        >
          <div className="flex items-center gap-2 min-w-0">
            <ChevronIcon isExpanded={isExpanded} />
            {isLoading && (
              <div
                data-testid={`accordion-loading-${id}`}
                className="w-2.5 h-2.5 rounded-full border-2 border-sas-accent border-t-transparent animate-spin shrink-0"
              />
            )}
            <span className="text-sas-muted text-xs uppercase tracking-wide font-semibold shrink-0">
              {title}
            </span>
            {subtitle && !isExpanded && (
              <span data-testid={`accordion-subtitle-${id}`} className="text-sas-muted/50 text-[10px] normal-case tracking-normal font-normal ml-1.5 truncate min-w-0 hidden sm:inline">
                — {subtitle}
              </span>
            )}
          </div>
        </div>
        {headerContent && (
          <div
            className="shrink-0 ml-auto pr-2"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {headerContent}
          </div>
        )}
      </div>

      {/* Content - always mounted to preserve child state (e.g., progress bars); folded, Tab passes it by */}
      <div
        id={`accordion-content-${id}`}
        data-testid={`accordion-content-${id}`}
        className={`
          overflow-hidden transition-all duration-300
          ${isExpanded ? 'flex-1 min-h-0' : 'invisible h-0 flex-shrink-0'}
        `}
      >
        <div className="h-full overflow-y-auto overflow-x-hidden">
          {children}
        </div>
      </div>
    </div>
  );
}

export default AccordionSection;
