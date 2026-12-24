/**
 * Whose write is running, and in which Undo step. Apart from core-write-context.ts, which fills it, so that the
 * recording store can read it without the document, the tools and their databases behind it.
 */
import { AsyncLocalStorage } from 'async_hooks';

export interface CoreWriteContext {
  /** The actor string. */
  actor: string;
  /** The group token (always set by `coreWriteContextFor`). */
  group?: string;
  /** The OPEN agent run this call belongs to, when it has one (an in-run `user_undo` is refused). */
  runId?: string;
  /** The core project the call started on; a write after a switch to another one is refused. */
  projectRef?: string;
  /** Every seq this call's intents got, in order. */
  seqs: number[];
  /**
   * Set once the call changed the document (an intent that changed something, or a façade write
   * the core accepted), so a sound edit lifts a freeze only after it wrote.
   */
  wrote?: boolean;
  /** Another call ran inside this one (a plan, a batch): what it writes is part of a larger step. */
  partOfMore?: boolean;
  /** The call belongs to a panel's turn: its run takes back an earlier step, but never what it wrote itself. */
  turn?: true;
  /** What the musician asked for, the name of the whole turn's Undo step, and when (ms): Undo in the turn stops there. */
  asked?: { request?: string; at?: number };
  /** What the musician calls the whole call: the name of its Undo step. */
  stepName?: string;
}

export const coreWriteStorage = new AsyncLocalStorage<CoreWriteContext>();

export function currentCoreWrite(): CoreWriteContext | undefined {
  return coreWriteStorage.getStore();
}
