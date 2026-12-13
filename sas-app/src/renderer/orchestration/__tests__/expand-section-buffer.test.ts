/**
 * expand-section-buffer — unit tests.
 *
 * The buffer fixes the orchestrator→panel mount race: an
 * `orchestrator:expand-section` CustomEvent fired before the target panel's
 * listener exists is lost; the orchestrator records the request here so a
 * just-mounting panel can pick it up. Consumption is predicate-scoped so
 * the left-deck workstation never swallows a `'transitions'` request that
 * belongs to the right-deck performance stack.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  recordExpandSection,
  peekExpandSection,
  consumeExpandSection,
  EXPAND_SECTION_BUFFER_TTL_MS,
  _clearExpandSectionBufferForTests,
} from '../expand-section-buffer';

describe('expand-section-buffer', () => {
  beforeEach(() => {
    _clearExpandSectionBufferForTests();
  });

  it('starts empty', () => {
    expect(peekExpandSection()).toBeNull();
    expect(consumeExpandSection(() => true)).toBeNull();
  });

  it('records and peeks without consuming', () => {
    recordExpandSection('synths', 1000);
    expect(peekExpandSection(1001)?.section).toBe('synths');
    // Peek again — still there.
    expect(peekExpandSection(1002)?.section).toBe('synths');
  });

  it('consumes when the predicate accepts, and clears the buffer', () => {
    recordExpandSection('synths', 1000);
    expect(consumeExpandSection(() => true, 1001)).toBe('synths');
    expect(peekExpandSection(1002)).toBeNull();
  });

  it('does NOT consume when the predicate rejects (other panel claims it)', () => {
    recordExpandSection('transitions', 1000);
    // Left-deck workstation rejects 'transitions'…
    expect(consumeExpandSection((s) => s !== 'transitions', 1001)).toBeNull();
    // …so the right-deck stack can still claim it.
    expect(consumeExpandSection((s) => s === 'transitions', 1002)).toBe('transitions');
    expect(peekExpandSection(1003)).toBeNull();
  });

  it('expires after the TTL', () => {
    recordExpandSection('scenes', 1000);
    expect(peekExpandSection(1000 + EXPAND_SECTION_BUFFER_TTL_MS + 1)).toBeNull();
    expect(consumeExpandSection(() => true, 1000 + EXPAND_SECTION_BUFFER_TTL_MS + 1)).toBeNull();
  });

  it('a newer record replaces the old one', () => {
    recordExpandSection('scenes', 1000);
    recordExpandSection('chords', 2000);
    expect(consumeExpandSection(() => true, 2001)).toBe('chords');
  });
});
