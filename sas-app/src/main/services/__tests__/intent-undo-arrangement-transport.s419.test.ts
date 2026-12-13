/**
 * @jest-environment node
 *
 * S-419 (D-223): the arrangement's transport is a declared concept now (arrangement_play owns `arrangement.play`,
 * arrangement_stop owns `arrangement.stop`), so the Space key's ui.arrangement.* commands reach owned fields. Each
 * intent records the project's arrangement as its scope and the other half as its inverse; a Play that found the
 * arrangement already playing changed nothing.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { COMMAND_FIELDS, FIELD_OWNER, intentFieldKeys } from '../command-fields';
import { UNDO_SPECS, type CaptureContext } from '../intent-undo';

const mockArrangementIdOf = jest.fn((_db: unknown, _projectId: string): string | null => 'arr-1');
jest.mock('../arranger/arrangement-store', () => ({
  projectArrangementIdOf: (db: unknown, projectId: string): string | null => mockArrangementIdOf(db, projectId),
}));

function ctx(tool: string, projectId: string | null = 'p1'): CaptureContext {
  return { tool, params: {}, projectId, intentId: 'i-1' };
}

beforeEach(() => {
  mockArrangementIdOf.mockClear();
  mockArrangementIdOf.mockImplementation(() => 'arr-1');
});

describe('arrangement transport ownership (S-419)', () => {
  it('arrangement_play / arrangement_stop own the start / stop concepts, scoped to the arrangement', () => {
    expect(COMMAND_FIELDS.arrangement_play).toEqual({ kind: 'owner', scope: ['arrangement'], fields: ['arrangement.play'], undo: 'inverse' });
    expect(COMMAND_FIELDS.arrangement_stop).toEqual({ kind: 'owner', scope: ['arrangement'], fields: ['arrangement.stop'], undo: 'inverse' });
    expect(FIELD_OWNER['arrangement.play']).toBe('arrangement_play');
    expect(FIELD_OWNER['arrangement.stop']).toBe('arrangement_stop');
  });

  it('start and stop share one instance key on the arrangement (they collide, as a deck play and stop do), never a lyrics key', () => {
    const scope = [{ kind: 'arrangement' as const, id: 'arr-1' }];
    expect(intentFieldKeys('arrangement_play', scope)).toEqual(expect.objectContaining({ keys: ['arrangement:arr-1:transport'] }));
    expect(intentFieldKeys('arrangement_stop', scope)).toEqual(expect.objectContaining({ keys: ['arrangement:arr-1:transport'] }));
  });
});

describe('arrangement transport undo (S-419)', () => {

  it('no bound project / no arrangement: no scope, still the inverse', async () => {
    mockArrangementIdOf.mockImplementation(() => null);
    const finish = await UNDO_SPECS.arrangement_stop.begin(ctx('arrangement_stop', null));
    const out = await finish({ success: true, action: 'arrangement_stop', message: '', changes: { playing: false } });
    expect(mockArrangementIdOf).not.toHaveBeenCalled();
    expect(out).toEqual({ scope: [], inverse: { calls: [{ tool: 'arrangement_play', params: {} }] } });
  });
});
