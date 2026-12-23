/**
 * S-374 (D-166) — the scene cards' meters: refcounted control of the engine's batched `sceneLevels`
 * stream (scene.setLevelStreaming), the scene twin of panel-bus-level-stream.ts.
 *
 *   - acquire()/release: one acquisition per mounted card-meter set (the `scene:acquireLevelStream`
 *     IPC); 0 → 1 enables the engine stream, the last release disables it. A renderer that reloads
 *     or closes drops what it held (per-sender bookkeeping).
 *   - window visibility: a hidden / minimized main window turns the stream off without touching
 *     the refcount.
 *   - engine restart: `projectLoaded` re-asserts the wanted state (a fresh engine boots with it off).
 *   - forwarding: each `sceneLevels` event's ENGINE scene ids become DB scene ids
 *     (SceneLevelService.translateEngineIds — no engine call per frame) and go to the window as
 *     `scene:levels` { levels: { [dbSceneId]: { leftDb, rightDb, clipped } } }. Deck clones drop out.
 *   - an engine from before S-374 (METHOD_NOT_FOUND) is never asked again until it restarts.
 *
 * Main process only; edge-triggered. The one timer asks again after a failed switch-on (stream-retry.ts).
 */
import type { BrowserWindow, WebContents } from 'electron';

import type { BridgeResult, SceneLevelEntry, SceneLevels } from '../../audio-engine/bridge-interface';
import { StreamRetry } from './stream-retry';

/** The engine call the stream makes (a EngineClient satisfies it). */
export interface SceneLevelStreamEngine {
  sceneSetLevelStreaming(enabled: boolean, intervalMs?: number): Promise<BridgeResult<{ enabled: boolean; intervalMs: number }>>;
}

export interface SceneLevelStreamDeps {
  engine(): Promise<SceneLevelStreamEngine>;
  /** engine scene id → DB scene id (known ones only). */
  translate(engineIds: readonly string[]): Map<string, string>;
}

/** What the renderer receives on `scene:levels`. */
export interface SceneLevelsPush {
  levels: Record<string, SceneLevels>;
}

export class SceneLevelStream {
  private refCount = 0;
  private windowVisible = true;
  /** Last state the engine took; null = unknown (force a sync). */
  private engineState: boolean | null = null;
  private unsupported = false;
  private chain: Promise<void> = Promise.resolve();
  private window: BrowserWindow | null = null;
  /** sender id → its open acquisitions (released when it reloads or goes). */
  private held = new Map<number, Array<() => void>>();
  private readonly retry = new StreamRetry();

  constructor(private readonly deps: SceneLevelStreamDeps) {}

  /** One interest in the stream; returns an idempotent release. */
  acquire(): () => void {
    this.refCount++;
    this.schedule();
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      this.refCount = Math.max(0, this.refCount - 1);
      this.schedule();
    };
  }

  /** The IPC side: an acquisition tied to a renderer (dropped when it navigates or is destroyed). */
  acquireFor(sender: WebContents): void {
    const id = sender.id;
    if (!this.held.has(id)) {
      this.held.set(id, []);
      const drop = (): void => this.releaseAllFor(id);
      sender.once('destroyed', drop);
      sender.on('did-start-navigation', (details: { isMainFrame?: boolean; isSameDocument?: boolean }) => {
        if (details?.isMainFrame !== false && details?.isSameDocument !== true) drop();
      });
    }
    this.held.get(id)?.push(this.acquire());
  }

  releaseFor(sender: WebContents): void {
    this.held.get(sender.id)?.pop()?.();
  }

  /** Gate on the main window's visibility (idempotent per window); forward frames to it. */
  wireWindow(win: BrowserWindow): void {
    if (this.window === win) return;
    this.window = win;
    this.windowVisible = win.isVisible() && !win.isMinimized();
    const setVisible = (visible: boolean) => (): void => {
      this.windowVisible = visible;
      this.schedule();
    };
    win.on('hide', setVisible(false));
    win.on('minimize', setVisible(false));
    win.on('show', setVisible(true));
    win.on('restore', setVisible(true));
    this.schedule();
  }

  /** Feed every engine event here (cheap for the ones it ignores). */
  handleEngineEvent(eventName: string, params: unknown): void {
    if (eventName === 'projectLoaded') {
      // A (re)started engine boots with the stream off — and may be a newer one.
      this.engineState = null;
      this.unsupported = false;
      this.schedule();
      return;
    }
    if (eventName !== 'sceneLevels') return;
    const push = this.translate(params);
    if (!push || !this.window || this.window.isDestroyed()) return;
    try {
      this.window.webContents.send('scene:levels', push);
    } catch {
      // window gone
    }
  }

  /** `sceneLevels` params → the renderer's payload (null when nothing maps). */
  translate(params: unknown): SceneLevelsPush | null {
    const scenes = (params as { scenes?: unknown } | null)?.scenes;
    if (!Array.isArray(scenes)) return null;
    const entries = scenes.filter(
      (e: unknown): e is SceneLevelEntry =>
        !!e && typeof (e as SceneLevelEntry).sceneId === 'string' && typeof (e as SceneLevelEntry).leftDb === 'number' && typeof (e as SceneLevelEntry).rightDb === 'number'
    );
    if (entries.length === 0) return null;
    const ids = this.deps.translate(entries.map((e: SceneLevelEntry): string => e.sceneId));
    const levels: Record<string, SceneLevels> = {};
    for (const e of entries) {
      const dbId = ids.get(e.sceneId);
      if (dbId) levels[dbId] = { leftDb: e.leftDb, rightDb: e.rightDb, clipped: e.clipped === true };
    }
    return Object.keys(levels).length > 0 ? { levels } : null;
  }

  /** Wait for every queued sync (tests). */
  async settle(): Promise<void> {
    await this.chain;
  }

  get wanted(): boolean {
    return this.refCount > 0 && this.windowVisible;
  }

  private releaseAllFor(id: number): void {
    const releases = this.held.get(id) ?? [];
    this.held.delete(id);
    for (const release of releases) release();
  }

  /** Each step re-reads the wanted state when it runs, so a burst collapses to no-ops. */
  private schedule(): void {
    this.chain = this.chain.then(async (): Promise<void> => {
      const want = this.wanted;
      if (this.unsupported || this.engineState === want) return this.retry.clear();
      try {
        const engine = await this.deps.engine();
        const result = await engine.sceneSetLevelStreaming(want);
        if (result.ok) this.engineState = want;
        else {
          this.engineState = null;
          if (result.errorCode === 'METHOD_NOT_FOUND') this.unsupported = true;
        }
      } catch {
        this.engineState = null;
      }
      if (this.engineState === null && want && !this.unsupported) this.retry.later((): void => this.schedule());
      else this.retry.clear();
    });
  }
}

let shared: SceneLevelStream | null = null;
let eventsWired = false;

/** The app's stream (real engine; ids through the scene-level service). Wires its engine events once. */
export function getSceneLevelStream(): SceneLevelStream {
  if (!shared) {
    shared = new SceneLevelStream({
      engine: async (): Promise<SceneLevelStreamEngine> => {
        const { getSharedEngine } = await import('../../audio-engine/engine-client');
        return getSharedEngine();
      },
      translate: (engineIds: readonly string[]): Map<string, string> => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getSceneLevelService } = require('./scene-level-service') as typeof import('./scene-level-service');
        return getSceneLevelService().translateEngineIds(engineIds);
      },
    });
  }
  if (!eventsWired) {
    eventsWired = true;
    const stream = shared;
    void import('../../audio-engine/engine-client')
      .then(({ onSharedEngineEvent }) => {
        onSharedEngineEvent((event): void => stream.handleEngineEvent(event.eventName, event.params));
      })
      .catch(() => undefined);
  }
  return shared;
}

/** Test-only. */
export function __resetSceneLevelStreamForTests(): void {
  shared = null;
  eventsWired = false;
}
