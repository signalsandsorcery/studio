/**
 * The background-render gate (S-065, plan §5.3 "The mix for the phone"): an
 * uninvited engine render — the desktop master the sync uploads when the app
 * is idle — must YIELD the moment the user needs the engine. While a render
 * job runs the engine refuses play / build / patch / the mix setters
 * (RENDER_IN_PROGRESS), so everything that drives the Arrangement Edit calls
 * `yield()` first: it aborts the background job (the render job is cancelled)
 * and waits, briefly, for it to stop.
 *
 * Unlike the render lock, the gate never refuses anyone: the user always wins.
 */

export class BackgroundRenderGate {
  private active: { controller: AbortController; done: Promise<void> } | null = null;

  /** A background render is running. */
  isRunning(): boolean {
    return this.active !== null;
  }

  /**
   * Run `work` as a yieldable background render. `signal` aborts when the
   * user needs the engine; `work` must honour it (e.g. pass it to the render
   * job). One at a time: a second run while one is active throws.
   */
  async run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.active) throw new Error('A background render is already running.');
    const controller = new AbortController();
    let settle: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.active = { controller, done };
    try {
      return await work(controller.signal);
    } finally {
      this.active = null;
      settle();
    }
  }

  /**
   * The user needs the engine: abort the background render and wait (bounded) for it to stop.
   * S-227: `reason` is logged (once per render it stops), so a render that keeps being cancelled
   * shows who cancels it.
   */
  async yield(timeoutMs = 10_000, reason = 'the user'): Promise<void> {
    const active = this.active;
    if (!active) return;
    if (!active.controller.signal.aborted) console.log(`[BackgroundRenderGate] a background render yields to ${reason}`);
    active.controller.abort();
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      active.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }
}

/** The app-wide gate. */
export const backgroundRenderGate = new BackgroundRenderGate();
