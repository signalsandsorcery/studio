/**
 * RunRecorder v0 — runs as spans of the intent log (chat-to-DAW M0, S-392; "Run ⊂ Goal").
 *
 * A run is the span of the intent log between `start()` and `end()`, bound to at most one goal. The goal ledger is a
 * separate slice: `goalId` is an opaque optional string here. While a run is open the recorder writes, under
 * `<root>/<runId>/`:
 * - `metadata.json`: id, goal, label, who started it, project, start / end, status (rewritten on end);
 * - `before.json` / `after.json`: a structural summary of the project when the run started / ended;
 * - `timeline.jsonl`: one JSON line per intent that reached a terminal status and per domain event, in arrival order,
 *   each tagged `attributed` when its actor named this run (`X-SAS-Run-Id` / `actor.runId`).
 *
 * `<root>` is `SAS_RUNS_DIR`, else `~/.signals-and-sorcery/runs` (jest points `SAS_RUNS_DIR` at a temp dir; tests pass
 * their own root). Retention is structural: at most {@link RUNS_MAX_RETAINED} closed runs are kept; the oldest go
 * first, and an open run is never removed. Recording never breaks a tool call: I/O errors are logged and dropped.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { agentRecordsDirUnder } from '../../shared/paths';
import type { Actor } from '../../shared/types/actor';
import type { DomainEvent } from '../../shared/types/domain-events';
import { IntentLog, type IntentRecord } from './intent-log';
import { DomainEventBus } from './domain-event-bus';
import { EventStream } from './event-stream';
import { ConsentLedger } from './consent-ledger';
import { registerPinnedCheckpointProvider } from './checkpoint-pins';

/** Closed runs kept on disk (count cap; a structural bound, not taste). */
export const RUNS_MAX_RETAINED = 50;
/** A timeline line longer than this is replaced by a truncation marker (storage bound). */
export const RUN_TIMELINE_LINE_MAX_BYTES = 32 * 1024;
const DEFAULT_TIMELINE_LIMIT = 200;
const MAX_TIMELINE_LIMIT = 1000;

export type RunStatus = 'open' | 'completed' | 'failed' | 'aborted' | 'interrupted';
export type RunEndStatus = Exclude<RunStatus, 'open' | 'interrupted'>;
export const RUN_END_STATUSES: readonly RunEndStatus[] = ['completed', 'failed', 'aborted'];

export interface RunMetadata {
  version: 1;
  runId: string;
  goalId: string | null;
  label: string | null;
  projectId: string | null;
  startedBy: Actor;
  startedAt: string;
  endedAt: string | null;
  endedBy: Actor | null;
  status: RunStatus;
  note: string | null;
  /** The event-stream position when the run opened (`<streamId>:<seq>`), for SSE replay. */
  streamPositionAtStart: string;
  /** Lines written to timeline.jsonl. */
  timelineLines: number;
  /** Checkpoints (`checkpoints.id`) this run pins: exempt from the history TTL prune while the run is retained. */
  pinnedCheckpointIds?: string[];
}

/** A structural summary of the project at a point in time (no audio, no taste). */
export type RunSummary = Record<string, unknown>;
export type RunSummaryProvider = (projectId: string | null) => RunSummary | Promise<RunSummary>;

export type TimelineLine =
  | { kind: 'run'; at: string; phase: 'started' | 'ended'; runId: string; status: RunStatus; actor: Actor }
  | { kind: 'intent'; at: string; attributed: boolean; intent: IntentRecord }
  | { kind: 'event'; at: string; attributed: boolean; event: DomainEvent }
  | { kind: 'truncated'; at: string; of: 'intent' | 'event'; bytes: number; ref: string };

export function defaultRunsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SAS_RUNS_DIR;
  if (override && override.trim() !== '') return override;
  return path.join(agentRecordsDirUnder(os.homedir()), 'runs');
}

const RUN_ID_RE = /^run_[A-Za-z0-9-]{1,64}$/;

export function isValidRunId(runId: string): boolean {
  return RUN_ID_RE.test(runId);
}

interface OpenRun {
  meta: RunMetadata;
  dir: string;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return DEFAULT_TIMELINE_LIMIT;
  return Math.min(Math.floor(limit), MAX_TIMELINE_LIMIT);
}

/** The minimal summary every run gets (the app wires a richer DB-backed one at boot). */
export function baseRunSummary(projectId: string | null): RunSummary {
  const stream = EventStream.getInstance();
  return {
    capturedAt: new Date().toISOString(),
    projectId,
    streamPosition: stream.frameId(stream.currentSeq()),
    intentLogDurable: IntentLog.getInstance().isDurable(),
  };
}

export class RunRecorder {
  private static instance: RunRecorder | null = null;
  private readonly rootOverride: string | undefined;
  private readonly open = new Map<string, OpenRun>();
  /** S-731: the runs whose `end()` is finalising them (a second call gets the same answer). */
  private readonly ending = new Map<string, Promise<RunMetadata>>();
  private summaryProvider: RunSummaryProvider = baseRunSummary;
  private unsubscribeBus: (() => void) | null = null;
  private unsubscribeIntents: (() => void) | null = null;

  constructor(opts: { rootDir?: string } = {}) {
    this.rootOverride = opts.rootDir;
  }

  static getInstance(): RunRecorder {
    if (!RunRecorder.instance) RunRecorder.instance = new RunRecorder();
    return RunRecorder.instance;
  }

  /** Test seam: a fresh recorder writing under `rootDir`. Detaches the previous one. */
  static resetForTests(opts: { rootDir?: string } = {}): RunRecorder {
    RunRecorder.instance?.detach();
    RunRecorder.instance = new RunRecorder(opts);
    return RunRecorder.instance;
  }

  rootDir(): string {
    return this.rootOverride ?? defaultRunsRoot();
  }

  setSummaryProvider(provider: RunSummaryProvider): void {
    this.summaryProvider = provider;
  }

  isOpen(runId: string): boolean {
    return this.open.has(runId);
  }

  openRunIds(): string[] {
    return [...this.open.keys()];
  }

  /** Open a run: directory, metadata, the `before` summary, and live recording. */
  async start(input: { goalId?: string | null; label?: string | null; actor: Actor; projectId: string | null }): Promise<RunMetadata> {
    const runId = `run_${crypto.randomUUID()}`;
    const dir = path.join(this.rootDir(), runId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stream = EventStream.getInstance();
    const meta: RunMetadata = {
      version: 1,
      runId,
      goalId: input.goalId ?? null,
      label: input.label ?? null,
      projectId: input.projectId,
      startedBy: input.actor,
      startedAt: new Date().toISOString(),
      endedAt: null,
      endedBy: null,
      status: 'open',
      note: null,
      streamPositionAtStart: stream.frameId(stream.currentSeq()),
      timelineLines: 0,
    };
    const run: OpenRun = { meta, dir };
    this.writeJson(path.join(dir, 'before.json'), await this.summarize(input.projectId));
    this.open.set(runId, run);
    this.attach();
    this.append(run, { kind: 'run', at: meta.startedAt, phase: 'started', runId, status: 'open', actor: input.actor });
    this.writeJson(path.join(dir, 'metadata.json'), meta);
    this.prune();
    return { ...meta };
  }

  /** Close a run: the `after` summary, final metadata; its run-scoped consent grants end with it. */
  async end(input: { runId: string; status?: RunEndStatus; note?: string | null; actor: Actor }): Promise<RunMetadata | null> {
    // S-731 (#74 MERGE NIT 2): an end already finalising this run is the answer (the flush below awaits, so a second
    // call could otherwise pass the `open` check too and finalise the run twice).
    const ending = this.ending.get(input.runId);
    if (ending) return ending;
    const run = this.open.get(input.runId);
    if (!run) return null;
    const done = this.finish(run, input).finally(() => this.ending.delete(input.runId));
    this.ending.set(input.runId, done);
    return done;
  }

  private async finish(run: OpenRun, input: { runId: string; status?: RunEndStatus; note?: string | null; actor: Actor }): Promise<RunMetadata> {
    // S-731 (#74 AMEND 1): a core song's intents reach observers when its log answers: send what is queued first, so
    // the run's timeline holds them before it ends (bounded; never throws).
    await IntentLog.getInstance().flushSink();
    this.open.delete(input.runId);
    if (this.open.size === 0) this.detach();
    const status: RunEndStatus = input.status ?? 'completed';
    run.meta.status = status;
    run.meta.endedAt = new Date().toISOString();
    run.meta.endedBy = input.actor;
    run.meta.note = input.note ?? null;
    this.append(run, { kind: 'run', at: run.meta.endedAt, phase: 'ended', runId: input.runId, status, actor: input.actor });
    this.writeJson(path.join(run.dir, 'after.json'), await this.summarize(run.meta.projectId));
    this.writeJson(path.join(run.dir, 'metadata.json'), run.meta);
    ConsentLedger.getInstance().clearRunGrants(input.runId);
    return { ...run.meta };
  }

  /**
   * Pin a checkpoint to an open run (its run checkpoint, or one it must keep): the history prune skips it while the
   * run's record is retained. Returns false for a run that is not open.
   */
  pinCheckpoint(runId: string, checkpointId: string): boolean {
    const run = this.open.get(runId);
    if (!run || checkpointId.trim() === '') return false;
    const pins = new Set(run.meta.pinnedCheckpointIds ?? []);
    pins.add(checkpointId);
    run.meta.pinnedCheckpointIds = [...pins].sort();
    this.writeJson(path.join(run.dir, 'metadata.json'), run.meta);
    return true;
  }

  /** Every checkpoint pinned by a retained run of this project (the `'runs'` pinned-checkpoint provider). */
  pinnedCheckpointIdsFor(projectId: string): string[] {
    const pins = new Set<string>();
    for (const meta of this.scan()) {
      if (meta.projectId !== projectId) continue;
      for (const id of meta.pinnedCheckpointIds ?? []) pins.add(id);
    }
    return [...pins].sort();
  }

  /** One run's metadata (open runs from memory; closed ones from disk; an orphaned "open" one reads `interrupted`). */
  get(runId: string): RunMetadata | null {
    if (!isValidRunId(runId)) return null;
    const live = this.open.get(runId);
    if (live) return { ...live.meta };
    return this.readMetadata(path.join(this.rootDir(), runId));
  }

  /** Runs on disk, newest first. */
  list(limit?: number): RunMetadata[] {
    const all = this.scan().sort((a: RunMetadata, b: RunMetadata) => b.startedAt.localeCompare(a.startedAt));
    return all.slice(0, clampLimit(limit));
  }

  /** Timeline lines after line index `since` (0-based count already seen). */
  timeline(runId: string, opts: { since?: number; limit?: number } = {}): { lines: unknown[]; next: number; total: number } | null {
    if (!isValidRunId(runId)) return null;
    const file = path.join(this.rootDir(), runId, 'timeline.jsonl');
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return this.get(runId) ? { lines: [], next: 0, total: 0 } : null;
    }
    const raw = text.split('\n').filter((l: string) => l.trim() !== '');
    const since = opts.since !== undefined && Number.isFinite(opts.since) && opts.since > 0 ? Math.floor(opts.since) : 0;
    const slice = raw.slice(since, since + clampLimit(opts.limit));
    const lines = slice.map((l: string): unknown => {
      try {
        return JSON.parse(l) as unknown;
      } catch {
        return { kind: 'unparseable' };
      }
    });
    return { lines, next: since + slice.length, total: raw.length };
  }

  // ---------------------------------------------------------------------------

  private attach(): void {
    if (!this.unsubscribeBus) {
      this.unsubscribeBus = DomainEventBus.getInstance().subscribeAll((event: DomainEvent) => this.onEvent(event));
    }
    if (!this.unsubscribeIntents) {
      this.unsubscribeIntents = IntentLog.getInstance().observe((intent: IntentRecord) => this.onIntent(intent));
    }
  }

  private detach(): void {
    this.unsubscribeBus?.();
    this.unsubscribeBus = null;
    this.unsubscribeIntents?.();
    this.unsubscribeIntents = null;
  }

  private onEvent(event: DomainEvent): void {
    for (const run of this.open.values()) {
      this.append(run, {
        kind: 'event',
        at: new Date().toISOString(),
        attributed: event.actor?.runId === run.meta.runId,
        event,
      });
    }
  }

  private onIntent(intent: IntentRecord): void {
    for (const run of this.open.values()) {
      this.append(run, {
        kind: 'intent',
        at: intent.endedAt ?? intent.startedAt,
        attributed: intent.actor.runId === run.meta.runId,
        intent,
      });
    }
  }

  private append(run: OpenRun, line: TimelineLine): void {
    try {
      let json = JSON.stringify(line);
      const bytes = Buffer.byteLength(json, 'utf8');
      if (bytes > RUN_TIMELINE_LINE_MAX_BYTES && (line.kind === 'intent' || line.kind === 'event')) {
        const ref = line.kind === 'intent' ? line.intent.intentId : `${line.event.type}#${line.event.seq ?? '?'}`;
        json = JSON.stringify({ kind: 'truncated', at: line.at, of: line.kind, bytes, ref });
      }
      fs.appendFileSync(path.join(run.dir, 'timeline.jsonl'), `${json}\n`, { mode: 0o600 });
      run.meta.timelineLines += 1;
    } catch (err: unknown) {
      console.warn('[RunRecorder] timeline append failed:', err instanceof Error ? err.message : String(err));
    }
  }

  private async summarize(projectId: string | null): Promise<RunSummary> {
    try {
      return await this.summaryProvider(projectId);
    } catch (err: unknown) {
      return { ...baseRunSummary(projectId), summaryError: err instanceof Error ? err.message : String(err) };
    }
  }

  private writeJson(file: string, data: unknown): void {
    try {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err: unknown) {
      console.warn('[RunRecorder] write failed:', err instanceof Error ? err.message : String(err));
    }
  }

  private readMetadata(dir: string): RunMetadata | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8')) as RunMetadata;
      if (typeof parsed !== 'object' || parsed === null || typeof parsed.runId !== 'string') return null;
      if (parsed.status === 'open' && !this.open.has(parsed.runId)) return { ...parsed, status: 'interrupted' };
      return parsed;
    } catch {
      return null;
    }
  }

  private scan(): RunMetadata[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.rootDir(), { withFileTypes: true });
    } catch {
      return [];
    }
    const out: RunMetadata[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidRunId(entry.name)) continue;
      const live = this.open.get(entry.name);
      const meta = live ? { ...live.meta } : this.readMetadata(path.join(this.rootDir(), entry.name));
      if (meta) out.push(meta);
    }
    return out;
  }

  /** Retention: keep the newest {@link RUNS_MAX_RETAINED} closed runs; never touch an open one. */
  private prune(): void {
    const closed = this.scan()
      .filter((m: RunMetadata) => !this.open.has(m.runId))
      .sort((a: RunMetadata, b: RunMetadata) => b.startedAt.localeCompare(a.startedAt));
    for (const meta of closed.slice(RUNS_MAX_RETAINED)) {
      if (!isValidRunId(meta.runId)) continue;
      try {
        fs.rmSync(path.join(this.rootDir(), meta.runId), { recursive: true, force: true });
      } catch (err: unknown) {
        console.warn('[RunRecorder] prune failed:', err instanceof Error ? err.message : String(err));
      }
    }
  }
}

// S-392 addendum: runs pin checkpoints through the prune seam (whichever RunRecorder instance is current).
registerPinnedCheckpointProvider('runs', (projectId: string): readonly string[] =>
  RunRecorder.getInstance().pinnedCheckpointIdsFor(projectId)
);
