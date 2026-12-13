/**
 * Navigation (S-390): the auto-navigation a command `requires` — switch scene → open panel → find the row →
 * scroll — before its gesture. It generalises the S-216 arranger reveal (`compose-reveal.ts`, which keeps serving
 * the arranger's idle, coalesced selection-follow) into an awaitable sequence any command uses, on the same parts:
 * Compose's own scene switch and section opening (its `compose` target), the reveal bus (a panel opens a collapsed
 * group it owns), the SDK row's `data-track-db-id`, and the S-236 track focus mark.
 */
import type { PluginRevealRequest } from '../../shared/types/plugin-sdk.types';
import { REVEAL_REEMIT_MS, REVEAL_SETTLE_MS, REVEAL_TIMEOUT_MS } from '../services/compose-reveal';
import { findTrackRow, sceneCard, sectionContent, sectionHeader, sectionOf, TRACK_DB_ID_ATTR } from './dom-actions';
import type { TargetRegistry } from './registry';
import type { CommandContext, CommandDefinition, CommandOutcome, ComposeTarget } from './types';

/** How often a wait re-checks its condition. */
export const NAV_POLL_MS = 50;

export interface NavigationDeps {
  targets: TargetRegistry;
  doc: Document;
  sleep(ms: number): Promise<void>;
  now(): number;
  emitReveal(request: PluginRevealRequest): void;
  /** Mark the arrived-at track as focused (S-236); `pulse` on arrival. */
  focusTrack(trackDbId: string, pulse: boolean): void;
}

export class Navigator {
  private revealSeq = 0;

  constructor(private readonly deps: NavigationDeps) {}

  /** Poll `probe` until it returns non-null or the timeout passes. */
  async waitFor<T>(probe: () => T | null | undefined, timeoutMs: number = REVEAL_TIMEOUT_MS): Promise<T | null> {
    const start = this.deps.now();
    for (;;) {
      const value = probe();
      if (value !== null && value !== undefined) return value;
      if (this.deps.now() - start >= timeoutMs) return null;
      await this.deps.sleep(NAV_POLL_MS);
    }
  }

  /** Meet every requirement of `def` for `ctx.args`, in order. Returns a failure outcome, or null when all hold. */
  async ensure(def: CommandDefinition, ctx: CommandContext): Promise<CommandOutcome | null> {
    let compose: ComposeTarget | null = null;
    for (const requirement of def.descriptor.requires) {
      if (requirement === 'workstation') {
        compose = await this.waitFor(() => this.deps.targets.get('compose'));
        if (!compose) return { ok: false, code: 'target_unavailable', error: 'The Compose workstation is not on screen' };
      } else if (requirement === 'scene') {
        const sceneId = typeof ctx.args.sceneId === 'string' ? ctx.args.sceneId : null;
        if (sceneId && compose) {
          const failed = await this.ensureScene(compose, sceneId, ctx);
          if (failed) return failed;
        }
      } else if (requirement === 'panel') {
        const panelId = def.panelFor ? def.panelFor(ctx.args) : typeof ctx.args.panelId === 'string' ? ctx.args.panelId : null;
        if (panelId && compose) {
          const failed = await this.ensurePanel(compose, panelId, ctx);
          if (failed) return failed;
        }
      } else if (requirement === 'row') {
        const trackId = typeof ctx.args.trackId === 'string' ? ctx.args.trackId : null;
        if (trackId) {
          const row = await this.ensureRow(compose, trackId, ctx);
          if (!row) return { ok: false, code: 'not_found', error: `No row for track '${trackId}' in Compose` };
        }
      }
    }
    return null;
  }

  async ensureScene(compose: ComposeTarget, sceneId: string, ctx: CommandContext): Promise<CommandOutcome | null> {
    if (compose.currentSceneId() === sceneId) return null;
    await ctx.stage.step('Switch scene', sceneCard(this.deps.doc, sceneId));
    await compose.selectScene(sceneId);
    const arrived = await this.waitFor(() => (compose.currentSceneId() === sceneId ? true : null));
    return arrived ? null : { ok: false, code: 'failed', error: `Compose did not switch to scene '${sceneId}'` };
  }

  async ensurePanel(compose: ComposeTarget, panelId: string, ctx: CommandContext): Promise<CommandOutcome | null> {
    if (compose.isPanelOpen(panelId) && sectionContent(this.deps.doc, panelId)) return null;
    if (!compose.isPanelOpen(panelId)) {
      await ctx.stage.step('Open panel', sectionHeader(this.deps.doc, panelId));
      compose.openPanel(panelId);
    }
    const open = await this.waitFor(() => (compose.isPanelOpen(panelId) && sectionContent(this.deps.doc, panelId) ? true : null));
    if (!open) return { ok: false, code: 'not_found', error: `Panel '${panelId}' did not open` };
    // The section animates open; narrated runs let it settle before the cursor moves into it.
    await ctx.stage.pause(REVEAL_SETTLE_MS);
    return null;
  }

  /**
   * Find a track's row (asking the panels to reveal it — a collapsed group opens — while it is missing), open the
   * section that holds it, scroll it into view and focus it. Null when it never appears.
   */
  async ensureRow(compose: ComposeTarget | null, trackId: string, ctx: CommandContext): Promise<HTMLElement | null> {
    const requestId = `cmd-reveal-${++this.revealSeq}`;
    let emittedAt = Number.NEGATIVE_INFINITY;
    const row = await this.waitFor((): HTMLElement | null => {
      const found = findTrackRow(this.deps.doc, trackId);
      if (found) return found;
      const t = this.deps.now();
      if (t - emittedAt >= REVEAL_REEMIT_MS) {
        emittedAt = t;
        this.deps.emitReveal({ trackDbId: trackId, requestId });
      }
      return null;
    });
    if (!row) return null;
    const section = sectionOf(row);
    if (section && compose && !compose.isPanelOpen(section)) {
      const failed = await this.ensurePanel(compose, section, ctx);
      if (failed) return null;
    }
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest', behavior: ctx.stage.narrated ? 'smooth' : 'auto' });
    const dbId = row.getAttribute(TRACK_DB_ID_ATTR);
    if (dbId) this.deps.focusTrack(dbId, typeof ctx.args.pulse === 'boolean' ? ctx.args.pulse : ctx.stage.narrated);
    await ctx.stage.step('Find track', row);
    return row;
  }
}
