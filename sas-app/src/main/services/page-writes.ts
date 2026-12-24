/**
 * What the page is storing at this moment: a slider's value, notes, a panel's words.
 *
 * Such a write can wait here for a while (at the project gate, in a slider's lane, behind the other calls of its panel),
 * on a busy computer for seconds. An Undo goes straight to the engine, so it would run first: the value would land after
 * it as a step of its own, Undo would seem to do nothing, and Redo would be gone. So the musician's Undo and Redo come
 * after every write that the page sent before them, unless one takes very long: a panel's agent may hold its panel's
 * other calls for minutes.
 */
export const PAGE_WRITES_BOUND_MS = 5_000;

const writes = new Set<Promise<unknown>>();

export function pageWrite<T>(write: Promise<T>): Promise<T> {
  const done = (): void => { writes.delete(write); };
  writes.add(write);
  write.then(done, done);
  return write;
}

/** Every page write that has begun is done or refused, or the bound is over; one that begins meanwhile is not waited for. */
export async function pageWritesDone(): Promise<void> {
  if (writes.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, PAGE_WRITES_BOUND_MS); });
  await Promise.race([Promise.allSettled([...writes]), bound]);
  clearTimeout(timer);
}
