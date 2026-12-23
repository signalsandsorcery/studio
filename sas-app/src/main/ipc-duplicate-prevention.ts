/**
 * The renderer's tool calls (`tools:execute`, `mcp:execute`): a second identical call that arrives while the first is
 * STILL RUNNING joins it and gets its answer (a double click, two panes asking at once). That is all this does.
 *
 * Nothing that has finished is ever answered again: the entry goes when its promise settles, in success or failure,
 * so a call made after an answer is a new request and runs. (Until 2026-12-22 a finished answer was replayed for five
 * seconds. Tempo 127, then 120, then 127 again left the document at 120 and reported success; a read answered a value
 * the document no longer held.)
 *
 * A running call is joined only by a caller that would get the same result by running:
 *   - a write joins an identical running write only while no OTHER write has started since it did (127 still
 *     running, 120 sent, 127 sent again: the last 127 is a new request and must be the one that lands);
 *   - a read joins an identical running read only while no write has started since it did (a read after a write
 *     answers what the write left);
 *   - the three creates keyed by name alone join for as long as the first is running, whatever else has started: two
 *     concurrent creates of one name make one track, scene or folder. A create after the first has finished runs.
 * Reads that depend on the open document without naming it are never joined at all (`isDocumentRead`).
 *
 * A caller that wants a finished answer again asks for it: the registry's explicit `idempotencyKey`.
 */

// These reads depend on the active document, which is absent from their IPC
// parameters. Even an in-flight response may belong to a different opening.
function isDocumentRead(method: string): boolean {
  return method === 'recording_sessions' || method === 'recording_tracks'
    || method === 'sas_history_list' || method === 'sas_inspect_history' || method === 'midi_read_notes';
}

/** Creates whose identity is their name: concurrent calls with one name are one request, whatever else they carry. */
const CREATES_BY_NAME: ReadonlySet<string> = new Set(['dsl_track_create', 'scene_create', 'dsl_folder_create']);

export interface ToolCallKind {
  /** The registry declares the tool read-only. Absent or false: a write (the safe reading of an unknown tool). */
  readOnly?: boolean;
}

interface RunningCall {
  promise: Promise<unknown>;
  /** The count of writes started when this call started (its own start included, for a write). */
  writesAtStart: number;
}

function nameOf(params: unknown): string | null {
  if (typeof params !== 'object' || params === null || !('name' in params)) return null;
  const name = params.name;
  return typeof name === 'string' && name !== '' ? name : null;
}

export class IPCDuplicatePrevention {
  private readonly running = new Map<string, RunningCall>();
  /** Writes started through this guard, ever: what "another write since" is measured against. */
  private writesStarted = 0;

  private createName(method: string, params: unknown): string | null {
    return CREATES_BY_NAME.has(method) ? nameOf(params) : null;
  }

  private keyOf(method: string, params: unknown): string {
    const name = this.createName(method, params);
    return name === null ? `${method}:${JSON.stringify(params ?? {})}` : `${method}:name=${name}`;
  }

  /** The running identical call this one may join, or null: the caller runs its own and reports it to `trackRequest`. */
  getDuplicatePromise(method: string, params: unknown): Promise<unknown> | null {
    if (isDocumentRead(method)) return null;
    const existing = this.running.get(this.keyOf(method, params));
    if (!existing) return null;
    if (this.createName(method, params) !== null) return existing.promise;
    // A write counted itself at its start; a read did not. Either way: no write has started since.
    return existing.writesAtStart === this.writesStarted ? existing.promise : null;
  }

  /** A call that runs: joinable until its promise settles, then gone. */
  trackRequest(method: string, params: unknown, promise: Promise<unknown>, kind: ToolCallKind = {}): void {
    if (isDocumentRead(method)) return;
    if (kind.readOnly !== true) this.writesStarted += 1;
    const key = this.keyOf(method, params);
    const entry: RunningCall = { promise, writesAtStart: this.writesStarted };
    this.running.set(key, entry);
    // A newer call may hold the key by the time this one settles.
    const settled = (): void => {
      if (this.running.get(key) === entry) this.running.delete(key);
    };
    void promise.then(settled, settled);
  }

  /** How many calls are running under the guard. */
  getStats(): { pending: number } {
    return { pending: this.running.size };
  }
}

// Singleton instance
export const ipcDuplicatePrevention = new IPCDuplicatePrevention();
