/**
 * The edits an open set aside because a file they name was missing (`project.setAside.list`), and bringing them back
 * once it is there again (`project.setAside.restore`). Only ever on a request: an open never does it by itself. The
 * engine decides which can come back (newer work on the same thing always wins) and runs them as one step for Undo.
 * This file holds the shapes and the words.
 */
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { SetAsideEdit, SetAsideList, SetAsideRestored } from '../../shared/types/set-aside';
import { coreWriteFailure, type CoreWriteResult } from './core-intents';
import { nameOfCommand } from './core-step-labels';

const WHY: Readonly<Record<string, string>> = {
  missingFile: 'Its sound file is still missing. Import the same file again, then look here again.',
  changedSince: 'You changed the same thing later, and the newer work stays.',
  alreadyBack: 'It is back already.',
  undone: 'It was undone before it was set aside.',
  gone: 'What it changed is not in the project any more, or is still set aside itself.',
  noChange: 'The project is like this already.',
  notAnEdit: 'It was an Undo, a Redo or the engine\'s own bookkeeping: there is nothing to bring back.',
  unsupported: 'This kind of change cannot be brought back yet.',
  unreadable: 'Its data cannot be read.',
  refused: 'It does not fit the project as it is now.',
  notAside: 'It is not set aside.',
};

/** Why an edit stays aside, as a sentence. A word this app does not know yet still gets one. */
export const whyItStays = (why: string): string => WHY[why] ?? `It cannot come back (${why}).`;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const numbers = (v: unknown): v is number[] => Array.isArray(v) && v.every(isCount);

/** An answer in another shape than the engine's contract: never read as "nothing is aside". */
const odd = (method: string, field: string): { ok: false; errorCode: string; error: string; retryable: false } =>
  ({ ok: false, errorCode: 'REPLY_SHAPE', error: `${method}: the core's reply has an unexpected shape (${field})`, retryable: false });

function editOf(v: unknown): SetAsideEdit | null {
  if (!isRecord(v) || !isCount(v.seq) || typeof v.command !== 'string' || typeof v.canRestore !== 'boolean') return null;
  const why = v.canRestore ? null : typeof v.why === 'string' ? v.why : 'refused';
  return {
    seq: v.seq,
    at: isCount(v.at) ? v.at : 0,
    what: nameOfCommand(v.command),
    canRestore: v.canRestore,
    ...(why !== null ? { why, reason: whyItStays(why) } : {}),
    needs: numbers(v.needs) ? v.needs : [],
  };
}

export function parseSetAsideList(r: BridgeResult<unknown>): CoreWriteResult<SetAsideList> {
  const method = 'project.setAside.list';
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || !Array.isArray(d.files)) return odd(method, 'files');
  const sets: SetAsideList['sets'] = [];
  for (const f of d.files as unknown[]) {
    if (!isRecord(f) || typeof f.saved !== 'string' || !Array.isArray(f.edits)) return odd(method, 'files');
    const edits = f.edits.map(editOf);
    if (edits.includes(null)) return odd(method, 'edits');
    sets.push({ saved: f.saved, edits: edits as SetAsideEdit[], forgotten: isCount(f.forgotten) ? f.forgotten : 0 });
  }
  return {
    ok: true,
    data: {
      sets,
      unread: Array.isArray(d.unread) ? d.unread.length : 0,
      writable: d.writable !== false,
      restorable: sets.reduce((n, s) => n + s.edits.filter((e) => e.canRestore).length, 0),
    },
  };
}

/** `seq`: the one new step in the project's history, null when nothing came back. */
export function parseSetAsideRestore(r: BridgeResult<unknown>): CoreWriteResult<SetAsideRestored & { seq: number | null; openEpoch?: string }> {
  const method = 'project.setAside.restore';
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || !numbers(d.restored)) return odd(method, 'restored');
  if (d.seq !== null && !isCount(d.seq)) return odd(method, 'seq');
  const kept = (Array.isArray(d.kept) ? d.kept : []).filter(isRecord).filter((k) => isCount(k.seq)).map((k) => {
    const why = typeof k.why === 'string' ? k.why : 'refused';
    return { seq: k.seq as number, why, reason: whyItStays(why) };
  });
  return { ok: true, data: { restored: d.restored, kept, seq: d.seq, ...(typeof d.openEpoch === 'string' ? { openEpoch: d.openEpoch } : {}) } };
}

const edits = (n: number): string => (n === 1 ? '1 edit' : `${n} edits`);

/** What the musician reads after a press. */
export function broughtBackText({ restored, kept }: SetAsideRestored): string {
  const reasons = [...new Set(kept.map((k) => k.reason))];
  const stays = kept.length === 0 ? '' : `${edits(kept.length)} ${kept.length === 1 ? 'stays' : 'stay'} set aside. ${reasons.length === 1 ? reasons[0] : 'The list says why.'}`;
  if (restored.length === 0) return `Nothing was brought back. ${stays}`.trim();
  return `Brought back ${edits(restored.length)}. One Undo takes ${restored.length === 1 ? 'it' : 'them'} out again. ${stays}`.trim();
}
