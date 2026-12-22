import type { EngineClient } from '../../audio-engine/engine-client';

type Link = Pick<EngineClient, 'isConnected' | 'transportStop' | 'deckStopAll' |
  'performanceDeckStopAndReset' | 'arrangementStop'>;
type Route = 'transport' | 'decks' | 'performance' | 'arrangement';
type Result = 'ack' | 'refused' | 'rejected' | 'invalid' | 'unavailable' | 'timeout';
type Report = Readonly<Record<Route, Result>>;
type Job = { readonly report: Promise<Report>; readonly settled: Promise<Report> };

/**
 * For one lost document, issue independent stop requests to the existing client.
 * The diagnostic deadline does not cancel STOP_RETRY. Only settled reflects actual
 * RPC completion. Neither result proves silence or authorizes a subsequent Play.
 */
export function makeRendererLossStop(peek: () => Link | null, reportMs: number) {
  if (!Number.isSafeInteger(reportMs) || reportMs < 1 || reportMs > 2147483647) {
    throw new RangeError('Invalid stop report deadline');
  }
  const jobs = new WeakMap<object, Job>();
  return (document: object): Job => {
    const existing = jobs.get(document);
    if (existing) return existing;
    const outcomes: Partial<Record<Route, Result>> = {};
    const snapshot = (missing: Result): Report => Object.freeze({
      transport: outcomes.transport ?? missing,
      decks: outcomes.decks ?? missing,
      performance: outcomes.performance ?? missing,
      arrangement: outcomes.arrangement ?? missing,
    });
    let publish!: (result: Report) => void;
    const report = new Promise<Report>(resolve => { publish = resolve; });
    const deadline = setTimeout(() => publish(snapshot('timeout')), reportMs);
    const settled = Promise.resolve().then(async () => {
      let link: Link | null;
      try {
        link = peek();
        if (!link?.isConnected()) return snapshot('unavailable');
      } catch { return snapshot('unavailable'); }
      async function issue(key: Route, call: () => Promise<{ ok: boolean; data?: unknown }>) {
        try {
          const reply = await call();
          const data = reply?.data as { success?: boolean; playing?: boolean } | undefined;
          if (reply?.ok === false || data?.success === false || data?.playing === true) {
            outcomes[key] = 'refused';
          } else if (reply?.ok !== true ||
                     (key === 'performance' && data?.success !== true) ||
                     (key === 'arrangement' && data?.playing !== false)) {
            outcomes[key] = 'invalid';
          } else outcomes[key] = 'ack';
        } catch { outcomes[key] = 'rejected'; }
      }
      const engine = link;
      await Promise.all([
        issue('transport', () => engine.transportStop()),
        issue('decks', () => engine.deckStopAll()),
        issue('performance', () => engine.performanceDeckStopAndReset()),
        issue('arrangement', () => engine.arrangementStop()),
      ]);
      return snapshot('invalid');
    });
    // Reserve this owner before any engine callback can re-enter us.
    const job = Object.freeze({ report, settled });
    jobs.set(document, job);
    void settled.then(result => { clearTimeout(deadline); publish(result); });
    return job;
  };
}
