/**
 * For values that take a moment to be written: the last one asked for wins, whichever is ready first. `take` says that a
 * new value of `key` is on its way (or that it was deleted); the answer tells later whether it is still the last.
 */
export class LatestOnly {
  private readonly asked = new Map<string, number>();

  take(key: string): () => boolean {
    const mine = (this.asked.get(key) ?? 0) + 1;
    this.asked.set(key, mine);
    return () => this.asked.get(key) === mine;
  }
}
