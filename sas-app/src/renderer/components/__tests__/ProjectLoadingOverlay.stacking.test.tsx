/**
 * ProjectLoadingOverlay must paint ABOVE the project selector / binding modal.
 *
 * App.tsx renders the overlay BEFORE the page tree, so at an equal z-index a
 * later sibling (the `.binding-modal-overlay` that hosts ProjectSelector)
 * paints on top of it and stays clickable while a project is loading — which
 * is how a second open could be started mid-load (2026-08-30). This pins the
 * overlay strictly above that modal's z-index, and keeps it below the
 * "Saving Project…" modal (z-[70]) that can legitimately appear on top of it
 * during the pre-switch save.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectLoadingOverlay } from '../ProjectLoadingOverlay';

function tailwindZ(classList: DOMTokenList): number {
  for (const cls of Array.from(classList)) {
    const bracket = /^z-\[(\d+)\]$/.exec(cls);
    if (bracket) return Number(bracket[1]);
    const plain = /^z-(\d+)$/.exec(cls);
    if (plain) return Number(plain[1]);
  }
  throw new Error('overlay has no z-* utility class');
}

function bindingModalOverlayZ(): number {
  const css = fs.readFileSync(path.join(__dirname, '..', '..', 'styles', 'index.css'), 'utf8');
  const block = /\.binding-modal-overlay\s*\{([^}]*)\}/.exec(css);
  if (!block) throw new Error('.binding-modal-overlay rule not found in index.css');
  const z = /\bz-\[?(\d+)\]?\b/.exec(block[1]);
  if (!z) throw new Error('.binding-modal-overlay has no z-* utility');
  return Number(z[1]);
}

describe('ProjectLoadingOverlay stacking', () => {
  it('covers the whole viewport as a fixed layer', () => {
    render(<ProjectLoadingOverlay visible={true} />);
    const overlay = screen.getByTestId('project-loading-overlay');
    expect(overlay.classList.contains('fixed')).toBe(true);
    expect(overlay.classList.contains('inset-0')).toBe(true);
  });

  it('stacks strictly above the project selector / binding modal overlay', () => {
    render(<ProjectLoadingOverlay visible={true} />);
    const overlay = screen.getByTestId('project-loading-overlay');
    expect(tailwindZ(overlay.classList)).toBeGreaterThan(bindingModalOverlayZ());
  });

  it('stays below the Saving-Project modal (z-[70]) so an in-flight save can show over it', () => {
    render(<ProjectLoadingOverlay visible={true} />);
    const overlay = screen.getByTestId('project-loading-overlay');
    expect(tailwindZ(overlay.classList)).toBeLessThan(70);
  });
});
