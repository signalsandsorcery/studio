/**
 * S-636 (D-499 headless parity): the arrangement edit tools' store on a core project.
 *
 * The edit tools (tools/arrangement-edit-tools.ts) plan every edit with the contract's own functions against a
 * document and a catalog, then apply ONE op batch as one undoable step. On a legacy project the store is the music
 * DB's ArrangementWorkspace; here it is the core (ADR 0008 D2/D3): the document is `arrangement.getDoc` through the
 * engine connection's ONE arrangement client (D12 batch ids, core-arrangement-doc.ts), the catalog is the one the core
 * validates ops against (`coreSceneCatalog`, `arr_ops.rs` `catalog_of`), and a batch is `arrangement.applyOps
 * {source: 'edit', label}` whose reply is the workspace's own shape (`{seq, headSeq, applied, dropped}`).
 *
 *   - **Read-then-write.** The batch is sent with `baseSeq` = the head the plan was made on, so an edit that landed in
 *     between (the pane, another agent call, a phone) is refused `SEQ_MISMATCH` and nothing applies; the tool says
 *     `arrangement_changed` (retryable: read again, plan again). Never a stale plan merged over a newer document.
 *   - **An uncertain outcome** (a lost reply, a dropped link) is re-sent EXACTLY once (the same batch id): the core
 *     replays it if it committed, applies it once if not. Still unsure → `write_fate_unknown`. Never re-sent into
 *     another project.
 *   - **After a commit** the document is read again (the timeline the tool answers with is the core's); when that read
 *     fails the applied ops are applied locally with the contract (the core's rules, parity-tested).
 *   - **Playback follows the edit** (the legacy playback service replans live): while this arrangement plays, it is
 *     re-cued in place (`cueCoreArrangement`: the core re-plans at the new head and keeps its transport and loop).
 *   - **Undo state** is the core's `undoTop` (canUndo, undoLabel). The core reports no redo top, so canRedo and
 *     redoLabel are `null` (unknown) here: a core follow-up (`redoTop` on getDoc and the mutation replies).
 */

import { AsyncLocalStorage } from 'async_hooks';
import { applyOps as applyContractOps, type ArrangementDoc, type Op, type SceneCatalog } from '@signalsandsorcery/arranger-contract';

import type { OperationResult } from '../../shared/types/tool-registry.types';
import type { ArrangementDocClient, ArrangementStepResult } from '../../audio-engine/arrangement-doc-client';
import type { ArrangementUndoTop } from '../../audio-engine/arrangement-doc-rpc';
import { mkRemediation } from './next-steps-engine';
import { activeCoreDocument } from './core-document-runtime';
import { CORE_ARRANGEMENT_ABSENCE_WORDS, coreArrangementClient, readCoreArrangement, type CoreArrangementAbsence } from './core-arrangement-doc';
import type { WorkspaceResult } from './arranger/arrangement-workspace';

/** What Undo / Redo would do. `canRedo` / `redoLabel` are null where the store cannot know (the core). */
export interface ArrangementUndoView {
  canUndo: boolean;
  canRedo: boolean | null;
  undoLabel: string | null;
  redoLabel: string | null;
}

export type ArrangementStoreApply = { ok: true; result: WorkspaceResult } | { ok: false; refused: OperationResult };

/** The arrangement edit tools' backend: the project's ONE arrangement, its catalog, one batch per edit. */
export interface ArrangementEditStore {
  readonly kind: 'legacy' | 'core';
  /** The arrangement as the store holds it now (after an apply: the document after it). */
  load(): ArrangementDoc | null;
  catalog(): SceneCatalog;
  undoState(): ArrangementUndoView;
  /** One op batch, one undoable step labelled `label`. */
  apply(action: string, ops: readonly Op[], label: string): Promise<ArrangementStoreApply>;
  /** The placed treatments the engine plays; null: not known now (the engine did not answer). Absent: every one. */
  playableTreatments?(): Promise<readonly string[] | null>;
}

export type CoreStoreOpen =
  | { ok: true; store: ArrangementEditStore; projectId: string; arrangementId: string }
  | { ok: false; absence: CoreArrangementAbsence | 'not-loaded'; result: OperationResult };

function refusal(action: string, message: string, error: string, category: 'no_project_bound' | 'unsupported_value' | 'engine_unreachable', retryable: boolean, changes?: Record<string, unknown>): OperationResult {
  return {
    success: false,
    action,
    message,
    error,
    remediation: mkRemediation(category, {
      reason: message,
      retryable,
      ...(error === 'arrangement_changed' ? { cli: 'sas run arrangement_get', mcp: { tool: 'arrangement_get', args: {} } } : {}),
    }),
    ...(changes ? { changes } : {}),
  };
}

/** The re-cue a playing arrangement needs after an edit (best effort: the edit stands whatever it answers). */
export type CoreEditFollow = 'not-playing' | 'recued' | 'failed' | 'unknown';

let followOverride: ((arrangementId: string) => Promise<CoreEditFollow>) | null = null;

/** Test seam: the playback follow (null: the core transport's). */
export function _setCoreEditFollowForTests(next: ((arrangementId: string) => Promise<CoreEditFollow>) | null): void {
  followOverride = next;
}

/** While `arrangementId` plays, re-cue it in place so it plays the new head (transport and loop kept). */
export async function followCoreArrangementEdit(arrangementId: string): Promise<CoreEditFollow> {
  if (followOverride) return followOverride(arrangementId);
  try {
    const { coreArrangementState, cueCoreArrangement } = await import('./core-arrangement-transport');
    const s = await coreArrangementState();
    if (!s.ok) return 'unknown';
    if (!s.data.playing || s.data.arrangementId !== arrangementId) return 'not-playing';
    const c = await cueCoreArrangement(arrangementId);
    if (!c.ok) console.warn(`[CoreArrangementStore] the playing arrangement was not re-cued after an edit: ${c.errorCode}: ${c.error}`);
    return c.ok ? 'recued' : 'failed';
  } catch (err) {
    console.warn(`[CoreArrangementStore] re-cue after an edit failed: ${err instanceof Error ? err.message : String(err)}`);
    return 'unknown';
  }
}

class CoreArrangementStore implements ArrangementEditStore {
  readonly kind = 'core' as const;
  private undoTop: ArrangementUndoTop | null;

  constructor(
    private readonly client: ArrangementDocClient,
    private readonly projectStateId: string,
    readonly arrangementId: string,
    private doc: ArrangementDoc,
    private seq: number,
    private readonly cat: SceneCatalog,
    undoTop: ArrangementUndoTop | null
  ) {
    this.undoTop = undoTop;
  }

  load(): ArrangementDoc | null {
    return this.doc;
  }

  catalog(): SceneCatalog {
    return this.cat;
  }

  undoState(): ArrangementUndoView {
    const top = this.undoTop;
    return { canUndo: top !== null, canRedo: null, undoLabel: top?.label ?? null, redoLabel: null };
  }

  async playableTreatments(): Promise<readonly string[] | null> {
    const { coreArrangementState } = await import('./core-arrangement-transport');
    const s = await coreArrangementState();
    return s.ok ? s.data.treatments : null;
  }

  private stillOpen(): boolean {
    return activeCoreDocument()?.state.id === this.projectStateId;
  }

  async apply(action: string, ops: readonly Op[], label: string): Promise<ArrangementStoreApply> {
    const id = this.arrangementId;
    const unsure = 'The arrangement edit may or may not have applied; read the arrangement (arrangement_get) before trying again.';
    if (!this.stillOpen()) {
      return { ok: false, refused: refusal(action, 'The project changed before the edit was sent; nothing was applied.', 'PROJECT_CHANGED_WHILE_WAITING', 'no_project_bound', false) };
    }
    let r: ArrangementStepResult = await this.client.applyOps(id, ops, { source: 'edit', label, baseSeq: this.seq });
    const maybeApplied = (x: ArrangementStepResult): boolean => !x.ok && x.resend !== undefined && (x.fate !== undefined || x.stillWorking === true);
    if (maybeApplied(r)) {
      // Never re-sent into another project (a copy or a Save As shares the arrangement id and head).
      if (!this.stillOpen()) return { ok: false, refused: refusal(action, unsure, 'write_fate_unknown', 'engine_unreachable', false) };
      // mgmt B1: the plan was made on `this.seq`: the re-send stays on it. A SEQ_MISMATCH then means the first send
      // never committed (the core matches the batch id before the CAS) and another edit moved the head: nothing applied.
      r = await this.client.retry(r, { rebase: false });
    }
    if (!this.stillOpen()) {
      if (r.ok) {
        // It applied, to the project that was open when it was sent; that one is no longer open.
        return {
          ok: false,
          refused: refusal(
            action,
            'The edit was applied to the project that was open when it was sent, but another project is open now; nothing was applied to this one.',
            'PROJECT_CHANGED_WHILE_WAITING',
            'no_project_bound',
            false,
            { arrangementId: id, appliedToPreviousProject: true }
          ),
        };
      }
      return maybeApplied(r)
        ? { ok: false, refused: refusal(action, `${unsure} The project changed while it ran.`, 'write_fate_unknown', 'engine_unreachable', false) }
        : { ok: false, refused: refusal(action, 'The project changed while the edit ran; nothing was applied.', 'PROJECT_CHANGED_WHILE_WAITING', 'no_project_bound', false) };
    }
    if (!r.ok || !r.data) {
      if (r.fate !== undefined && r.fate.kind !== 'not_applied') return { ok: false, refused: refusal(action, unsure, 'write_fate_unknown', 'engine_unreachable', false) };
      if (r.stillWorking === true) return { ok: false, refused: refusal(action, unsure, 'write_fate_unknown', 'engine_unreachable', false) };
      if (r.fate?.kind === 'not_applied') {
        return { ok: false, refused: refusal(action, 'The core did not answer in time; nothing was applied. Retry.', 'engine_error', 'engine_unreachable', true, { arrangementId: id, coreErrorCode: r.errorCode ?? null }) };
      }
      if (r.errorCode === 'SEQ_MISMATCH') {
        const what = r.seqMismatch?.reason === 'catalog' ? "The project's scenes or tracks changed" : 'The arrangement changed (another edit landed)';
        return {
          ok: false,
          refused: refusal(action, `${what} while this edit was planned; nothing was applied. Read it again (arrangement_get) and retry.`, 'arrangement_changed', 'unsupported_value', true, {
            arrangementId: id,
            coreErrorCode: r.errorCode ?? null,
          }),
        };
      }
      return {
        ok: false,
        refused: refusal(action, r.error ?? 'The core refused the arrangement edit.', 'engine_error', 'engine_unreachable', r.retryable === true, { arrangementId: id, coreErrorCode: r.errorCode ?? null }),
      };
    }
    const reply = r.data;
    const applied = reply.applied ?? [];
    // The document after the step, from the core; the contract's own apply when that read fails.
    const read = await this.client.getDoc(id);
    if (read.ok && read.data?.doc) {
      this.doc = read.data.doc;
      this.seq = read.data.seq;
    } else {
      this.doc = applyContractOps(this.doc, applied, { catalog: this.cat }).doc ?? this.doc;
      this.seq = r.replayed ? reply.currentHeadSeq ?? reply.headSeq : reply.headSeq;
    }
    this.undoTop = this.client.knownUndoTop(id) ?? null;
    if (applied.length > 0) await followCoreArrangementEdit(id);
    return { ok: true, result: { arrangementId: id, doc: this.doc, applied, dropped: reply.dropped ?? [], seq: reply.seq } };
  }
}

let lastEdit: Promise<unknown> = Promise.resolve();
const editing = new AsyncLocalStorage<true>();
/**
 * Edits of the arrangement, by hand and by tool, one after the other: each is planned on the arrangement the one before
 * it left. Without this an edit made while an earlier one still waits for a busy disk is planned on the old
 * arrangement, and refused. An edit made as a part of another one runs at once.
 */
export function arrangementEditInTurn<T>(edit: () => Promise<T>): Promise<T> {
  if (editing.getStore()) return edit();
  const next = lastEdit.then(() => editing.run(true, edit));
  lastEdit = next.catch(() => undefined);
  return next;
}

/** The open core project's arrangement as an edit store, or why there is none (in the edit tools' words). */
export async function openCoreArrangementStore(action: string): Promise<CoreStoreOpen> {
  const active = activeCoreDocument();
  if (!active) {
    return { ok: false, absence: 'not-loaded', result: refusal(action, 'The project document is not loaded yet.', 'project_not_loaded', 'no_project_bound', true) };
  }
  const read = await readCoreArrangement();
  if (!read.ok) {
    const absence = read.absence;
    if (absence === 'no-project') return { ok: false, absence, result: refusal(action, CORE_ARRANGEMENT_ABSENCE_WORDS['no-project'], 'project_not_loaded', 'no_project_bound', true) };
    if (absence === 'unreadable') return { ok: false, absence, result: refusal(action, read.error, 'engine_error', 'engine_unreachable', true, { coreErrorCode: read.errorCode }) };
    return { ok: false, absence, result: refusal(action, CORE_ARRANGEMENT_ABSENCE_WORDS[absence], 'no_arrangement', 'unsupported_value', false) };
  }
  const d = read.data;
  const client = await coreArrangementClient();
  return {
    ok: true,
    store: new CoreArrangementStore(client, active.state.id, d.arrangementId, d.doc, d.seq, d.catalog, d.undoTop),
    projectId: active.state.id,
    arrangementId: d.arrangementId,
  };
}
