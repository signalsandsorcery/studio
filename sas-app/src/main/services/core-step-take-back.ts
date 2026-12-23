/**
 * Taking back the step that made a track, instead of deleting the track again.
 *
 * A page action that makes a track and then cannot fill it (a recorded take the engine refuses) removes the track.
 * As a delete, that would leave a step in the Undo list that changes nothing. When the newest step is that page
 * action's own and holds nothing but this track, the step itself is undone. The engine is told which history was read
 * (its seq and its open), and not to offer the step to Redo: an edit that lands in between refuses the undo, and the caller deletes the track.
 */
import { isPageUndoStep } from '../../shared/utils/page-undo-step';
import { coreIntentClient } from './core-intents';
import { currentCoreWrite, stepCore } from './core-write-context';

/** A step of more writes than this is not one new track and its settings. */
const WRITES_MAX = 32;

/** Undo the step that made this track, if that is all it did; null when it is not, and nothing was changed. */
export async function takeBackNewTrack(trackId: string): Promise<{ seq: number; caughtUp: boolean } | null> {
  const group = currentCoreWrite()?.group;
  if (!isPageUndoStep(group)) return null;
  const client = coreIntentClient();
  const history = await client.history(1);
  if (!history.ok || history.data.openEpoch === undefined) return null;
  const seqs = history.data.undo[0]?.seqs;
  if (!seqs || seqs.length === 0 || seqs.length > WRITES_MAX) return null;

  const first = Math.min(...seqs);
  const log = await client.log(first, Math.max(...seqs) - first + 1);
  if (!log.ok) return null;
  const writes = log.data.entries.filter((e) => seqs.includes(e.seq));
  const track = `track:${trackId}`;
  const onlyThisTrack = writes.length === seqs.length
    && writes.every((e) => e.group === group && e.scope.length > 0 && e.scope.every((key) => key === track || key.startsWith(`${track}:`)));
  if (!onlyThisTrack || !writes.some((e) => e.command === 'track.insert')) return null;

  const undone = await stepCore(true, { seq: history.data.seq, openEpoch: history.data.openEpoch, redo: false });
  return undone.ok ? { seq: undone.data.seq, caughtUp: undone.data.caughtUp } : null;
}
