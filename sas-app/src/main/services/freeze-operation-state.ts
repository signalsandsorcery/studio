/**
 * S-255 (Steve, D-104) — ONE busy state for a whole freeze operation, owned by
 * the main process.
 *
 * "If you are freezing 3 tracks you can't press Play until it completes or
 * errors." The render lock only covers each track's RENDER: between tracks
 * (1&2, 2&3) Play went through, and the next track's FreezePlaybackGuard then
 * force-stopped it — in a loop. Now an operation is busy from before its first
 * track's playback stop until its last track completes or errors, never
 * released between items, and every Play path refuses up front with
 * FREEZE_IN_PROGRESS while one is open: `runDeckPlay` (the Play buttons,
 * deck_play / dsl_play / play_scene), the arrangement's play check (its Play,
 * space, arrangement_play), the loop-b queue, and the play tools' typed gate.
 *
 * Unfreeze never renders and keeps its own rule (S-164: plugin wakes wait for
 * the stop, the frozen sound keeps playing), so it opens no operation.
 *
 * Operations nest: Freeze ALL (renderer-driven, scene by scene) holds an outer
 * one across its scenes; each scene batch holds an inner one across its
 * tracks; a lone track freeze holds its own. Busy = any operation open.
 *
 * Release: `end()` in the owner's `finally` (completion, error, cancel). A
 * leaked operation ends itself: a main-owned one after FREEZE_OPERATION_MAX_MS;
 * a renderer-held one (Freeze ALL) after FREEZE_OPERATION_IDLE_MS with no
 * scene batch running inside it, or when its window goes away.
 */

import {
  FREEZE_IN_PROGRESS,
  IDLE_FREEZE_OPERATION,
  freezePlayRefusalMessage,
  type FreezeOperationProgress,
  type FreezeOperationSnapshot,
} from '../../shared/types/freeze-operation.types';

/** Safety cap for an operation the main process owns (its `finally` normally ends it). */
export const FREEZE_OPERATION_MAX_MS = 30 * 60_000;
/** A renderer-held operation with no scene batch inside it for this long has lost its owner. */
export const FREEZE_OPERATION_IDLE_MS = 2 * 60_000;

export const FREEZE_OPERATION_CHANNEL = 'freeze:operation';

export interface FreezeOperationHandle {
  readonly id: string;
  /** The next item starts (1-based progress: the first call makes it 1/total). */
  startItem(label: string): void;
  /** Idempotent. */
  end(): void;
}

export interface BeginFreezeOperationOptions {
  label: string;
  total: number;
  /** Nest inside this open operation (its progress advances by one). */
  parentId?: string | null;
  /** 'renderer' = held over IPC (Freeze ALL): the idle timeout applies. Default 'main'. */
  heldBy?: 'main' | 'renderer';
}

interface OpenOperation {
  id: string;
  label: string;
  total: number;
  current: number;
  item: string | null;
  parentId: string | null;
  children: number;
  heldBy: 'main' | 'renderer';
  timer: ReturnType<typeof setTimeout> | null;
}

export type FreezeOperationBroadcaster = (snapshot: FreezeOperationSnapshot) => void;

const open = new Map<string, OpenOperation>();
let seq = 0;
let broadcaster: FreezeOperationBroadcaster | null = null;

/** Best-effort renderer push of the busy state (every Play surface subscribes). */
function defaultBroadcaster(snapshot: FreezeOperationSnapshot): void {
  void (async (): Promise<void> => {
    try {
      const { BrowserWindow } = await import('electron');
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(FREEZE_OPERATION_CHANNEL, snapshot);
      }
    } catch {
      /* headless (tests, CI) — no window to tell */
    }
  })();
}

function emit(): void {
  const snapshot = getFreezeOperationSnapshot();
  try {
    (broadcaster ?? defaultBroadcaster)(snapshot);
  } catch (err: unknown) {
    console.warn('[FreezeOperation] broadcast failed (non-fatal):', err);
  }
}

function progressOf(op: OpenOperation): FreezeOperationProgress {
  return { label: op.label, current: op.current, total: op.total, item: op.item };
}

function clearTimer(op: OpenOperation): void {
  if (op.timer) clearTimeout(op.timer);
  op.timer = null;
}

function arm(op: OpenOperation, ms: number, why: string): void {
  clearTimer(op);
  op.timer = setTimeout((): void => {
    console.error(`[FreezeOperation] "${op.label}" released by its safety timeout (${why}) — its owner never ended it`);
    endFreezeOperation(op.id);
  }, ms);
  op.timer.unref?.();
}

/** A renderer-held operation counts down only while no scene batch runs inside it. */
function armIdle(op: OpenOperation): void {
  if (op.heldBy !== 'renderer') return;
  if (op.children > 0) clearTimer(op);
  else arm(op, FREEZE_OPERATION_IDLE_MS, `idle ${FREEZE_OPERATION_IDLE_MS} ms`);
}

/** Open a freeze operation: Play is refused from now until `end()`. */
export function beginFreezeOperation(opts: BeginFreezeOperationOptions): FreezeOperationHandle {
  const id = `freeze-op-${++seq}`;
  const parent = opts.parentId ? open.get(opts.parentId) : undefined;
  const op: OpenOperation = {
    id,
    label: opts.label,
    total: Math.max(0, Math.floor(opts.total)),
    current: 0,
    item: null,
    parentId: parent ? parent.id : null,
    children: 0,
    heldBy: opts.heldBy ?? 'main',
    timer: null,
  };
  open.set(id, op);
  if (parent) {
    parent.children += 1;
    parent.current += 1;
    parent.item = opts.label;
    armIdle(parent);
  }
  if (op.heldBy === 'renderer') armIdle(op);
  else arm(op, FREEZE_OPERATION_MAX_MS, `over ${FREEZE_OPERATION_MAX_MS} ms`);
  console.log(`[FreezeOperation] BEGIN ${id} "${op.label}" items=${op.total}${parent ? ` inside ${parent.id}` : ''} — Play blocked`);
  emit();
  return {
    id,
    startItem: (label: string): void => {
      const cur = open.get(id);
      if (!cur) return;
      cur.current += 1;
      cur.item = label;
      emit();
    },
    end: (): void => {
      endFreezeOperation(id);
    },
  };
}

/** End an operation by id (the owner's handle, or the renderer's `freeze:operation-end`). Idempotent. */
export function endFreezeOperation(id: string): boolean {
  const op = open.get(id);
  if (!op) return false;
  clearTimer(op);
  open.delete(id);
  const parent = op.parentId ? open.get(op.parentId) : undefined;
  if (parent) {
    parent.children = Math.max(0, parent.children - 1);
    armIdle(parent);
  }
  console.log(`[FreezeOperation] END ${id} "${op.label}"${open.size === 0 ? ' — Play allowed' : ` (${open.size} still open)`}`);
  emit();
  return true;
}

export function isFreezeOperationInProgress(): boolean {
  return open.size > 0;
}

/** The outermost open operation and the innermost one inside it (Freeze ALL → its scene batch). */
export function getFreezeOperationSnapshot(): FreezeOperationSnapshot {
  if (open.size === 0) return IDLE_FREEZE_OPERATION;
  const ops = [...open.values()];
  const root = ops.find((o: OpenOperation) => o.parentId === null || !open.has(o.parentId)) ?? ops[0];
  let inner = root;
  for (;;) {
    const kids = ops.filter((o: OpenOperation) => o.parentId === inner.id);
    if (kids.length === 0) break;
    inner = kids[kids.length - 1];
  }
  return { busy: true, progress: progressOf(inner), outer: inner === root ? null : progressOf(root) };
}

export interface FreezePlayRefusal {
  code: typeof FREEZE_IN_PROGRESS;
  message: string;
}

/** Null = Play may start; otherwise the typed refusal every Play path returns as is. */
export function freezePlayRefusal(): FreezePlayRefusal | null {
  if (open.size === 0) return null;
  return { code: FREEZE_IN_PROGRESS, message: freezePlayRefusalMessage(getFreezeOperationSnapshot()) };
}

/**
 * An operation opened only when the work first reaches the engine (cached or refused work
 * never flashes the busy state), ended by the caller's `finally`.
 */
export interface LazyFreezeOperation {
  begin(label: string, total: number): void;
  startItem(label: string): void;
  end(): void;
}

export function lazyFreezeOperation(parentId?: string | null): LazyFreezeOperation {
  let handle: FreezeOperationHandle | null = null;
  return {
    begin: (label: string, total: number): void => {
      if (!handle) handle = beginFreezeOperation({ label, total, parentId: parentId ?? null });
    },
    startItem: (label: string): void => handle?.startItem(label),
    end: (): void => handle?.end(),
  };
}

/** Tests: route broadcasts (null = the BrowserWindow push). */
export function setFreezeOperationBroadcaster(fn: FreezeOperationBroadcaster | null): void {
  broadcaster = fn;
}

/** Tests: drop every open operation (timers included) without broadcasting. */
export function resetFreezeOperationsForTests(): void {
  for (const op of open.values()) clearTimer(op);
  open.clear();
  seq = 0;
  broadcaster = null;
}
