/**
 * @jest-environment node
 *
 * S-393: the trace format v1 — parsing, placeholders, paths, and the recorder that templates literal ids.
 */
import { parseTrace, readPath, serializeTrace, substitute, TraceRecorder, type GoalTrace } from '../trace';
import { shippedGoals, shippedTrace } from './helpers';

function trace(calls: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { format: 'sas-goal-trace', version: 1, goal: 'g', source: 'hand-written', turns: 1, calls, claim: null, ...extra };
}

describe('parseTrace', () => {
  it('parses every shipped trace, and its own serialisation round-trips', () => {
    for (const goal of shippedGoals()) {
      const t = shippedTrace(goal);
      expect(t.calls.length).toBeGreaterThan(0);
      expect(t.calls.some((c) => c.tool === 'sas_verify_outcome')).toBe(true);
      const again = parseTrace(serializeTrace(t));
      expect(again.ok && again.trace).toEqual(t);
    }
  });

  it('requires placeholders to be bound by an earlier call or the runner', () => {
    const ok = parseTrace(
      trace([
        { step: 1, tool: 'scene_create', params: { name: 'A' }, bind: { sceneId: 'changes.sceneId' } },
        { step: 2, tool: 'scene_activate', params: { sceneId: '${sceneId}', goal: '${goalId}', run: 'x-${runId}' } },
      ])
    );
    expect(ok.ok).toBe(true);
    const bad = parseTrace(trace([{ step: 1, tool: 'scene_activate', params: { sceneId: '${sceneId}' } }]));
    expect(bad.ok ? [] : bad.errors).toEqual(['calls[0]: ${sceneId} is not bound by an earlier call (or the runner)']);
  });

  it('rejects out-of-order steps, unknown keys, a rebound builtin and bad claims', () => {
    const r = parseTrace(
      trace([{ step: 2, tool: 'x', params: {}, bind: { goalId: 'a' }, extra: 1 }], { claim: { verdict: 'great' }, format: 'other' })
    );
    const errors = r.ok ? [] : r.errors.join('\n');
    expect(errors).toMatch(/format must be/);
    expect(errors).toMatch(/claim\.verdict/);
    expect(errors).toMatch(/step must be 1/);
    expect(errors).toMatch(/unknown key\(s\) extra/);
    expect(errors).toMatch(/"goalId" is bound by the runner/);
    expect(parseTrace('{nope').ok).toBe(false);
  });
});

describe('substitute / readPath', () => {
  const bindings = new Map<string, unknown>([
    ['id', 'scene_1'],
    ['n', 4],
    ['obj', { a: 1 }],
  ]);

  it('keeps a whole-string placeholder typed and splices text inside strings', () => {
    expect(substitute({ a: '${id}', b: '${n}', c: 'bar ${n} of ${id}', d: ['${obj}'], e: 7 }, bindings)).toEqual({
      a: 'scene_1',
      b: 4,
      c: 'bar 4 of scene_1',
      d: [{ a: 1 }],
      e: 7,
    });
  });

  it('throws on an unbound name and on splicing a non-text value', () => {
    expect(() => substitute('${missing}', bindings)).toThrow(/unbound placeholder \$\{missing\}/);
    expect(() => substitute('x ${obj}', bindings)).toThrow(/not text/);
  });

  it('reads dotted paths with array indexes', () => {
    const value = { changes: { samples: [{ id: 's1' }, { id: 's2' }] }, guid: 'g' };
    expect(readPath(value, 'changes.samples.1.id')).toBe('s2');
    expect(readPath(value, 'guid')).toBe('g');
    expect(readPath(value, 'changes.samples.9.id')).toBeUndefined();
    expect(readPath(value, 'changes.nope.id')).toBeUndefined();
  });
});

describe('TraceRecorder', () => {
  it('turns literal ids into placeholders bound to the call that returned them, and keeps only used binds', () => {
    const rec = new TraceRecorder('g', { goalId: 'goal_1', runId: 'run_1' });
    rec.record({ tool: 'goal_current', params: { goal: 'goal_1' }, result: { success: true, changes: { goal: { id: 'goal_1' } } }, turn: 1 });
    rec.record({ tool: 'scene_create', params: { name: 'A' }, result: { success: true, changes: { sceneId: 'scene_9', unusedId: 'zzz' } }, turn: 2 });
    rec.record({ tool: 'dsl_track_create', params: { sceneId: 'scene_9' }, result: { success: true, guid: 'trk_3', changes: {} } });
    rec.record({ tool: 'midi_write_notes', params: { track: 'trk_3', notes: [{ pitch: 36 }] }, result: { success: false, error: 'engine_unreachable' } });
    rec.record({ tool: 'sas_verify_outcome', params: { goalId: 'goal_1' }, result: { success: true, changes: { verdict: 'partial' } } });
    rec.record({ tool: 'x', params: {}, result: null });
    const t: GoalTrace = rec.finish({ driver: 'replay', turns: 3, claim: { verdict: 'achieved' } });
    expect(t.source).toBe('recorded');
    expect(t.calls.map((c) => c.params)).toEqual([
      { goal: '${goalId}' },
      { name: 'A' },
      { sceneId: '${s2_changes_sceneId}' },
      { track: '${s3_guid}', notes: [{ pitch: 36 }] },
      { goalId: '${goalId}' },
      {},
    ]);
    expect(t.calls[1].bind).toEqual({ s2_changes_sceneId: 'changes.sceneId' });
    expect(t.calls[2].bind).toEqual({ s3_guid: 'guid' });
    expect(t.calls[0].bind).toBeUndefined();
    expect(t.calls[3]).toMatchObject({ allowFailure: true, recorded: { success: false, error: 'engine_unreachable' } });
    expect(t.calls[4].recorded).toEqual({ success: true, verdict: 'partial' });
    expect(t.calls[5].recorded).toEqual({ success: false, error: 'transport' });
    expect(t.calls[0].turn).toBe(1);
    // A recorded trace is itself a valid, replayable trace.
    expect(parseTrace(serializeTrace(t)).ok).toBe(true);
  });
});
