/**
 * Undo and Redo by command see what the same caller asked for before them. A caller need not wait for one command
 * before it sends the next, and a command that reads first would still be on its way: Undo would then take back the
 * step before it, or find nothing, and the command would land afterwards.
 */
import type { Actor } from '../../shared/types/actor';

/** Longer than an edit takes. A command that runs on (a scene being made) is named, and nothing is undone. */
export const EARLIER_COMMANDS_BOUND_MS = 10_000;

const HISTORY_STEPS = new Set(['user_undo', 'user_redo']);
interface Running { name: string; done: Promise<void> }
const running = new Map<string, Set<Running>>();

/**
 * Run one command of `caller`. `held` answers an Undo or Redo whose caller still has a command running after the bound.
 * A command with nothing before it starts at once, in the same tick.
 */
export function inCallerOrder<T>(caller: Actor, name: string, run: () => Promise<T>, held: (earlier: string) => T): Promise<T> {
  const key = JSON.stringify([caller.participantId, caller.surface, caller.runId ?? null]);
  const mine = running.get(key) ?? new Set<Running>();
  running.set(key, mine);
  const before = HISTORY_STEPS.has(name) ? [...mine] : [];
  const work = before.length === 0 ? run() : settled(before).then((late) => (late === undefined ? run() : held(late.name)));
  const entry: Running = { name, done: work.then(() => undefined, () => undefined) };
  mine.add(entry);
  void entry.done.then(() => {
    mine.delete(entry);
    if (mine.size === 0 && running.get(key) === mine) running.delete(key);
  });
  return work;
}

/** Undefined once all have ended; otherwise the first one that has not within the bound. */
async function settled(before: Running[]): Promise<Running | undefined> {
  const open = new Set(before);
  for (const one of before) void one.done.then(() => open.delete(one));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(before.map(({ done }) => done)),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, EARLIER_COMMANDS_BOUND_MS); }),
  ]);
  clearTimeout(timer);
  return [...open][0];
}
