/** Startup failure must not leave a partially initialized app alive. No global process discovery. */
export class StartupFailureBoundary {
  failed = false;
  private cleanups: Array<() => void | Promise<void>> = [];
  private failure: Promise<void> | null = null;
  constructor(private readonly exit: (code: number) => void, private readonly report: (error: unknown) => void, private readonly timeoutMs = 2000) {}
  own(cleanup: () => void | Promise<void>): void {
    if (this.failed) throw new Error('Startup already failed');
    this.cleanups.push(cleanup);
  }
  async run(start: () => Promise<void>): Promise<void> {
    if (this.failed) throw new Error('Startup already failed');
    try { await start(); } catch (error) { await this.fail(error); }
  }
  fail(error: unknown): Promise<void> {
    if (this.failure) return this.failure;
    this.failed = true; // revoke readiness before any asynchronous cleanup
    this.failure = (async (): Promise<void> => {
      try { this.report(error); } catch { /* reporting cannot prevent termination */ }
      for (const cleanup of this.cleanups.splice(0).reverse()) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve().then(cleanup),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Owned startup cleanup timed out')), this.timeoutMs); }),
          ]);
        } catch (cleanupError) {
          try { this.report(cleanupError); } catch { /* continue other owned cleanup */ }
        } finally { if (timer) clearTimeout(timer); }
      }
      this.exit(1); // bypass ordinary quit/save flows; never convert startup failure to exit 0
    })();
    return this.failure;
  }
}
