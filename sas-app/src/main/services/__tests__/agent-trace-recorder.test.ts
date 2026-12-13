/**
 * Tests for the agent-trace recorder — Phase 5D.
 *
 * Verifies env-flag dispatch, JSONL append semantics, run-id
 * scoping, daily file rotation, and the reader helper used by future
 * harvest scripts.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  startTrace,
  recordPlanBuilt,
  recordValidation,
  recordApplyOutcome,
  recordNote,
  endTrace,
  isTraceEnabled,
  setTraceDirOverride,
  getTraceFilePath,
  readTraceEvents,
  type TraceEvent,
} from '../agent-trace-recorder';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-trace-'));
  setTraceDirOverride(tmpDir);
  process.env.SAS_AGENT_TRACE = '1';
});

afterEach(() => {
  delete process.env.SAS_AGENT_TRACE;
  setTraceDirOverride(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('isTraceEnabled', () => {
  it('reads SAS_AGENT_TRACE', () => {
    process.env.SAS_AGENT_TRACE = '1';
    expect(isTraceEnabled()).toBe(true);
    process.env.SAS_AGENT_TRACE = 'true';
    expect(isTraceEnabled()).toBe(true);
    process.env.SAS_AGENT_TRACE = '0';
    expect(isTraceEnabled()).toBe(false);
    delete process.env.SAS_AGENT_TRACE;
    expect(isTraceEnabled()).toBe(false);
  });
});

describe('full trace lifecycle', () => {
  it('writes a JSONL line per event tied to the same runId', () => {
    const run = startTrace({ intent: 'make a beat', tool: 'make_beat', source: 'cli' });
    recordPlanBuilt(run, { id: 'plan-1', steps: [] });
    recordValidation(run, { valid: true, errors: [], warnings: [] });
    recordApplyOutcome(run, { ok: true, appliedSteps: 5, totalSteps: 5, checkpoint: 'pre-1' });
    endTrace(run, { ok: true });

    const events = readTraceEvents(run.runId);
    expect(events).toHaveLength(5);
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      'run_started',
      'plan_built',
      'validation',
      'apply_outcome',
      'run_ended',
    ]);
    // Every event carries the same runId.
    expect(new Set(events.map((e) => e.runId))).toEqual(new Set([run.runId]));
    // The first event is the start handshake with the intent + tool.
    expect(events[0].payload).toMatchObject({
      intent: 'make a beat',
      tool: 'make_beat',
      source: 'cli',
    });
    // The last event includes durationMs (sanity-check it's a number).
    expect(typeof (events[4].payload as { durationMs?: unknown }).durationMs).toBe('number');
  });

  it('records freeform notes via recordNote', () => {
    const run = startTrace({ intent: 'x', tool: 'make_beat' });
    recordNote(run, { stage: 'preconditions', missing: ['scene_active'] });
    endTrace(run, { ok: false, reason: 'plan_invalid' });

    const events = readTraceEvents(run.runId);
    const note = events.find((e) => e.type === 'note');
    expect(note?.payload).toEqual({ stage: 'preconditions', missing: ['scene_active'] });
    const end = events.find((e) => e.type === 'run_ended');
    expect(end?.payload).toMatchObject({ ok: false, reason: 'plan_invalid' });
  });
});

describe('runId scoping', () => {
  it('readTraceEvents only returns events for the requested run', () => {
    const a = startTrace({ intent: 'first', tool: 'make_beat' });
    const b = startTrace({ intent: 'second', tool: 'revise_track' });
    recordPlanBuilt(a, { id: 'plan-a' });
    recordPlanBuilt(b, { id: 'plan-b' });
    endTrace(a, { ok: true });
    endTrace(b, { ok: true });

    const eventsA = readTraceEvents(a.runId);
    const eventsB = readTraceEvents(b.runId);
    expect(eventsA.every((e) => e.runId === a.runId)).toBe(true);
    expect(eventsB.every((e) => e.runId === b.runId)).toBe(true);
    expect(eventsA.length).toBe(3);
    expect(eventsB.length).toBe(3);
  });

  it('returns separate runIds for back-to-back startTrace calls', () => {
    const a = startTrace({ intent: 'x', tool: 't' });
    const b = startTrace({ intent: 'x', tool: 't' });
    expect(a.runId).not.toBe(b.runId);
  });
});

describe('disabled mode', () => {
  it('does not create the trace file when SAS_AGENT_TRACE is unset', () => {
    delete process.env.SAS_AGENT_TRACE;
    const run = startTrace({ intent: 'x', tool: 't' });
    recordPlanBuilt(run, { id: 'plan' });
    endTrace(run, { ok: true });

    expect(fs.existsSync(getTraceFilePath())).toBe(false);
    expect(readTraceEvents(run.runId)).toEqual([]);
  });

  it('still returns a usable handle so callers do not branch', () => {
    delete process.env.SAS_AGENT_TRACE;
    const run = startTrace({ intent: 'x', tool: 't', source: 'mcp' });
    expect(run.runId).toMatch(/^run-/);
    expect(run.tool).toBe('t');
    expect(run.source).toBe('mcp');
  });
});

describe('file rotation', () => {
  it('uses a date-stamped filename per UTC day', () => {
    const today = new Date('2026-05-04T12:00:00Z');
    const tomorrow = new Date('2026-05-05T01:00:00Z');
    const todayPath = getTraceFilePath(today);
    const tomorrowPath = getTraceFilePath(tomorrow);
    expect(todayPath.endsWith('trace-2026-05-04.jsonl')).toBe(true);
    expect(tomorrowPath.endsWith('trace-2026-05-05.jsonl')).toBe(true);
    expect(todayPath).not.toBe(tomorrowPath);
  });
});

describe('robustness', () => {
  it('append failures are non-fatal', () => {
    // Simulate a write failure by pointing the trace dir at a
    // path that already exists as a file (so mkdir + append both fail).
    const blockerFile = path.join(tmpDir, 'not-a-dir');
    fs.writeFileSync(blockerFile, 'blocker');
    setTraceDirOverride(path.join(blockerFile, 'nested'));

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => {
      const run = startTrace({ intent: 'x', tool: 't' });
      endTrace(run, { ok: true });
    }).not.toThrow();
    warnSpy.mockRestore();
  });

  it('events are valid JSON lines', () => {
    const run = startTrace({ intent: 'x', tool: 't' });
    recordPlanBuilt(run, { id: 'p1', complex: { nested: ['a', 'b'] } });
    endTrace(run, { ok: true });

    const file = getTraceFilePath();
    const raw = fs.readFileSync(file, 'utf-8');
    for (const line of raw.split('\n').filter(Boolean)) {
      // Should round-trip without throwing.
      const parsed = JSON.parse(line) as TraceEvent;
      expect(parsed.runId).toBe(run.runId);
    }
  });
});
