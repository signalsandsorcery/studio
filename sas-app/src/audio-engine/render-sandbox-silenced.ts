/**
 * S-262 — an offline render whose SANDBOXED plugin dropped out.
 *
 * A sandboxed plugin (Kontakt, Massive X, …) can be silenced mid-render: its breaker trips, its
 * reply times out, its child detaches or dies, or the bridge fails. Before this the render "worked"
 * and came out silent (10-05: three Kontakt voices froze at −100 dBFS). The engine now reports it:
 *   - `sandboxSilenced: [{ trackId | busKey | trackKey, plugin, instanceId, blocks, silenced, fraction,
 *     reasons: { detached, breaker, timeout, childGone, bridge } (counts), respawns, trackSilenced, output? }]`
 *     whenever anything on a requested track was silenced, even a little;
 *   - and refuses the render (`success: false`, `errorCode: "RENDER_SANDBOX_SILENCED"`, the output file
 *     deleted) when it was silenced for ≥ 1% of the render or its child was re-hosted mid-render.
 * That refusal is RETRYABLE: the plugin, not the request, failed. Every render path says it in the
 * same plain words, naming the plugin; the bridge logs any silencing below the threshold.
 *
 * S-299 — a sandboxed plugin that did not get ready. Every scene render re-prepares its plugins from a
 * clean state first; a sandboxed one must confirm that prepare. When its host does not confirm in time,
 * the engine renders NOTHING and refuses (`success: false`, `errorCode: "RENDER_PREPARE_UNCONFIRMED"`,
 * `prepareUnconfirmed: [plugin names]`). Also RETRYABLE, and treated exactly like a drop-out: the same
 * `retryable` flag, the same retries, its own plain sentence naming the plugin. Keyed on `success` /
 * `errorCode` only: the engine fills `outputPath` in at the start of every render, this failure too.
 */

import type { BridgeResult } from './bridge-interface';

export const RENDER_SANDBOX_SILENCED = 'RENDER_SANDBOX_SILENCED' as const;
/** S-299: a sandboxed plugin did not confirm its fresh prepare in time; nothing was rendered. */
export const RENDER_PREPARE_UNCONFIRMED = 'RENDER_PREPARE_UNCONFIRMED' as const;

/** One silenced sandboxed plugin instance, as the engine reports it. */
export interface SandboxSilencedEntry {
  /** Scene renders name the engine track; arrangement renders name the PLAN's bus or lane key. */
  trackId?: string;
  busKey?: string;
  trackKey?: string;
  plugin: string;
  instanceId?: string | number;
  /** Render blocks the plugin was asked for. */
  blocks?: number;
  /** Of those, how many came back silenced. */
  silenced?: number;
  /** silenced / blocks (0–1). */
  fraction?: number;
  /** Why: breaker / timeout / detached / child-gone / bridge. */
  /** Why: the engine sends counts per cause ({ detached, breaker, timeout, childGone, bridge }); a list is accepted too. */
  reasons?: string[] | Record<string, number>;
  /** Times its child was re-hosted during the render. */
  respawns?: number;
  /** This entry's track / bus is what failed the render (false = silenced below the threshold, kept). */
  trackSilenced?: boolean;
  /** Arrangement jobs: which output it happened in. */
  output?: number;
}

/** The causes that occurred: the keys with a count > 0 (or the list as given). */
export function silencedReasons(e: Pick<SandboxSilencedEntry, 'reasons'>): string[] {
  const r = e.reasons;
  if (Array.isArray(r)) return r.filter((x: unknown): x is string => typeof x === 'string');
  if (r && typeof r === 'object') {
    return Object.entries(r)
      .filter(([, n]) => typeof n === 'number' && n > 0)
      .map(([k]) => k);
  }
  return [];
}

/** Where it happened, for a log line: "bus <key>" / "track <id>". */
function whereOf(e: SandboxSilencedEntry): string {
  return e.busKey ? `bus ${e.busKey}` : `track ${e.trackId ?? e.trackKey ?? '?'}`;
}

/** One slow plugin of a render (S-272): `trackId` | `trackKey` | `busKey` (+ `output`) say where. */
export interface SandboxSlowEntry {
  trackId?: string;
  trackKey?: string;
  busKey?: string;
  plugin?: string;
  instanceId?: number | string;
  slowBlocks?: number;
  slowWaitMs?: number;
  maxWaitMs?: number;
  output?: number;
}

/** Debug detail: "TDR Nova (#2) on track 1017: 3 slow blocks, 1728.6 ms waited (max 602.6 ms)". */
export function sandboxSlowDetail(entries: readonly SandboxSlowEntry[] | undefined): string {
  return (entries ?? [])
    .filter((e: SandboxSlowEntry) => !!e && typeof e === 'object')
    .map((e: SandboxSlowEntry): string => {
      const where = e.trackId ? `track ${e.trackId}` : e.trackKey ? `lane ${e.trackKey}` : e.busKey ? `bus ${e.busKey}` : 'a plugin';
      const ms = (n: unknown): string => (typeof n === 'number' ? `${n.toFixed(1)} ms` : '? ms');
      return `${e.plugin ?? 'plugin'}${e.instanceId !== undefined ? ` (#${e.instanceId})` : ''} on ${where}: ${e.slowBlocks ?? '?'} slow block${e.slowBlocks === 1 ? '' : 's'}, ${ms(e.slowWaitMs)} waited (max ${ms(e.maxWaitMs)})`;
    })
    .join('; ');
}

/** The render-reply fields this concerns (scene.renderOnly / performanceDeck.loadScene). */
export interface SandboxSilencedFields {
  success?: boolean;
  errorCode?: string;
  errorMessage?: string;
  sandboxSilenced?: SandboxSilencedEntry[];
  /**
   * S-272 (engine): blocks a slow sandboxed plugin was WAITED for (up to 30 s each) instead of
   * silenced. Telemetry only — one debug line, no behaviour.
   */
  sandboxSlowBlocks?: SandboxSlowEntry[];
  /** S-299: the plugins whose fresh prepare was not confirmed (RENDER_PREPARE_UNCONFIRMED). */
  prepareUnconfirmed?: string[];
  /** Set by the bridge on a RENDER_SANDBOX_SILENCED / RENDER_PREPARE_UNCONFIRMED refusal: try again. */
  retryable?: boolean;
}

/** The engine refused the render because a sandboxed plugin dropped out. */
export function isSandboxSilencedRefusal(data: SandboxSilencedFields | null | undefined): boolean {
  return !!data && data.success === false && data.errorCode === RENDER_SANDBOX_SILENCED;
}

/** S-299: the engine refused the render because a sandboxed plugin did not confirm its prepare. */
export function isPrepareUnconfirmedRefusal(data: SandboxSilencedFields | null | undefined): boolean {
  return !!data && data.success === false && data.errorCode === RENDER_PREPARE_UNCONFIRMED;
}

/** Either retryable refusal of a sandboxed plugin (S-262 drop-out, S-299 not ready): wait, then try again. */
export function isRetryableRenderRefusal(data: SandboxSilencedFields | null | undefined): boolean {
  return isSandboxSilencedRefusal(data) || isPrepareUnconfirmedRefusal(data);
}

/** "Kontakt 8", "Kontakt 8 and Serum", "Kontakt 8, Serum and Diva"; "A plugin" when none is named. */
function joinPluginNames(raw: readonly unknown[]): string {
  const names = [...new Set(raw.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0))];
  if (names.length === 0) return 'A plugin';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** "Kontakt 8", "Kontakt 8 and Serum", "Kontakt 8, Serum and Diva" — a plugin named once. */
export function silencedPluginNames(entries: readonly SandboxSilencedEntry[] | undefined): string {
  return joinPluginNames((entries ?? []).map((e: SandboxSilencedEntry) => e?.plugin));
}

/** S-299: the plugins a RENDER_PREPARE_UNCONFIRMED refusal names ("Replika", "Replika and Kontakt 8"). */
export function prepareUnconfirmedNames(names: readonly unknown[] | null | undefined): string {
  return joinPluginNames(Array.isArray(names) ? names : []);
}

/** S-299's one sentence: "Replika didn't get ready in time for the freeze; try again." */
export function prepareUnconfirmedMessage(
  names: readonly unknown[] | null | undefined,
  what: 'freeze' | 'render' | 'export'
): string {
  return `${prepareUnconfirmedNames(names)} didn't get ready in time for the ${what}; try again.`;
}

/** The sentence for either retryable refusal (a drop-out or a plugin not ready), naming the plugin(s). */
export function retryableRefusalMessage(data: SandboxSilencedFields, what: 'freeze' | 'render' | 'export'): string {
  return isPrepareUnconfirmedRefusal(data)
    ? prepareUnconfirmedMessage(data.prepareUnconfirmed, what)
    : sandboxSilencedMessage(data.sandboxSilenced, what);
}

/**
 * The one sentence every refused render shows: which plugin, in what, and what to do.
 * e.g. "Kontakt 8 dropped out during the freeze; try again."
 */
export function sandboxSilencedMessage(
  entries: readonly SandboxSilencedEntry[] | undefined,
  what: 'freeze' | 'render' | 'export'
): string {
  return `${silencedPluginNames(entries)} dropped out during the ${what}; try again.`;
}

/**
 * The sentence with WHERE it dropped out (arrangement jobs name the plan's bus / lane):
 * "Raum on the Drums bus dropped out during the export; try again." Only the entries that failed
 * the render (`trackSilenced`) are named — all of them when none says so.
 */
export function sandboxSilencedWhereMessage(
  entries: readonly SandboxSilencedEntry[] | undefined,
  what: 'freeze' | 'render' | 'export',
  nameOf?: (entry: SandboxSilencedEntry) => string | null
): string {
  const all = (entries ?? []).filter((e: SandboxSilencedEntry) => !!e && typeof e.plugin === 'string' && e.plugin.length > 0);
  const failing = all.filter((e: SandboxSilencedEntry) => e.trackSilenced === true);
  const parts = [
    ...new Set(
      (failing.length > 0 ? failing : all).map((e: SandboxSilencedEntry): string => {
        let where: string | null = null;
        try {
          where = nameOf?.(e) ?? null;
        } catch {
          where = null;
        }
        return where ? `${e.plugin} on ${where}` : e.plugin;
      })
    ),
  ];
  if (parts.length === 0) return sandboxSilencedMessage(entries, what);
  const joined = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `${joined} dropped out during the ${what}; try again.`;
}

/** Log detail: "track 3500 Kontakt 8 (#12): 3/250 blocks (1.2%) breaker, 0 re-hosts". */
export function sandboxSilencedDetail(entries: readonly SandboxSilencedEntry[] | undefined): string {
  return (entries ?? [])
    .map((e: SandboxSilencedEntry): string => {
      const pct = typeof e.fraction === 'number' ? ` (${(e.fraction * 100).toFixed(1)}%)` : '';
      const blocks = typeof e.silenced === 'number' && typeof e.blocks === 'number' ? ` ${e.silenced}/${e.blocks} blocks${pct}` : pct;
      const reasons = silencedReasons(e);
      const why = reasons.length > 0 ? ` ${reasons.join('+')}` : '';
      const respawns = typeof e.respawns === 'number' ? `, ${e.respawns} re-host${e.respawns === 1 ? '' : 's'}` : '';
      const output = typeof e.output === 'number' ? ` [output ${e.output}]` : '';
      return `${whereOf(e)} ${e.plugin}${e.instanceId !== undefined ? ` (#${e.instanceId})` : ''}:${blocks}${why}${respawns}${output}`;
    })
    .join('; ');
}

/** A render failure worth trying again later (a sandboxed plugin dropped out), as an Error. */
/**
 * S-241: a cancellable render was cancelled (`scene.renderCancel`; the reply's `RENDER_CANCELLED`) —
 * the arranger prep stepped aside for the user. Not a failure: nothing is recorded, the layer renders
 * again from scratch on the next idle pass.
 */
export class RenderCancelledError extends Error {
  readonly cancelled = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'RenderCancelledError';
  }
}

export class RetryableRenderError extends Error {
  readonly retryable = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'RetryableRenderError';
  }
}

/**
 * The bridge's pass over every render reply: log any silencing (kept below the threshold, or the
 * reason for a refusal), and turn a refusal into the plain sentence + `retryable: true` — so every
 * caller that shows `errorMessage` (exports, previews, the prep) names the plugin. S-299's
 * RENDER_PREPARE_UNCONFIRMED gets the same treatment, with its own sentence.
 */
export function annotateSandboxSilencedRender<T extends SandboxSilencedFields>(
  result: BridgeResult<T>,
  context: string
): BridgeResult<T> {
  if (!result.ok || !result.data) return result;
  const data = result.data;
  // Never throws: a detail the engine shapes differently is logged raw and the reply passes through.
  try {
    if (Array.isArray(data.sandboxSlowBlocks) && data.sandboxSlowBlocks.length > 0) {
      console.debug(`[Render] ${context}: slow sandboxed plugin waited for (S-272): ${sandboxSlowDetail(data.sandboxSlowBlocks)}`);
    }
    if (isPrepareUnconfirmedRefusal(data)) {
      // S-299: nothing was rendered; the engine's own wording (with its bound) goes to the log.
      console.warn(
        `[Render] ${context}: sandboxed plugin prepare not confirmed — render REFUSED (retryable): ` +
          `${prepareUnconfirmedNames(data.prepareUnconfirmed)}${data.errorMessage ? ` (${data.errorMessage})` : ''}`
      );
      return {
        ...result,
        data: { ...data, errorMessage: prepareUnconfirmedMessage(data.prepareUnconfirmed, 'render'), retryable: true },
      };
    }
    const entries = Array.isArray(data.sandboxSilenced) ? data.sandboxSilenced : [];
    const refused = isSandboxSilencedRefusal(data);
    if (entries.length > 0 || refused) {
      let detail = '';
      try {
        detail = sandboxSilencedDetail(entries);
      } catch {
        detail = `(unreadable detail) ${safeJson(data.sandboxSilenced)}`;
      }
      console.warn(
        `[Render] ${context}: sandboxed plugin silenced${refused ? ' — render REFUSED (retryable)' : ' below the refusal threshold — kept'}` +
          `${detail ? `: ${detail}` : ''}`
      );
    }
    if (!refused) return result;
    return {
      ...result,
      data: { ...data, errorMessage: sandboxSilencedMessage(entries, 'render'), retryable: true },
    };
  } catch (err: unknown) {
    console.warn(`[Render] ${context}: sandbox detail not understood (${err instanceof Error ? err.message : String(err)}): ${safeJson(data.sandboxSilenced)}`);
    return result;
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
