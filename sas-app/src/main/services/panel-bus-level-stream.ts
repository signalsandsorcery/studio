/**
 * Panel-bus level-stream control — refcounted enable/disable of the engine's
 * batched `panelBusLevels` event broadcast (panelBus.setLevelStreaming RPC).
 *
 * The engine pushes ONE change-suppressed ~15 Hz event for ALL panel buses
 * while streaming is enabled (sas-audio-engine LevelStreamPolicy.h),
 * replacing the per-panel `panelBus.getLevels` polling that kept the idle
 * engine near a full core (2026-08-14 investigation). This module decides
 * when the engine should bother producing frames at all:
 *
 *   - acquire()/release: one acquisition per subscribed panel meter (the
 *     pluginHost:subscribe relay). 0 → 1 enables the engine stream, last
 *     release disables it.
 *   - window visibility: a hidden/minimized main window disables the stream
 *     without disturbing the refcount (panels re-render instantly on
 *     restore because re-enabling forces an immediate frame engine-side).
 *   - engine restart: `projectLoaded` (the engine's ready signal) re-asserts
 *     the desired state, since a restarted engine boots with streaming off.
 *
 * Main process only; no timers — every transition is edge-triggered.
 */

import type { BrowserWindow } from 'electron';
import {
  getSharedEngine,
  onSharedEngineEvent,
} from '../../audio-engine/engine-client';
import type { EngineEvent } from '../../audio-engine/engine-client';
import { StreamRetry } from './stream-retry';

let refCount = 0;
let windowVisible = true;
/** Last state successfully pushed to the engine; null = unknown (force sync). */
let engineStreamState: boolean | null = null;
/** Serialized sync steps — each reads the LATEST desired state when it runs. */
let syncChain: Promise<void> = Promise.resolve();
let wiredWindow: BrowserWindow | null = null;
let reassertWired = false;
const retry = new StreamRetry();

function desiredEnabled(): boolean {
  return refCount > 0 && windowVisible;
}

/**
 * Append one sync step to the chain. Steps run strictly in order and each
 * re-reads `desiredEnabled()` at execution time, so a burst of transitions
 * collapses to no-ops once the engine matches the final state. A failed
 * call leaves the engine state unknown (null) and, while the stream is
 * wanted, is tried again after a wait (stream-retry.ts).
 */
function scheduleSync(): void {
  syncChain = syncChain.then(async (): Promise<void> => {
    const want = desiredEnabled();
    if (engineStreamState === want) return retry.clear();
    let known = true;
    try {
      const engine = await getSharedEngine();
      const result = await engine.setPanelBusLevelStreaming(want);
      engineStreamState = result.ok ? want : null;
      known = result.ok || result.errorCode !== 'METHOD_NOT_FOUND'; // an engine without the stream is not asked again
    } catch {
      engineStreamState = null;
    }
    if (engineStreamState === null && want && known) retry.later(scheduleSync);
    else retry.clear();
  });
}

function wireReassert(): void {
  if (reassertWired) return;
  reassertWired = true;
  onSharedEngineEvent((event: EngineEvent): void => {
    // A (re)started engine boots with streaming disabled; projectLoaded is
    // its "ready" signal (same trigger PluginHost.onEngineReady uses).
    if (event.eventName === 'projectLoaded') {
      engineStreamState = null;
      scheduleSync();
    }
  });
}

/**
 * Wire main-window visibility gating (idempotent; first caller wins). The
 * relay calls this with the window it already holds — no new plumbing.
 */
export function wirePanelBusStreamWindow(win: BrowserWindow): void {
  if (wiredWindow === win) return;
  wiredWindow = win;
  windowVisible = win.isVisible() && !win.isMinimized();
  const setVisible = (visible: boolean) => (): void => {
    windowVisible = visible;
    scheduleSync();
  };
  win.on('hide', setVisible(false));
  win.on('minimize', setVisible(false));
  win.on('show', setVisible(true));
  win.on('restore', setVisible(true));
  scheduleSync();
}

/**
 * Acquire one interest in the level stream (a subscribed panel meter).
 * Returns an idempotent release function.
 */
export function acquirePanelBusLevelStream(): () => void {
  wireReassert();
  refCount++;
  scheduleSync();
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    refCount = Math.max(0, refCount - 1);
    scheduleSync();
  };
}

/** Test-only: reset module state between jest cases. */
export function __resetPanelBusLevelStreamForTests(): void {
  refCount = 0;
  windowVisible = true;
  engineStreamState = null;
  syncChain = Promise.resolve();
  wiredWindow = null;
  reassertWired = false;
  retry.clear();
}
