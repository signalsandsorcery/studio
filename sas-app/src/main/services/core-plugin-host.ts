/**
 * S-533 (sas-engine-core ADR 0005 amendment S-533, core #64): the plugin host's state on the engine core, for the user
 * and the agents (D-499: nothing a user can be stuck in is visible only on stderr). The core owns it:
 *   - `event.pluginHostChanged {state, reason, pid, attempts, restartHelps}` on every settled change, relayed here as
 *     the app's `plugin-host:changed` (with the words below) and cached for the project header's line;
 *   - `plugin.getHostState` (the same snapshot) and `plugin.restartHost` (`force` to restart a running host; the core
 *     refuses one without it, `PLUGIN_HOST_RUNNING`; `NO_PLUGIN_HOST` with no plugin host).
 * The C++ engine has neither method (METHOD_NOT_FOUND): `available: false`, and nothing is shown.
 *
 * `state` is `none | starting | up | backoff | down`; `reason` (when `down`) `crashLoop` (a restart can help: it also
 * clears the quarantined plugins) or `incompatible` / `pairMismatch` / `usage` (a restart fails the same way: the words
 * say what helps instead). A reason this app does not know yet is shown in `crashLoop`'s words, with the core's own
 * `restartHelps`. No function here reads or writes the music DB.
 */

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { CorePluginHostState } from '../../audio-engine/engine-mixins/plugin';
import type { TrackSoundNotice } from '../../shared/types/plugin-sdk.types';
import type { CoreTrack } from './core-document';
import { getCurrentCoreProject } from './core-project-state';

/** The engine seam: the core's two plugin host methods (the shared engine's mixin; a fake in the tests). */
export interface CorePluginHostEngine {
  pluginGetHostState(): Promise<BridgeResult<CorePluginHostState>>;
  pluginRestartHost(force: boolean): Promise<BridgeResult<{ ok: boolean; state: CorePluginHostState }>>;
}

/** One plugin that lost unsaved changes, with the track it is on (null: on no track that is there now). */
export interface LostChanges { slotId: string; plugin: string; track: string | null; count: number }

/** The host's state as the app shows it: the core's snapshot and its words (null words: nothing to show). */
export interface PluginHostView {
  available: boolean;
  state: CorePluginHostState['state'] | 'unknown';
  reason: string | null;
  pid: number | null;
  attempts: number;
  restartHelps: boolean;
  /** The plugins whose last unsaved changes are gone since the project was opened: their saved setting is back. */
  lostChanges: LostChanges[];
  severity: 'error' | 'warning' | 'info' | null;
  title: string | null;
  message: string | null;
}

let engineOverride: (() => Promise<CorePluginHostEngine>) | null = null;
let last: PluginHostView | null = null;
/** Per plugin slot, how many lost changes the musician has been told of in this project. */
const told = new Map<string, number>();

/** Tests: the fake core. */
export function _setCorePluginHostEngineForTests(f: (() => Promise<CorePluginHostEngine>) | null): void {
  engineOverride = f;
}

/** Tests: forget the cached state. */
export function _resetCorePluginHostForTests(): void {
  clearCorePluginHostView();
}

async function engine(): Promise<CorePluginHostEngine> {
  if (engineOverride) return engineOverride();
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return (await getSharedEngine()) as unknown as CorePluginHostEngine;
}

const STATES: ReadonlySet<string> = new Set(['none', 'starting', 'up', 'backoff', 'down']);

/** The core's snapshot from an event's or a reply's params, or null when it is not one. */
export function parsePluginHostState(v: unknown): CorePluginHostState | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  const state = o.state;
  if (typeof state !== 'string' || !STATES.has(state)) return null;
  return {
    state: state as CorePluginHostState['state'],
    reason: typeof o.reason === 'string' ? o.reason : null,
    pid: typeof o.pid === 'number' ? o.pid : null,
    attempts: typeof o.attempts === 'number' ? o.attempts : 0,
    restartHelps: o.restartHelps === true,
    ...(Array.isArray(o.droppedEdits) ? { droppedEdits: o.droppedEdits.filter(isDropped) } : {}),
  };
}

const isDropped = (v: unknown): v is NonNullable<CorePluginHostState['droppedEdits']>[number] => {
  const row = v as { slotId?: unknown; plugin?: unknown; count?: unknown } | null;
  return typeof row?.slotId === 'string' && typeof row.plugin === 'string' && typeof row.count === 'number' && row.count > 0;
};

/** The track that holds a plugin slot, by name. */
function trackNameOf(slotId: string): string | null {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { activeCoreDocument } = require('./core-document-runtime') as typeof import('./core-document-runtime');
  const tracks = activeCoreDocument()?.doc.project.decks.flatMap((deck) => deck.scenes.flatMap((scene) => scene.tracks)) ?? [];
  return tracks.find((track) => track.chain.some((slot) => slot.id === slotId))?.name ?? null;
}

const lostOf = (s: CorePluginHostState): LostChanges[] =>
  (s.droppedEdits ?? []).map(({ slotId, plugin, count }) => ({ slotId, plugin, track: trackNameOf(slotId), count }));

/** What the musician and an agent read about lost changes. */
export function lostChangesText(lost: readonly LostChanges[]): string {
  const names = lost.map(({ plugin, track }) => (track ? `${plugin} on "${track}"` : plugin));
  const all = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  return `After a plugin crash, the last unsaved changes in ${all} could not be brought back. ` +
    `${lost.length > 1 ? 'Their saved settings are' : 'Its saved setting is'} back.`;
}

/** The losses not told yet; they count as told from here on. */
function newlyLost(lost: readonly LostChanges[]): LostChanges[] {
  const fresh = lost.filter(({ slotId, count }) => count > (told.get(slotId) ?? 0));
  for (const { slotId, count } of lost) told.set(slotId, count);
  return fresh;
}

/** The words for a `down` (the user-facing line and what helps). */
function downWords(reason: string | null, restartHelps: boolean): { title: string; message: string } {
  switch (reason) {
    case 'incompatible':
      return {
        title: 'Plugins are offline',
        message:
          "The plugin host doesn't match this version of the app, so hosted plugins (VST3/AU) are silent. " +
          'Update or reinstall Signals & Sorcery to bring them back.',
      };
    case 'pairMismatch':
      return {
        title: 'Plugins are offline',
        message:
          'The plugin host and the audio engine come from different installs, so hosted plugins (VST3/AU) are silent. ' +
          'Reinstall Signals & Sorcery to bring them back.',
      };
    case 'usage':
      return {
        title: 'Plugins are offline',
        message:
          'The audio engine could not start the plugin host, so hosted plugins (VST3/AU) are silent. This is a bug: ' +
          'please report it.',
      };
    default:
      return {
        title: 'Plugins stopped',
        message: restartHelps
          ? 'The plugin host kept crashing and was stopped, so hosted plugins (VST3/AU) are silent. Restart it to bring ' +
            'them back (a plugin that crashed it twice stays bypassed until then).'
          : 'The plugin host stopped, so hosted plugins (VST3/AU) are silent.',
      };
  }
}

/** The app's view of a core snapshot. */
export function viewOf(s: CorePluginHostState): PluginHostView {
  const base = { available: true, state: s.state, reason: s.reason, pid: s.pid, attempts: s.attempts, restartHelps: s.restartHelps, lostChanges: lostOf(s) };
  if (s.state === 'down') {
    return { ...base, severity: 'error', ...downWords(s.reason, s.restartHelps) };
  }
  if (s.state === 'backoff') {
    return {
      ...base,
      severity: 'warning',
      title: 'Plugins restarting',
      message: 'The plugin host stopped unexpectedly and is restarting; hosted plugins are silent for a moment.',
    };
  }
  return { ...base, severity: null, title: null, message: null };
}

/** The last known state (null before any event or read): the project header's line reads it. */
export function currentPluginHostView(): PluginHostView | null {
  return last;
}

/** What a track says about a plug-in of its chain that is not on this computer, the one that makes its sound first. */
function missingPluginNotice(track: Pick<CoreTrack, 'chain'>): TrackSoundNotice | null {
  const issues = getCurrentCoreProject()?.playbackIssues ?? [];
  for (const slot of track.chain) {
    const row = slot.enabled ? issues.find((issue) => issue.row && issue.slotIds.includes(slot.id))?.row : undefined;
    if (row) return row;
  }
  return null;
}

/**
 * What a track says while the plugin host is restarting or stopped, or null. All hosted plugins share that one process,
 * and the engine keeps a chain that holds one silent (its timing kept) until the host is back; every other track plays on.
 */
export function trackSoundNotice(track: Pick<CoreTrack, 'chain'>): TrackSoundNotice | null {
  if (last?.state !== 'backoff' && last?.state !== 'down') return missingPluginNotice(track);
  if (!track.chain.some((slot) => slot.type === 'external' && slot.enabled)) return null;
  if (last.state === 'backoff') return { title: 'Plugin restarting', message: 'this track is silent until it is back.' };
  return {
    title: 'Plugin stopped',
    message: last.restartHelps
      ? 'this track is silent. Restart the plugins from the project menu.'
      : 'this track is silent. The project menu says what helps.',
  };
}

/** The core's `event.pluginHostChanged` as the app's `plugin-host:changed`. */
export async function relayCorePluginHostEvent(params: Record<string, unknown> | undefined): Promise<void> {
  const s = parsePluginHostState(params);
  if (!s) return;
  const view = viewOf(s);
  last = view;
  const [{ DomainEventBus }, { makeDomainEvent }] = await Promise.all([
    import('./domain-event-bus'),
    import('../../shared/types/domain-events'),
  ]);
  DomainEventBus.getInstance().emit(makeDomainEvent('plugin-host:changed', view, { provenance: 'system' }));
  const lost = newlyLost(view.lostChanges);
  if (lost.length === 0) return;
  const { showToast } = await import('../toast-helper');
  showToast({ type: 'warning', title: 'Plugin changes lost', message: lostChangesText(lost), duration: 15_000 });
}

const UNAVAILABLE: PluginHostView = {
  available: false,
  state: 'unknown',
  reason: null,
  pid: null,
  attempts: 0,
  restartHelps: false,
  lostChanges: [],
  severity: null,
  title: null,
  message: null,
};

/** The core's state now (`plugin.getHostState`); `available: false` on an engine without it. Throws on other errors. */
export async function getCorePluginHostStatus(): Promise<PluginHostView> {
  const r = await (await engine()).pluginGetHostState();
  if (!r.ok) {
    if (r.errorCode === 'METHOD_NOT_FOUND') return UNAVAILABLE;
    throw new Error(r.error ?? 'The engine did not answer plugin.getHostState');
  }
  const s = parsePluginHostState(r.data);
  if (!s) throw new Error('The engine answered plugin.getHostState with no state');
  last = viewOf(s);
  return last;
}

/** A restart's outcome: the new state, or why it was refused (`reason` for the callers' envelopes). */
export type RestartOutcome =
  | { ok: true; view: PluginHostView }
  | { ok: false; reason: 'running' | 'no_host' | 'unsupported' | 'busy' | 'failed'; message: string };

/** `plugin.restartHost` (`force` to restart a running host). */
export async function restartCorePluginHost(force: boolean): Promise<RestartOutcome> {
  const r = await (await engine()).pluginRestartHost(force);
  if (r.ok) {
    const s = parsePluginHostState(r.data?.state);
    const view = s ? viewOf(s) : viewOf({ state: 'starting', reason: null, pid: null, attempts: 0, restartHelps: false });
    last = view;
    return { ok: true, view };
  }
  switch (r.errorCode) {
    case 'PLUGIN_HOST_RUNNING':
      return {
        ok: false,
        reason: 'running',
        message: 'The plugin host is running: a restart would stop every hosted plugin and fail renders in progress. Pass force=true to restart it anyway.',
      };
    case 'NO_PLUGIN_HOST':
      return { ok: false, reason: 'no_host', message: 'No plugin host runs (no project with hosted plugins is open), so there is nothing to restart.' };
    case 'METHOD_NOT_FOUND':
      return { ok: false, reason: 'unsupported', message: 'This engine does not support restarting the plugin host.' };
    case 'ENGINE_BUSY':
      return { ok: false, reason: 'busy', message: "The plugin host's state is changing; try again in a moment." };
    default:
      return { ok: false, reason: 'failed', message: r.error ?? 'The engine did not restart the plugin host.' };
  }
}

/**
 * The project menu's Restart (IPC `coreProject:restartPluginHost`): NEVER forced (a running host is the core's
 * refusal), answered in the user's words: a host that is running again is no failure to report.
 */
export async function restartPluginHostForUser(): Promise<{ success: boolean; errorCode?: string; userMessage: string }> {
  const r = await restartCorePluginHost(false);
  if (r.ok) return { success: true, userMessage: 'Restarting the plugin host…' };
  if (r.reason === 'running') return { success: true, errorCode: 'running', userMessage: 'Plugins are running again.' };
  return { success: false, errorCode: r.reason, userMessage: r.message };
}

/** Forget the cached state (a core project closed: its line must not outlive it). */
export function clearCorePluginHostView(): void {
  last = null;
  told.clear();
}

/** Seed the cached state from a `plugin.getHostState` snapshot read at a core project's open (ignored when absent). */
export function seedCorePluginHostView(raw: unknown): void {
  const s = parsePluginHostState(raw);
  if (s) last = viewOf(s);
}
