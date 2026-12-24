/**
 * The change events the Web shim sends the renderer when a call on the page API changes the document. They are the
 * channels Desktop's handlers send on, so the page shows an edit at once whoever made it (#683, item 3f):
 *
 * - the domain event `core:document-changed`: the workstation re-reads the project (scenes, tempo, active scene);
 * - `mutations:tool-executed`: every panel lists its tracks again;
 * - the plug-in host's `trackStateChange`: one track row takes its Mute and Solo.
 *
 * Web cannot tell the page's own controls from another caller of the same API, so its own edits send them too. The
 * listeners debounce: a burst of edits is one re-read.
 */
import type { SongLyrics, SongLyricsChange } from '../../shared/types/song-lyrics.types';

export type Unsubscribe = () => void;

export interface DomainEventMessage {
  type: string;
  timestamp: number;
  /** Always the person at the page: nobody else can edit on Web. The page keeps its notices for others' edits. */
  provenance: 'user';
  payload: Record<string, unknown>;
}

export interface ToolExecutedMessage {
  action: string;
  result: unknown;
  timestamp: number;
}

/** PluginTrackRuntimeState of the plug-in SDK. */
export interface TrackRuntimeState {
  id: string;
  muted: boolean;
  solo: boolean;
  volume: number;
  pan: number;
  soundNotice?: { title: string; message: string };
}

type DomainCallback = (event: DomainEventMessage) => void;
type ToolCallback = (data: ToolExecutedMessage) => void;
type HostCallback = (...args: unknown[]) => void;

export const CORE_DOCUMENT_CHANGED = 'core:document-changed';

const noop: Unsubscribe = () => undefined;

function deliver(what: string, send: () => void): void {
  try {
    send();
  } catch (error) {
    // One listener's failure must not stop the others, nor fail the edit that was already saved.
    console.error(`[studio-shim] a ${what} subscriber threw:`, error);
  }
}

export class BrowserChangeEvents {
  private readonly domain = new Set<{ filterType: string | undefined; callback: DomainCallback }>();
  private readonly tools = new Set<{ callback: ToolCallback }>();
  private readonly host = new Map<string, Set<{ callback: HostCallback }>>();
  private seq = 0;

  /** The preload's two shapes: `(callback)` hears every event, `(type, callback)` hears one type. */
  onDomainEvent = (typeOrCallback?: string | DomainCallback, maybeCallback?: DomainCallback): Unsubscribe => {
    const filterType = typeof typeOrCallback === 'string' ? typeOrCallback : undefined;
    const callback = typeof typeOrCallback === 'function' ? typeOrCallback : maybeCallback;
    if (typeof callback !== 'function') return noop;
    // Its own entry, so one callback can subscribe under two types and leave each by itself.
    const entry = { filterType, callback };
    this.domain.add(entry);
    return () => { this.domain.delete(entry); };
  };

  /** `mutations.onToolExecuted` of the preload. */
  onToolExecuted = (callback?: ToolCallback): Unsubscribe => {
    if (typeof callback !== 'function') return noop;
    const entry = { callback };
    this.tools.add(entry);
    return () => { this.tools.delete(entry); };
  };

  /** `pluginHost.subscribe(pluginId, eventName, callback)` of the preload. */
  subscribeHost = (pluginId?: string, eventName?: string, callback?: HostCallback): Unsubscribe => {
    if (typeof pluginId !== 'string' || typeof eventName !== 'string' || typeof callback !== 'function') return noop;
    const key = `${pluginId}:${eventName}`;
    const entry = { callback };
    const listeners = this.host.get(key) ?? new Set<{ callback: HostCallback }>();
    this.host.set(key, listeners.add(entry));
    return () => {
      listeners.delete(entry);
      if (listeners.size === 0 && this.host.get(key) === listeners) this.host.delete(key);
    };
  };

  /** The open project's document changed. `scope` names what the edit touched. */
  documentChanged(projectId: string, scope: readonly string[]): void {
    const fromSeq = this.seq;
    this.seq += 1;
    this.send({
      type: CORE_DOCUMENT_CHANGED,
      timestamp: Date.now(),
      payload: { projectId, seq: this.seq, fromSeq, scope: [...scope], actor: null, actors: [], reason: 'intent' },
    });
  }

  /** A scene's level moved other than by its own fader: Undo, Redo. */
  sceneLevelChanged(sceneId: string, levelDb: number): void {
    this.send({ type: 'scene:level-changed', timestamp: Date.now(), payload: { sceneId, levelDb } });
  }

  /** A panel was turned on or off, or the panels were put in another order: the workstation lists them again. */
  panelsChanged = (type: 'plugin:enabled' | 'plugin:disabled' | 'panel:order-changed', pluginId?: string): void => {
    this.send({ type, timestamp: Date.now(), payload: pluginId === undefined ? {} : { pluginId } });
  };

  private send(change: Omit<DomainEventMessage, 'provenance'>): void {
    const event: DomainEventMessage = { ...change, provenance: 'user' };
    for (const entry of [...this.domain]) {
      if (entry.filterType && entry.filterType !== event.type) continue;
      deliver('domain event', () => entry.callback(event));
    }
  }

  /** An edit that changes which tracks a scene has, or what their rows show: panels list their tracks again. */
  toolExecuted(action: string, result: unknown): void {
    const data: ToolExecutedMessage = { action, result, timestamp: Date.now() };
    for (const entry of [...this.tools]) deliver('tool-executed', () => entry.callback(data));
  }

  /** The loop began again. Every panel that asked hears it. */
  deckBoundary(event: { deckId: string; bar: number; beat: number; loopCount: number; boundaryHostTimeNs: number }): void {
    for (const [key, entries] of [...this.host]) {
      if (!key.endsWith(':deckBoundary')) continue;
      for (const entry of [...entries]) deliver('deck boundary', () => entry.callback({ ...event }));
    }
  }

  /** A finished take, to the panel that records. */
  takeFinished(pluginId: string, event: object): void { this.recording(pluginId, 'recordingChunkFinalized', event); }

  /** Its recording ended by itself. */
  recordingEnded(pluginId: string, event: object): void { this.recording(pluginId, 'recordingEnded', event); }

  private recording(pluginId: string, name: string, event: object): void {
    for (const entry of [...(this.host.get(`${pluginId}:${name}`) ?? [])]) deliver(name, () => entry.callback(event));
  }

  /** The song's words changed: the Lyrics tab reads them again, and every panel that asked gets the document. */
  lyricsChanged(projectId: string, arrangementId: string, doc: SongLyrics, change: SongLyricsChange): void {
    this.send({ type: 'lyrics:changed', timestamp: Date.now(), payload: { projectId, arrangementId, ...change } });
    this.tellLyrics(doc, change);
  }

  /** `change` is left out when another project was opened. */
  tellLyrics(doc: SongLyrics | null, change?: SongLyricsChange): void {
    for (const [key, entries] of [...this.host]) {
      if (!key.endsWith(':songLyricsChanged')) continue;
      for (const entry of [...entries]) deliver('song lyrics', () => entry.callback(structuredClone(doc), change));
    }
  }

  /** One track's state, to the panels of the plug-in that owns it. */
  trackState(pluginId: string, trackId: string, state: TrackRuntimeState): void {
    for (const entry of [...(this.host.get(`${pluginId}:trackStateChange`) ?? [])]) {
      deliver('track state', () => entry.callback(trackId, { ...state }));
    }
  }
}
