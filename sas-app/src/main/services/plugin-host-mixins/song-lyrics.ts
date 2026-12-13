import { PluginError, type SongLyrics, type SongLyricsChange, type SongLyricsSectionPatch, type UnsubscribeFn } from '../../../shared/types/plugin-sdk.types';
import type { SongLyricsWriteFailure } from '../../../shared/types/song-lyrics.types';
import type { PluginHostImplCore } from '../plugin-host-impl';
import type { DomainEvent } from '../../../shared/types/domain-events';
import type { PluginAppToolResult } from '../../../shared/types/plugin-sdk.types';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/** What the mixin needs of the host-services mixin (composed below it): the in-process tool door. */
interface AppToolDoor {
  executeAppTool(name: string, params: Record<string, unknown>, opts?: { provenance?: 'agent' | 'user' }): Promise<PluginAppToolResult>;
}

function hasAppToolDoor(v: unknown): v is AppToolDoor {
  return typeof v === 'object' && v !== null && 'executeAppTool' in v && typeof v.executeAppTool === 'function';
}

/** The host's `executeAppTool` (the host-services mixin), checked rather than assumed. */
function executeThroughDoor(host: unknown, tool: string, params: Record<string, unknown>): Promise<PluginAppToolResult> {
  if (!hasAppToolDoor(host)) return Promise.reject(new PluginError('NOT_IMPLEMENTED', 'The host has no tool door'));
  return host.executeAppTool(tool, params);
}

const WRITE_FAILURES: ReadonlySet<string> = new Set<SongLyricsWriteFailure>([
  'no-arrangement',
  'unknown-section',
  'invalid-patch',
  'too-long',
  'same-as-lines',
  'same-as-unknown',
  'same-as-other-scene',
  'same-as-cycle',
  'not-owned',
]);

function isWriteFailure(v: unknown): v is SongLyricsWriteFailure {
  return typeof v === 'string' && WRITE_FAILURES.has(v);
}

/** Host refusals that mean "no bound arrangement to write" (no project, or one still loading). */
const NO_TARGET_ERRORS: ReadonlySet<string> = new Set(['no_project_bound', 'PROJECT_STILL_LOADING', 'project_still_loading']);

/**
 * A tool reply as the SDK's contract: resolve on a change or a no-op (`no_change`); otherwise reject —
 * `PluginError('NOT_OWNED')` for an ownership refusal, `PluginError('VALIDATION_ERROR', …, { reason })` for the rest,
 * `reason` a `SongLyricsWriteFailure` (a host refusal that is not a rule's keeps its own code as `hostError`).
 */
export function songLyricsReplyToPluginResult(res: PluginAppToolResult): void {
  if (res.success || res.error === 'no_change') return;
  const detail = res.message || res.error || 'The song lyrics write was refused';
  if (isWriteFailure(res.error)) {
    throw new PluginError(res.error === 'not-owned' ? 'NOT_OWNED' : 'VALIDATION_ERROR', detail, { reason: res.error });
  }
  const reason: SongLyricsWriteFailure = res.error && NO_TARGET_ERRORS.has(res.error) ? 'no-arrangement' : 'invalid-patch';
  throw new PluginError('VALIDATION_ERROR', detail, { reason, hostError: res.error ?? null });
}

/**
 * Song lyrics (SDK 3.24.0, S-406): the bound arrangement's lyric document for panels.
 *
 * - `getSongLyrics`: a DB read of the host's OWN bound project (never the renderer's) — null when none is bound, it
 *   has no arrangement, or nothing is written yet.
 * - `setSectionLyrics` / `setSongDescription`: through the registry tools `lyrics_set_section` /
 *   `lyrics_set_description` (`executeAppTool`, so the intent carries the plugin actor), inside
 *   `runAsSongLyricsPluginWriter`, which tells the tool WHO writes: it runs the ownership check (a `voiceTrackDbId`
 *   must be this plugin's track; a section another plugin's track sings is refused) BEFORE the SDK rules, and stamps
 *   `byPluginId` on the change. No chorus rule on this path: a plugin's patch changes exactly what it names.
 * - `onSongLyricsChanged`: `lyrics:changed` of the host's project (every writer: the tab, the agent, plugins, the
 *   arrangement lifecycle) → `(doc, change)`; a project switch → the new project's document, or `null`. An
 *   IPC-bridge listener (like `onEngineReady`): tied to the panel's lifetime, not cleared on a project switch.
 */
export function SongLyricsMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {
    async getSongLyrics(): Promise<SongLyrics | null> {
      const projectId = this.projectId;
      if (!projectId) return null;
      return readBoundSongLyrics(projectId);
    }

    async setSectionLyrics(instanceId: string, patch: SongLyricsSectionPatch): Promise<void> {
      await writeAsPlugin(this, { pluginId: this.pluginId, projectId: this.projectId }, 'lyrics_set_section', { instanceId, patch });
    }

    async setSongDescription(description: string): Promise<void> {
      await writeAsPlugin(this, { pluginId: this.pluginId, projectId: this.projectId }, 'lyrics_set_description', { description });
    }

    onSongLyricsChanged(listener: (doc: SongLyrics | null, change?: SongLyricsChange) => void): UnsubscribeFn {
      let unsubscribe: (() => void) | null = null;
      let closed = false;
      const pluginId = this.pluginId;
      // The project this panel hears: the host's, then each switch's (the host's own id only moves on the panel's
      // next call, so a switch must not leave the listener deaf to the new project's writes).
      let listening: string | null = this.projectId;
      const deliver = (doc: SongLyrics | null, change?: SongLyricsChange): void => {
        if (closed) return;
        try {
          listener(doc, change);
        } catch (err: unknown) {
          console.warn(`[PluginHost:${pluginId}] onSongLyricsChanged listener error:`, err);
        }
      };
      void import('../domain-event-bus').then(({ DomainEventBus }) => {
        if (closed) return;
        const bus = DomainEventBus.getInstance();
        const offChanged = bus.subscribe('lyrics:changed', (event: DomainEvent): void => {
          if (event.type !== 'lyrics:changed') return;
          if (listening === null) listening = this.projectId;
          if (event.payload.projectId !== listening) return;
          const p = event.payload;
          const change: SongLyricsChange = {
            ...(p.instanceIds ? { instanceIds: [...p.instanceIds] } : {}),
            ...(p.description ? { description: true } : {}),
            ...(p.byPluginId ? { byPluginId: p.byPluginId } : {}),
          };
          void readBoundSongLyrics(p.projectId).then((doc: SongLyrics | null) => deliver(doc, change));
        });
        const offSwitched = bus.subscribe('project:switched', (event: DomainEvent): void => {
          if (event.type !== 'project:switched') return;
          listening = event.payload.projectId;
          void readBoundSongLyrics(event.payload.projectId).then((doc: SongLyrics | null) => deliver(doc));
        });
        unsubscribe = (): void => {
          offChanged();
          offSwitched();
        };
      });
      // NOT pushed to eventUnsubscribers: an IPC-bridge listener that must survive project switches (see onEngineReady).
      return (): void => {
        closed = true;
        unsubscribe?.();
      };
    }
  };
}

/**
 * One write through the registry tool, as this plugin (the tool reads the writer from the async context). A module
 * function, not a host method: nothing reachable over `pluginHost:invoke` but the four SDK methods.
 */
async function writeAsPlugin(
  host: unknown,
  writer: { pluginId: string; projectId: string | null },
  tool: 'lyrics_set_section' | 'lyrics_set_description',
  params: Record<string, unknown>
): Promise<void> {
  const { runAsSongLyricsPluginWriter } = await import('../arranger/song-lyrics-service');
  const res = await runAsSongLyricsPluginWriter(writer, () => executeThroughDoor(host, tool, params));
  songLyricsReplyToPluginResult(res);
}

/**
 * The bound arrangement's document of a project (DB only; null when there is none). S-502: on a core project the
 * arrangement's side file (core-song-lyrics.ts), so `onSongLyricsChanged` delivers the same document `getSongLyrics`
 * reads there; another project's id reads null.
 */
export async function readBoundSongLyrics(projectId: string): Promise<SongLyrics | null> {
  const { getCurrentCoreProject } = await import('../core-project-state');
  const core = getCurrentCoreProject();
  if (core) {
    if (core.id !== projectId) return null;
    try {
      const { coreProjectArrangementId } = await import('../core-arrangement-doc');
      const which = coreProjectArrangementId();
      if (!which.ok) return null;
      const { readCoreSongLyrics } = await import('../core-song-lyrics');
      const r = await readCoreSongLyrics(which.arrangementId);
      return r.ok ? r.data.doc : null;
    } catch {
      return null;
    }
  }
  try {
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('song-lyrics: the music DB rows');
  } catch {
    return null;
  }
}
