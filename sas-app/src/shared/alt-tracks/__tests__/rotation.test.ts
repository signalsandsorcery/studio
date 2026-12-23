/**
 * Pure alt-track rotation logic — normalize / advance / mutePlan / sameActive
 * over groups with DB-muted exclusion, pinning, and singleton behavior.
 */

import { describe, it, expect } from '@jest/globals';
import {
  normalizeActive,
  advanceActive,
  mutePlan,
  sameActive,
  distinctOrders,
  unitMembers,
  activeOrderOf,
  type AltRotationGroup,
} from '../rotation';

function group(
  groupId: string,
  members: Array<[dbId: string, order: number, dbMuted?: boolean]>
): AltRotationGroup {
  return {
    groupId,
    members: members.map(([dbId, order, dbMuted]) => ({
      dbId,
      engineTrackId: `eng-${dbId}`,
      order,
      dbMuted: dbMuted ?? false,
    })),
  };
}

describe('normalizeActive', () => {
  it('starts every group at its lowest-order eligible member', () => {
    const groups = [group('g1', [['b', 1], ['a', 0]]), group('g2', [['c', 0]])];
    const { active, changed } = normalizeActive({}, groups);
    expect(active).toEqual({ g1: 'a', g2: 'c' });
    expect(changed).toBe(true);
  });

  it('keeps a live stored active and reports no change', () => {
    const groups = [group('g1', [['a', 0], ['b', 1]])];
    const { active, changed } = normalizeActive({ g1: 'b' }, groups);
    expect(active).toEqual({ g1: 'b' });
    expect(changed).toBe(false);
  });

  it('resets stale actives (deleted member, freshly DB-muted member, dead group)', () => {
    const groups = [group('g1', [['a', 0], ['b', 1, true]])];
    expect(normalizeActive({ g1: 'gone' }, groups).active).toEqual({ g1: 'a' });
    expect(normalizeActive({ g1: 'b' }, groups).active).toEqual({ g1: 'a' }); // b is DB-muted
    const dead = normalizeActive({ zombie: 'x' }, groups);
    expect(dead.active.zombie).toBeUndefined();
    expect(dead.changed).toBe(true);
  });

  it('hands over to a sibling of the unit when one of its members is muted', () => {
    const groups = [group('g1', [['a', 0], ['kick', 1, true], ['tom', 1], ['c', 2]])];
    expect(normalizeActive({ g1: 'kick' }, groups)).toEqual({ active: { g1: 'tom' }, changed: true });
  });

  it('skips groups whose members are all DB-muted', () => {
    const groups = [group('g1', [['a', 0, true], ['b', 1, true]])];
    const { active } = normalizeActive({}, groups);
    expect(active).toEqual({});
  });
});

describe('advanceActive', () => {
  const groups = [group('g1', [['a', 0], ['b', 1], ['c', 2]])];

  it('rotates one step around the eligible pool, wrapping', () => {
    expect(advanceActive({ g1: 'a' }, groups)).toEqual({ g1: 'b' });
    expect(advanceActive({ g1: 'b' }, groups)).toEqual({ g1: 'c' });
    expect(advanceActive({ g1: 'c' }, groups)).toEqual({ g1: 'a' });
  });

  it('steps on from the place of an active member that was just muted', () => {
    const muted = (id: string) => [group('g1', [['a', 0, id === 'a'], ['b', 1, id === 'b'], ['c', 2, id === 'c']])];
    expect(advanceActive({ g1: 'a' }, muted('a'))).toEqual({ g1: 'b' });
    expect(advanceActive({ g1: 'b' }, muted('b'))).toEqual({ g1: 'c' });
    expect(advanceActive({ g1: 'c' }, muted('c'))).toEqual({ g1: 'a' });
  });

  it('skips DB-muted members in the rotation', () => {
    const withMuted = [group('g1', [['a', 0], ['b', 1, true], ['c', 2]])];
    expect(advanceActive({ g1: 'a' }, withMuted)).toEqual({ g1: 'c' });
    expect(advanceActive({ g1: 'c' }, withMuted)).toEqual({ g1: 'a' });
  });

  it('holds pinned groups on their current member', () => {
    expect(advanceActive({ g1: 'b' }, groups, new Set(['g1']))).toEqual({ g1: 'b' });
    // Unpinned sibling groups still advance.
    const two = [...groups, group('g2', [['x', 0], ['y', 1]])];
    expect(advanceActive({ g1: 'b', g2: 'x' }, two, new Set(['g1']))).toEqual({
      g1: 'b',
      g2: 'y',
    });
  });

  it('keeps singleton pools put', () => {
    const single = [group('g1', [['a', 0]])];
    expect(advanceActive({ g1: 'a' }, single)).toEqual({ g1: 'a' });
  });
});

describe('mutePlan', () => {
  it('mutes exactly the non-active eligible members', () => {
    const groups = [group('g1', [['a', 0], ['b', 1], ['c', 2]])];
    expect(mutePlan({ g1: 'b' }, groups)).toEqual({ a: true, b: false, c: true });
  });

  it('never includes DB-muted members (user intent untouched)', () => {
    const groups = [group('g1', [['a', 0], ['b', 1, true]])];
    const plan = mutePlan({ g1: 'a' }, groups);
    expect(plan).toEqual({ a: false });
    expect('b' in plan).toBe(false);
  });

  it('lets sole eligible members always play', () => {
    const groups = [group('g1', [['a', 0], ['b', 1, true]])];
    expect(mutePlan({ g1: 'a' }, groups)).toEqual({ a: false });
  });
});

describe('sameActive', () => {
  it('compares across both key sets', () => {
    expect(sameActive({ g1: 'a' }, { g1: 'a' })).toBe(true);
    expect(sameActive({ g1: 'a' }, { g1: 'b' })).toBe(false);
    expect(sameActive({ g1: 'a' }, {})).toBe(false);
    expect(sameActive({}, {})).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// UNITS — members sharing one alt_group_order sound together (drum fills).
// Unique-order groups (everything above) must be bit-identical before/after
// the unit rework; these cases pin the shared-order semantics.
// ---------------------------------------------------------------------------

describe('units (shared orders)', () => {
  // fill A = {a1, a2} (order 0), fill B = {b1} (order 1), fill C = {c1, c2} (order 2)
  const unitGroups = [
    group('g1', [['a2', 0], ['a1', 0], ['b1', 1], ['c2', 2], ['c1', 2]]),
  ];

  it('advanceActive steps by DISTINCT order, landing on the unit representative', () => {
    expect(advanceActive({ g1: 'a1' }, unitGroups)).toEqual({ g1: 'b1' });
    expect(advanceActive({ g1: 'b1' }, unitGroups)).toEqual({ g1: 'c1' });
    // wraps back to unit 0's representative (lowest dbId)
    expect(advanceActive({ g1: 'c1' }, unitGroups)).toEqual({ g1: 'a1' });
  });

  it('advanceActive from a NON-representative pointer still steps to the next unit', () => {
    expect(advanceActive({ g1: 'a2' }, unitGroups)).toEqual({ g1: 'b1' });
    expect(advanceActive({ g1: 'c2' }, unitGroups)).toEqual({ g1: 'a1' });
  });

  it('mutePlan unmutes the WHOLE active unit and mutes every other unit', () => {
    expect(mutePlan({ g1: 'a1' }, unitGroups)).toEqual({
      a1: false, a2: false, b1: true, c1: true, c2: true,
    });
    expect(mutePlan({ g1: 'c2' }, unitGroups)).toEqual({
      a1: true, a2: true, b1: true, c1: false, c2: false,
    });
  });

  it('mutePlan skips a DB-muted member inside the active unit (user mute wins, unit sibling plays)', () => {
    const groups = [group('g1', [['a1', 0], ['a2', 0, true], ['b1', 1]])];
    const plan = mutePlan({ g1: 'a1' }, groups);
    expect(plan).toEqual({ a1: false, b1: true });
    expect('a2' in plan).toBe(false);
  });

  it('a fully DB-muted unit drops out of the rotation', () => {
    const groups = [group('g1', [['a1', 0, true], ['a2', 0, true], ['b1', 1], ['c1', 2]])];
    expect(advanceActive({ g1: 'b1' }, groups)).toEqual({ g1: 'c1' });
    expect(advanceActive({ g1: 'c1' }, groups)).toEqual({ g1: 'b1' });
  });

  it('normalizeActive keeps a live mid-unit pointer without a changed flip', () => {
    const { active, changed } = normalizeActive({ g1: 'a2' }, unitGroups);
    expect(active).toEqual({ g1: 'a2' });
    expect(changed).toBe(false);
  });

  it('a single multi-track unit stays put and plays whole', () => {
    const groups = [group('g1', [['a1', 0], ['a2', 0]])];
    expect(advanceActive({ g1: 'a1' }, groups)).toEqual({ g1: 'a1' });
    expect(mutePlan({ g1: 'a1' }, groups)).toEqual({ a1: false, a2: false });
  });

  it('pin holds the current unit', () => {
    expect(advanceActive({ g1: 'a2' }, unitGroups, new Set(['g1']))).toEqual({ g1: 'a2' });
  });

  it('helpers: distinctOrders / unitMembers / activeOrderOf', () => {
    const g = unitGroups[0];
    expect(distinctOrders(g)).toEqual([0, 1, 2]);
    expect(unitMembers(g, 0).map((m) => m.dbId)).toEqual(['a1', 'a2']);
    expect(unitMembers(g, 1).map((m) => m.dbId)).toEqual(['b1']);
    expect(activeOrderOf({ g1: 'c2' }, g)).toBe(2);
    expect(activeOrderOf({ g1: 'gone' }, g)).toBeUndefined();
    expect(activeOrderOf({}, g)).toBeUndefined();
    // DB-muted members don't contribute orders
    const muted = group('g2', [['x', 0, true], ['y', 1]]);
    expect(distinctOrders(muted)).toEqual([1]);
  });
});
