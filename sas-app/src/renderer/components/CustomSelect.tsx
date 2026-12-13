/**
 * CustomSelect — a DOM-based dropdown that replaces the native <select>.
 *
 * WHY THIS EXISTS: on macOS a native <select>'s dropdown is an OS-drawn NSMenu
 * popup, NOT part of the web page. Chromium dismisses that OS popup on ANY page
 * repaint / compositor commit while it is open. While audio plays,
 * PerformanceStackContext re-renders every 100–200 ms (musical-position +
 * engine-state polls), so an open native popup flashes open and immediately
 * closes ("competing repaints"). A DOM dropdown is part of the page, so a
 * repaint can't dismiss it.
 *
 * The menu is rendered through a portal with fixed positioning so it is not
 * clipped by an ancestor's `overflow` (e.g. the import wizard's nested
 * `overflow-y-auto` scroll containers).
 */

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface CustomSelectOption {
  value: string;
  label: string;
}

export interface CustomSelectProps {
  value: string;
  options: CustomSelectOption[];
  onChange: (value: string) => void;
  /** Classes for the trigger button — match the native <select> it replaces. */
  className?: string;
  /** Accessible name for the control (and its listbox). */
  ariaLabel?: string;
  disabled?: boolean;
}

interface MenuPosition {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  /** 'above' anchors the menu's bottom to the button's top (flip-up). */
  placement: 'below' | 'above';
}

const MENU_GAP = 4;
const MENU_MAX_HEIGHT = 260;
const MENU_MIN_WIDTH = 140;

export const CustomSelect: React.FC<CustomSelectProps> = ({
  value,
  options,
  onChange,
  className = '',
  ariaLabel,
  disabled = false,
}) => {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [pos, setPos] = useState<MenuPosition | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const listboxId = useId();

  const selectedIndex = options.findIndex((o) => o.value === value);
  const selectedLabel = selectedIndex >= 0 ? options[selectedIndex].label : '';

  const computePosition = useCallback((): void => {
    const btn = buttonRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    const placeAbove = spaceBelow < Math.min(MENU_MAX_HEIGHT, 160) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(
      120,
      Math.min(MENU_MAX_HEIGHT, (placeAbove ? spaceAbove : spaceBelow) - MENU_GAP - 8),
    );
    setPos({
      left: rect.left,
      top: placeAbove ? rect.top - MENU_GAP : rect.bottom + MENU_GAP,
      width: Math.max(rect.width, MENU_MIN_WIDTH),
      maxHeight,
      placement: placeAbove ? 'above' : 'below',
    });
  }, []);

  const openMenu = useCallback((): void => {
    if (disabled) return;
    computePosition();
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  }, [disabled, computePosition, selectedIndex]);

  const closeMenu = useCallback((focusButton = true): void => {
    setOpen(false);
    setActiveIndex(-1);
    if (focusButton) buttonRef.current?.focus();
  }, []);

  const selectOption = useCallback(
    (index: number): void => {
      const opt = options[index];
      if (opt) onChange(opt.value);
      closeMenu();
    },
    [options, onChange, closeMenu],
  );

  // Dismiss on an outside pointer-down; close on scroll/resize so the fixed
  // menu never floats away from a button that moved.
  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (e: MouseEvent): void => {
      const target = e.target as Node;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu(false);
    };
    // Close when an ANCESTOR scroll container moves (the fixed menu would float
    // away from its button) — but NOT when the menu's own option list scrolls.
    // capture:true is required because scroll events don't bubble.
    const onScroll = (e: Event): void => {
      const t = e.target;
      if (t instanceof Node && menuRef.current?.contains(t)) return;
      closeMenu(false);
    };
    const onResize = (): void => closeMenu(false);
    document.addEventListener('mousedown', onDocMouseDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, closeMenu]);

  // Keep the active option scrolled into view during keyboard navigation.
  // (scrollIntoView is unimplemented in jsdom → optional-chain the call.)
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = menuRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIndex]);

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openMenu();
      }
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setActiveIndex((i) => (i + 1) % options.length);
        break;
      case 'ArrowUp':
        e.preventDefault();
        setActiveIndex((i) => (i - 1 + options.length) % options.length);
        break;
      case 'Home':
        e.preventDefault();
        setActiveIndex(0);
        break;
      case 'End':
        e.preventDefault();
        setActiveIndex(options.length - 1);
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        if (activeIndex >= 0) selectOption(activeIndex);
        break;
      case 'Escape':
        e.preventDefault();
        closeMenu();
        break;
      case 'Tab':
        closeMenu(false);
        break;
      default:
        break;
    }
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        className={`inline-flex items-center justify-between gap-1 cursor-pointer disabled:cursor-not-allowed ${className}`}
        onClick={() => (open ? closeMenu() : openMenu())}
        onKeyDown={onKeyDown}
      >
        <span className="truncate">{selectedLabel}</span>
        <ChevronDown className="w-3 h-3 flex-shrink-0 opacity-70" aria-hidden="true" />
      </button>
      {open &&
        pos &&
        createPortal(
          <ul
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            tabIndex={-1}
            className="fixed z-[80] overflow-y-auto rounded border border-sas-border bg-sas-panel py-1 text-xs shadow-xl"
            style={{
              left: pos.left,
              width: pos.width,
              maxHeight: pos.maxHeight,
              ...(pos.placement === 'above'
                ? { bottom: window.innerHeight - pos.top }
                : { top: pos.top }),
            }}
          >
            {options.map((opt, i) => {
              const isSelected = opt.value === value;
              const isActive = i === activeIndex;
              return (
                <li
                  key={opt.value}
                  role="option"
                  aria-selected={isSelected}
                  data-index={i}
                  data-active={isActive}
                  className={`flex items-center justify-between gap-2 px-2 py-1 ${
                    isActive ? 'bg-sas-accent/20 text-sas-text' : 'text-sas-text'
                  } ${isSelected ? 'font-medium' : ''}`}
                  onClick={() => selectOption(i)}
                  onMouseEnter={() => setActiveIndex(i)}
                >
                  <span className="truncate">{opt.label}</span>
                  {isSelected && <Check className="w-3 h-3 flex-shrink-0 text-sas-accent" aria-hidden="true" />}
                </li>
              );
            })}
          </ul>,
          document.body,
        )}
    </>
  );
};

export default CustomSelect;
