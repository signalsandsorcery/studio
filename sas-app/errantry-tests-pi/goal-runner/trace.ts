/**
 * S-393: the goal trace — a versioned record of the door calls an agent made while working one goal, and the
 * recorder that writes one from any driver's calls.
 *
 * A trace is replayable: ids the app hands out (scene ids, track guids, the goal and run ids) are never literals in
 * a later call's params. A call `bind`s a name to a dotted path in its result (`changes.sceneId`), and later params
 * say `${name}`. `${goalId}` and `${runId}` are bound by the runner. A whole-string placeholder keeps the bound
 * value's JSON type; one inside a longer string is spliced as text.
 *
 * The recorder templates automatically: after each call it indexes the id fields of the result (keys `id`, `guid`,
 * or ending in `Id` / `Guid`), and a later param equal to one of those values becomes its placeholder. What the door
 * answered is kept beside each call as `recorded` (informational; replay never reads it).
 */
import type { OutcomeVerdict } from '../../src/shared/types/outcome.types';

export const TRACE_FORMAT = 'sas-goal-trace' as const;
export const TRACE_VERSION = 1 as const;

/** Names the runner binds before the first call. */
export const BUILTIN_BINDINGS = ['goalId', 'runId'] as const;

export interface TraceCallRecord {
  success: boolean;
  error?: string | null;
  /** For sas_verify_outcome: the verdict the agent was shown. */
  verdict?: OutcomeVerdict | null;
}

export interface TraceCall {
  /** 1-based position. */
  step: number;
  /** The agent turn that issued the call (1-based), when known. */
  turn?: number;
  tool: string;
  params: Record<string, unknown>;
  /** name → dotted path into this call's result (the OperationResult), e.g. `changes.sceneId`, `changes.samples.0.id`. */
  bind?: Record<string, string>;
  /** A failed result is part of the trace (an agent's recoverable error); replay goes on. Default false. */
  allowFailure?: boolean;
  note?: string;
  recorded?: TraceCallRecord;
}

/** What the agent told the user at the end (its declared verdict), when the trace knows it. */
export interface TraceClaim {
  verdict: OutcomeVerdict | null;
  text?: string;
}

export interface GoalTrace {
  format: typeof TRACE_FORMAT;
  version: typeof TRACE_VERSION;
  /** The goal-1 id this trace works. */
  goal: string;
  source: 'hand-written' | 'recorded';
  /** The driver that produced a recorded trace. */
  driver?: string;
  recordedAt?: string;
  note?: string;
  /** Agent turns the trace represents (a replay reports this as its turn count). */
  turns: number;
  calls: TraceCall[];
  claim: TraceClaim | null;
}

export type TraceParse = { ok: true; trace: GoalTrace } | { ok: false; errors: string[] };

const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;
const WHOLE_PLACEHOLDER = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;
const VERDICTS: ReadonlySet<string> = new Set(['achieved', 'partial', 'failed']);
const TRACE_KEYS = new Set(['format', 'version', 'goal', 'source', 'driver', 'recordedAt', 'note', 'turns', 'calls', 'claim']);
const CALL_KEYS = new Set(['step', 'turn', 'tool', 'params', 'bind', 'allowFailure', 'note', 'recorded']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every placeholder name used anywhere inside a value. */
export function placeholdersIn(value: unknown, out: Set<string> = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    for (const m of value.matchAll(PLACEHOLDER)) out.add(m[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) placeholdersIn(v, out);
  } else if (isRecord(value)) {
    for (const v of Object.values(value)) placeholdersIn(v, out);
  }
  return out;
}

/** Read a dotted path (`changes.samples.0.id`); numeric segments index arrays. undefined when absent. */
export function readPath(value: unknown, dotted: string): unknown {
  let node: unknown = value;
  for (const segment of dotted.split('.')) {
    if (Array.isArray(node) && /^\d+$/u.test(segment)) node = node[Number(segment)];
    else if (isRecord(node)) node = node[segment];
    else return undefined;
    if (node === undefined) return undefined;
  }
  return node;
}

/** Replace placeholders with bound values. Throws on a name that is not bound (a trace must never guess). */
export function substitute(value: unknown, bindings: ReadonlyMap<string, unknown>): unknown {
  if (typeof value === 'string') {
    const whole = WHOLE_PLACEHOLDER.exec(value);
    if (whole) {
      if (!bindings.has(whole[1])) throw new Error(`unbound placeholder \${${whole[1]}}`);
      return bindings.get(whole[1]);
    }
    return value.replace(PLACEHOLDER, (_m: string, name: string): string => {
      if (!bindings.has(name)) throw new Error(`unbound placeholder \${${name}}`);
      const bound = bindings.get(name);
      if (typeof bound !== 'string' && typeof bound !== 'number') throw new Error(`\${${name}} is not text and cannot be spliced into a string`);
      return String(bound);
    });
  }
  if (Array.isArray(value)) return value.map((v: unknown): unknown => substitute(v, bindings));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = substitute(v, bindings);
    return out;
  }
  return value;
}

function parseCall(raw: unknown, index: number, bound: Set<string>, errors: string[]): TraceCall | null {
  const at = `calls[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${at}: must be an object`);
    return null;
  }
  const before = errors.length;
  const extra = Object.keys(raw).filter((k) => !CALL_KEYS.has(k));
  if (extra.length > 0) errors.push(`${at}: unknown key(s) ${extra.join(', ')}`);
  if (raw.step !== index + 1) errors.push(`${at}: step must be ${index + 1}`);
  if (raw.turn !== undefined && !(typeof raw.turn === 'number' && Number.isInteger(raw.turn) && raw.turn > 0)) {
    errors.push(`${at}: turn must be a positive integer`);
  }
  if (typeof raw.tool !== 'string' || raw.tool === '') errors.push(`${at}: tool is required`);
  if (!isRecord(raw.params)) errors.push(`${at}: params must be an object`);
  else {
    for (const name of placeholdersIn(raw.params)) {
      if (!bound.has(name)) errors.push(`${at}: \${${name}} is not bound by an earlier call (or the runner)`);
    }
  }
  const bind: Record<string, string> = {};
  if (raw.bind !== undefined) {
    if (!isRecord(raw.bind)) errors.push(`${at}: bind must map names to result paths`);
    else {
      for (const [name, p] of Object.entries(raw.bind)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) errors.push(`${at}: bind name "${name}" is not an identifier`);
        else if ((BUILTIN_BINDINGS as readonly string[]).includes(name)) errors.push(`${at}: "${name}" is bound by the runner`);
        if (typeof p !== 'string' || p === '') errors.push(`${at}: bind.${name} must be a dotted path`);
        else bind[name] = p;
      }
    }
  }
  if (raw.allowFailure !== undefined && typeof raw.allowFailure !== 'boolean') errors.push(`${at}: allowFailure must be a boolean`);
  if (raw.note !== undefined && typeof raw.note !== 'string') errors.push(`${at}: note must be a string`);
  let recorded: TraceCallRecord | undefined;
  if (raw.recorded !== undefined) {
    if (!isRecord(raw.recorded) || typeof raw.recorded.success !== 'boolean') errors.push(`${at}: recorded must be {success, error?, verdict?}`);
    else {
      const v = raw.recorded.verdict;
      if (v !== undefined && v !== null && !(typeof v === 'string' && VERDICTS.has(v))) errors.push(`${at}: recorded.verdict must be achieved | partial | failed`);
      recorded = {
        success: raw.recorded.success,
        ...(raw.recorded.error !== undefined ? { error: typeof raw.recorded.error === 'string' ? raw.recorded.error : null } : {}),
        ...(v !== undefined ? { verdict: (v as OutcomeVerdict | null) ?? null } : {}),
      };
    }
  }
  if (errors.length > before) return null;
  for (const name of Object.keys(bind)) bound.add(name);
  return {
    step: index + 1,
    ...(typeof raw.turn === 'number' ? { turn: raw.turn } : {}),
    tool: raw.tool as string,
    params: raw.params as Record<string, unknown>,
    ...(Object.keys(bind).length > 0 ? { bind } : {}),
    ...(raw.allowFailure === true ? { allowFailure: true } : {}),
    ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
    ...(recorded ? { recorded } : {}),
  };
}

/** Validate a trace document (object, or its JSON text). Placeholders must be bound before they are used. */
export function parseTrace(input: unknown): TraceParse {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      return { ok: false, errors: [`not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
    }
  }
  if (!isRecord(raw)) return { ok: false, errors: ['a trace must be a JSON object'] };
  const errors: string[] = [];
  const extra = Object.keys(raw).filter((k) => !TRACE_KEYS.has(k));
  if (extra.length > 0) errors.push(`unknown key(s) ${extra.join(', ')}`);
  if (raw.format !== TRACE_FORMAT) errors.push(`format must be "${TRACE_FORMAT}"`);
  if (raw.version !== TRACE_VERSION) errors.push(`version must be ${TRACE_VERSION}`);
  if (typeof raw.goal !== 'string' || raw.goal === '') errors.push('goal: the goal id is required');
  if (raw.source !== 'hand-written' && raw.source !== 'recorded') errors.push('source must be hand-written | recorded');
  if (raw.driver !== undefined && typeof raw.driver !== 'string') errors.push('driver must be a string');
  if (raw.recordedAt !== undefined && typeof raw.recordedAt !== 'string') errors.push('recordedAt must be a string');
  if (raw.note !== undefined && typeof raw.note !== 'string') errors.push('note must be a string');
  if (!(typeof raw.turns === 'number' && Number.isInteger(raw.turns) && raw.turns >= 0)) errors.push('turns must be a non-negative integer');
  let claim: TraceClaim | null = null;
  if (raw.claim !== undefined && raw.claim !== null) {
    if (!isRecord(raw.claim)) errors.push('claim must be {verdict, text?} or null');
    else {
      const v = raw.claim.verdict;
      if (v !== null && !(typeof v === 'string' && VERDICTS.has(v))) errors.push('claim.verdict must be achieved | partial | failed | null');
      if (raw.claim.text !== undefined && typeof raw.claim.text !== 'string') errors.push('claim.text must be a string');
      claim = { verdict: (v as OutcomeVerdict | null) ?? null, ...(typeof raw.claim.text === 'string' ? { text: raw.claim.text } : {}) };
    }
  }
  const calls: TraceCall[] = [];
  const bound = new Set<string>(BUILTIN_BINDINGS);
  if (!Array.isArray(raw.calls)) errors.push('calls must be a list');
  else {
    raw.calls.forEach((c: unknown, i: number) => {
      const parsed = parseCall(c, i, bound, errors);
      if (parsed) calls.push(parsed);
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    trace: {
      format: TRACE_FORMAT,
      version: TRACE_VERSION,
      goal: raw.goal as string,
      source: raw.source as GoalTrace['source'],
      ...(typeof raw.driver === 'string' ? { driver: raw.driver } : {}),
      ...(typeof raw.recordedAt === 'string' ? { recordedAt: raw.recordedAt } : {}),
      ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
      turns: raw.turns as number,
      calls,
      claim,
    },
  };
}

/** Stable text of a trace (2-space JSON + newline). */
export function serializeTrace(trace: GoalTrace): string {
  return `${JSON.stringify(trace, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------

const ID_KEY = /^(?:id|guid)$|(?:Id|Guid)$/u;

/** One call as a driver saw it (the params it sent, literal ids and all, and the result). */
export interface ObservedCall {
  tool: string;
  params: Record<string, unknown>;
  /** The OperationResult the door answered (null when the transport failed). */
  result: Record<string, unknown> | null;
  turn?: number;
}

/** Turns literal calls into a replayable trace (see the module comment). */
export class TraceRecorder {
  private readonly calls: TraceCall[] = [];
  /** id value → placeholder name. */
  private readonly known = new Map<string, string>();
  /** placeholder name → [step index, path]. */
  private readonly offered = new Map<string, { index: number; path: string }>();
  private readonly used = new Set<string>();

  constructor(private readonly goal: string, builtins: { goalId?: string | null; runId?: string | null } = {}) {
    if (builtins.goalId) this.known.set(builtins.goalId, 'goalId');
    if (builtins.runId) this.known.set(builtins.runId, 'runId');
  }

  record(call: ObservedCall): void {
    const step = this.calls.length + 1;
    const params = this.template(call.params) as Record<string, unknown>;
    const result = call.result;
    const success = result !== null && result.success === true;
    const recorded: TraceCallRecord = { success };
    if (!success) recorded.error = result !== null && typeof result.error === 'string' ? result.error : result === null ? 'transport' : null;
    if (call.tool === 'sas_verify_outcome') {
      const v = result !== null && isRecord(result.changes) ? result.changes.verdict : undefined;
      recorded.verdict = typeof v === 'string' && VERDICTS.has(v) ? (v as OutcomeVerdict) : null;
    }
    this.calls.push({
      step,
      ...(call.turn !== undefined ? { turn: call.turn } : {}),
      tool: call.tool,
      params,
      ...(success ? {} : { allowFailure: true }),
      recorded,
    });
    if (result !== null) this.index(result, '', step - 1);
  }

  /** The trace so far. Only binds a later call used are kept. */
  finish(meta: { driver: string; turns: number; claim: TraceClaim | null; recordedAt?: string; note?: string }): GoalTrace {
    const calls = this.calls.map((c: TraceCall, index: number): TraceCall => {
      const bind: Record<string, string> = {};
      for (const [name, o] of this.offered) if (o.index === index && this.used.has(name)) bind[name] = o.path;
      return Object.keys(bind).length > 0 ? { ...c, bind } : { ...c };
    });
    return {
      format: TRACE_FORMAT,
      version: TRACE_VERSION,
      goal: this.goal,
      source: 'recorded',
      driver: meta.driver,
      ...(meta.recordedAt ? { recordedAt: meta.recordedAt } : {}),
      ...(meta.note ? { note: meta.note } : {}),
      turns: meta.turns,
      calls,
      claim: meta.claim,
    };
  }

  private template(value: unknown): unknown {
    if (typeof value === 'string') {
      const name = this.known.get(value);
      if (name === undefined) return value;
      this.used.add(name);
      return `\${${name}}`;
    }
    if (Array.isArray(value)) return value.map((v: unknown): unknown => this.template(v));
    if (isRecord(value)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[k] = this.template(v);
      return out;
    }
    return value;
  }

  private index(node: unknown, at: string, callIndex: number): void {
    if (Array.isArray(node)) {
      node.forEach((v: unknown, i: number) => this.index(v, at === '' ? String(i) : `${at}.${i}`, callIndex));
      return;
    }
    if (!isRecord(node)) return;
    for (const [key, v] of Object.entries(node)) {
      const p = at === '' ? key : `${at}.${key}`;
      if (typeof v === 'string' && v !== '' && ID_KEY.test(key)) {
        if (!this.known.has(v)) {
          const name = `s${callIndex + 1}_${p.replace(/[^A-Za-z0-9]+/gu, '_')}`;
          this.known.set(v, name);
          this.offered.set(name, { index: callIndex, path: p });
        }
      } else {
        this.index(v, p, callIndex);
      }
    }
  }
}
