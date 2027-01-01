/**
 * S-536 (app half): what the user is told when a plugin window of a core project closes on its own or cannot open.
 *
 * The core's events (sas-engine-core `s536-editors` 23e9527, `crates/core/src/editors.rs`):
 *   - `event.pluginEditorClosed {trackId, pluginId, pluginIndex, name, hosting, reason}`, `reason` one of `user` (its
 *     close button), `hide`, `closeAll`, `unload` (its chain was reloaded, replaced or removed), `childDied` (the
 *     plugin host went down with the window open), `unavailable` (with the next event);
 *   - `event.pluginEditorUnavailable {trackId, pluginId, pluginIndex, name, hosting}`: the plugin host could not show
 *     the window `plugin.showEditor` asked for (the core answered `{success: true}` before it knew).
 * `trackId` is the slot's owner (a track or a bus), `pluginId` the slot's uuid, `name` the plugin host's name for it
 * (else its identifier).
 *
 * An effect of the master monitor chain is on no track and in no document: its `pluginEditorUnavailable` has `owner:
 * "masterMonitor"` and no `trackId`. The chain outlives a project, so this is told after the project closed too.
 *
 * Only two are told: `pluginEditorUnavailable` ("couldn't open its window") and `pluginEditorClosed {childDied}` ("the
 * plugin host restarted; reopen the window"), the windows of one restart in one toast. Every other close is the
 * user's or the app's own doing and says nothing (as with the C++ engine). D-418: the C++ engine sends neither (it
 * has no `pluginEditorUnavailable`, and it sends nothing when its sandbox dies), and only the core session routes
 * them here.
 *
 * Pure: no I/O. Names come from the document the app holds (core-playback-notices.ts `noticeNamesOf`).
 */

import type { CoreNoticeNames } from './core-playback-notices';
import type { CoreProjectBanner } from './core-project-notices';

export const PLUGIN_EDITOR_CLOSED = 'pluginEditorClosed';
export const PLUGIN_EDITOR_UNAVAILABLE = 'pluginEditorUnavailable';

/** The editor events the core session routes here. */
export const EDITOR_EVENT_NAMES: ReadonlySet<string> = new Set([PLUGIN_EDITOR_CLOSED, PLUGIN_EDITOR_UNAVAILABLE]);

/** An event of the master monitor chain, which belongs to no project. */
export function isMasterMonitorEvent(params: Record<string, unknown>): boolean {
  return params.owner === 'masterMonitor';
}

/** How long the windows of one plugin host restart are gathered into one toast. */
export const CHILD_DIED_GATHER_MS = 250;

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function quoted(name: string): string {
  return `"${name}"`;
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * The window's plugin and where it sits, for a sentence: `"Surge XT" on "Synth Lead"` (the held document's names
 * first, then the event's own `name` and its owner track), `"Surge XT"`, or `a plugin`.
 */
export function editorPluginPhrase(params: Record<string, unknown>, names: CoreNoticeNames | null): string {
  if (isMasterMonitorEvent(params)) {
    const name = str(params.name);
    return `${name ? quoted(name) : 'an effect'} on the master output`;
  }
  const slotId = str(params.pluginId);
  const ownerId = str(params.trackId);
  const s = slotId && names ? names.slot(slotId) : null;
  const ownerTrack = ownerId && names ? names.track(ownerId) : null;
  const plugin = s ? s.plugin : str(params.name);
  const owner = s?.owner ?? (ownerTrack ? quoted(ownerTrack) : null);
  const what = plugin ? quoted(plugin) : 'a plugin';
  return owner ? `${what} on ${owner}` : what;
}

/** What one editor event means for the user now. */
export type EditorEventStep =
  | { kind: 'toast'; banner: CoreProjectBanner }
  /** A window that closed when the plugin host went down: gather it with the others of the same restart. */
  | { kind: 'childDied'; phrase: string }
  | { kind: 'none' };

/** One editor event (an event name outside {@link EDITOR_EVENT_NAMES} is `none`). */
export function editorEventStep(eventName: string, params: Record<string, unknown>, names: CoreNoticeNames | null): EditorEventStep {
  if (eventName === PLUGIN_EDITOR_UNAVAILABLE) {
    return {
      kind: 'toast',
      banner: {
        severity: 'warning',
        title: 'Plugin window unavailable',
        message: `${capital(editorPluginPhrase(params, names))} couldn't open its window.`,
        sticky: false,
      },
    };
  }
  if (eventName === PLUGIN_EDITOR_CLOSED && params.reason === 'childDied') {
    return { kind: 'childDied', phrase: editorPluginPhrase(params, names) };
  }
  return { kind: 'none' };
}

function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  const shown = items.slice(0, 3);
  const more = items.length - shown.length;
  if (more > 0) return `${shown.join(', ')} and ${more} more`;
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** The one toast of a plugin host restart that closed these windows (phrases in the core's order, repeats dropped). */
export function childDiedBanner(phrases: readonly string[]): CoreProjectBanner {
  const unique = phrases.filter((p, i) => phrases.indexOf(p) === i);
  const many = unique.length > 1;
  return {
    severity: 'warning',
    title: many ? 'Plugin windows closed' : 'Plugin window closed',
    message: `The plugin host restarted, so the window${many ? 's' : ''} of ${listOf(unique.length > 0 ? unique : ['a plugin'])} closed; reopen the window${many ? 's' : ''}.`,
    sticky: false,
  };
}
