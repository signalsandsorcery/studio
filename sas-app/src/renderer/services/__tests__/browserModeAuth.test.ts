/**
 * Regression tests for Web Studio browser-mode local CRUD auth resolution
 * across all sibling panels (Drums, Instruments, Synths, Bass, Ensemble,
 * Arpeggiator, Pads, Loops, Stems) while keeping AI/cloud endpoints gated.
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { isBrowserShimActive, resolveEffectiveAuth } from '../browserModeAuth';

describe('browserModeAuth (sibling panel local CRUD vs cloud AI gating)', () => {
  it('enables effectiveIsAuthenticated in browser shim mode even when signed out', () => {
    expect(isBrowserShimActive({ __isBrowserShim: true })).toBe(true);
    expect(
      resolveEffectiveAuth({
        isE2ETestMode: false,
        isAuthenticated: false,
        electronAPI: { __isBrowserShim: true },
      }),
    ).toBe(true);
  });

  it('keeps effectiveIsAuthenticated false in desktop mode when signed out', () => {
    expect(isBrowserShimActive({})).toBe(false);
    expect(isBrowserShimActive(undefined)).toBe(false);
    expect(
      resolveEffectiveAuth({
        isE2ETestMode: false,
        isAuthenticated: false,
        electronAPI: {},
      }),
    ).toBe(false);
  });

  it('wires effectiveIsAuthenticated into every PluginAccordionSection in LoopWorkstation.tsx', () => {
    const lwPath = path.resolve(__dirname, '../../components/LoopWorkstation.tsx');
    const src = fs.readFileSync(lwPath, 'utf8');
    expect(src).toContain('const effectiveIsAuthenticated = resolveEffectiveAuth(');
    const matches = src.match(/isAuthenticated=\{effectiveIsAuthenticated\}/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(2);
    // Confirm no raw isAuthenticated={isAuthenticated} bypasses browser shim mode
    expect(src).not.toMatch(/isAuthenticated=\{isAuthenticated\}/);
  });

  it('keeps AI/cloud gateway calls gated on Clerk token in browserElectronApiShim.ts', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain("errorCategory: 'no_token'");
    expect(src).toContain('Please sign in to use Signals & Sorcery AI features.');
  });
});
