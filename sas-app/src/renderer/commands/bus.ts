/**
 * The command bus (S-390): every `ui.*` command — an agent's (through main's CommandGateway), a keyboard
 * shortcut, an Edit-menu item, a UIOrchestrator reaction — is dispatched here, performed by the named performer
 * with the command's own handler, and reported. One path, so every surface gets the same navigation, narration,
 * dedupe and reporting.
 *
 * Dedupe (moved here from the Edit menu router, S-099): the bus remembers when each command (with its args) was last
 * handled and by which source; `markHandled` records a gesture the page ran itself (its own keydown) without
 * performing it. A command asks `ctx.wasJustHandled()` — true once when ANOTHER source handled the same command
 * within DEDUPE_MS — so a key the page handled that the menu then delivers too runs once. Only a command that asks
 * is deduped; every other dispatch runs as before.
 *
 * Agent commands run one at a time (a narrated glide never interleaves with another); local gestures never wait
 * behind them.
 */
import type { UiPerformance } from '../../shared/ui-commands/catalogue';
import { validateUiArgs } from '../../shared/ui-commands/catalogue';
import type { Navigator } from './navigation';
import type { Performer } from './performers';
import type { CommandRegistry, TargetRegistry } from './registry';
import type { CommandContext, CommandOutcome, CommandReport, CommandSource, DispatchOptions } from './types';

/** A gesture already handled this close to a duplicate means it ran. */
export const DEDUPE_MS = 250;

export interface CommandBusDeps {
  registry: CommandRegistry;
  targets: TargetRegistry;
  navigator: Navigator;
  performers: Record<UiPerformance, Performer>;
  doc: Document;
  now(): number;
}

function dedupeKey(commandId: string, args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort();
  return `${commandId}|${JSON.stringify(keys.map((k: string): [string, unknown] => [k, args[k]]))}`;
}

export class CommandBus {
  private lastHandled = new Map<string, { source: CommandSource; at: number }>();
  private agentQueue: Promise<unknown> = Promise.resolve();
  private current: { commandId: string; source: CommandSource } | null = null;
  private readonly listeners = new Set<(report: CommandReport) => void>();

  constructor(private readonly deps: CommandBusDeps) {}

  /** The command being performed right now (view state). */
  performing(): { commandId: string; source: string } | null {
    return this.current;
  }

  /** Every finished dispatch (performed, deduped or failed). Returns the unsubscribe. */
  onReport(listener: (report: CommandReport) => void): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /** Record that `source` handled this gesture itself (e.g. the page ran the key); a duplicate soon after drops. */
  markHandled(commandId: string, args: Record<string, unknown>, source: CommandSource): void {
    this.lastHandled.set(dedupeKey(commandId, args), { source, at: this.deps.now() });
  }

  dispatch(commandId: string, args: Record<string, unknown>, opts: DispatchOptions): Promise<CommandReport> {
    const run = (): Promise<CommandReport> => this.run(commandId, args, opts);
    if (opts.source !== 'agent') return run();
    const queued = this.agentQueue.then(run, run);
    this.agentQueue = queued.catch((): void => undefined);
    return queued;
  }

  private async run(commandId: string, args: Record<string, unknown>, opts: DispatchOptions): Promise<CommandReport> {
    const performance: UiPerformance = opts.performance ?? 'instant';
    const startedAt = this.deps.now();
    const report = (status: CommandReport['status'], outcome: CommandOutcome | null, steps: readonly string[]): CommandReport => {
      const r: CommandReport = {
        commandId,
        source: opts.source,
        performance,
        status,
        outcome,
        steps: [...steps],
        durationMs: this.deps.now() - startedAt,
      };
      for (const l of [...this.listeners]) {
        try {
          l(r);
        } catch (err: unknown) {
          console.warn('[CommandBus] report listener failed:', err);
        }
      }
      return r;
    };

    const def = this.deps.registry.get(commandId);
    if (!def) return report('unknown', { ok: false, code: 'unknown_command', error: `Unknown command '${commandId}'` }, []);
    const invalid = validateUiArgs(def.descriptor, args);
    if (invalid) return report('failed', { ok: false, code: 'invalid_args', error: invalid }, []);

    const key = dedupeKey(commandId, args);
    const last = this.lastHandled.get(key);
    this.lastHandled.set(key, { source: opts.source, at: startedAt });
    let deduped = false;
    const wasJustHandled = (): boolean => {
      if (!last || last.source === opts.source || startedAt - last.at >= DEDUPE_MS) return false;
      deduped = true;
      this.lastHandled.delete(key);
      return true;
    };

    const performer = this.deps.performers[performance];
    const actorLabel = opts.actor?.participantId ?? null;
    const stage = performer.createStage(actorLabel);
    const ctx: CommandContext = {
      args,
      performance,
      source: opts.source,
      actor: opts.actor ?? null,
      trigger: opts.trigger ?? null,
      stage,
      targets: this.deps.targets,
      doc: this.deps.doc,
      wasJustHandled,
    };
    const previous = this.current;
    this.current = { commandId, source: opts.source };
    try {
      // No requirements → no await before perform(): a local gesture (a shortcut's event, the Edit menu's route)
      // runs synchronously within the dispatch, exactly as its direct call did.
      const navFailed = def.descriptor.requires.length > 0 ? await this.deps.navigator.ensure(def, ctx) : null;
      if (navFailed) return report('failed', navFailed, stage.steps);
      const outcome = await def.perform(ctx);
      if (deduped) return report('deduped', outcome, stage.steps);
      return report(outcome.ok ? 'performed' : 'failed', outcome, stage.steps);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return report('failed', { ok: false, code: 'failed', error: message }, stage.steps);
    } finally {
      this.current = previous;
      stage.finish();
    }
  }
}
