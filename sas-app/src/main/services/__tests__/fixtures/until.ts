/**
 * Waits for `there`, and ends with a reason when it does not come. A bare `while (!x) await …` runs for ever when the
 * work before it failed; on microtasks alone not even the test's own time limit is reached. The limit here is shorter than Jest's 5 seconds, so that the reason is what one reads.
 */
export async function until(there: () => unknown, why: () => string, limitMs = 3_000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!there()) {
    if (Date.now() > end) throw new Error(`It did not come within ${limitMs} ms: ${why()}`);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
