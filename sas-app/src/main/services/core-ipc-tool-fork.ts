/**
 * J17 (S-871, D-499 headless parity, the other way round): the renderer's gated IPC channels whose agent twin runs on
 * a core project. Before J17 the IPC write gate (project-write-gate.ts) refused each of them with
 * `unsupported_in_core_project` while the tool the ledger names as its twin (tool-coverage-ledger.ts) ran there: the
 * agent could mute a track, the person's Mute button could not.
 *
 * On a core project each handler forks here BEFORE its legacy body (which writes the music DB or a legacy-engine RPC) and
 * runs the tool's core body through the registry, so the click and the agent take the same path: the same core
 * handler, the same intent log entry and undo step, the same domain events. The reply keeps the channel's legacy shape
 * (`{success, error}`), with the tool's words in `error` (the renderer shows `error`) and its code in `errorCode`.
 *
 * The drift guard (`__tests__/core-ipc-parity.j17.test.ts`) fails when a gated channel whose twin is routed on core is
 * neither core-aware (CORE_AWARE_IPC_CHANNELS) nor refused with its own reason (CORE_REFUSED_IPC_CHANNELS).
 */
import { ToolRegistry } from './tool-registry';
import { coalesceFaderTick } from './core-fader-coalescer';
import { coreGestureGroup } from './core-host-methods';
import { pageUndoStep } from './core-write-context';
import { getCurrentExecuteContext } from './execute-context';
import { getCurrentCoreProject } from './core-project-state';
import type { Provenance } from '../../shared/types/domain-events';
import { DECK_B_RETIRED_CODE, DECK_B_RETIRED_MESSAGE } from '../tools/lib/deck-b-retired';

/** A forked channel's reply: the legacy `{success, error}` plus the tool's code and changes. */
export interface CoreIpcToolReply {
  success: boolean;
  /** The tool's words (what the renderer shows). */
  error?: string;
  /** The tool's machine code (`track_not_found`, `NOT_AVAILABLE`, ...). */
  errorCode?: string;
  message?: string;
  changes?: Record<string, unknown>;
}

/** The registry options of the person's call: `userExecuteOptions()`, taken inside the handler's user-intent wrapper. */
export type CoreIpcExecuteOptions = { provenance?: Provenance; coreGroup?: string };

/** Run `tool` through the registry with the person's provenance (the core route runs its core handler). */
export async function coreIpcViaTool(tool: string, params: Record<string, unknown>, options: CoreIpcExecuteOptions): Promise<CoreIpcToolReply> {
  const result = await ToolRegistry.getInstance().execute(tool, params, options);
  if (result.success) {
    return { success: true, message: result.message, ...(result.changes ? { changes: result.changes } : {}) };
  }
  const words = result.message && result.message.trim() !== '' ? result.message : result.error ?? `${tool} failed`;
  return { success: false, error: words, ...(result.error ? { errorCode: result.error } : {}), message: words };
}

/**
 * One tick of a track's volume or pan slider (`track:setVolume`, `track:setPan`): the panel faders' path
 * (core-fader-coalescer.ts), so only the latest value is sent and one drag is one Undo step. Each send is the tool, as
 * an agent calls it; a tick of a project that is no longer open is never sent to the next one.
 */
export async function coreIpcTrackSlider(
  kind: 'vol' | 'pan',
  trackId: string,
  value: number,
  options: CoreIpcExecuteOptions,
  undoStep?: unknown
): Promise<CoreIpcToolReply> {
  const named = pageUndoStep(undoStep);
  const project = getCurrentCoreProject()?.id;
  const context = getCurrentExecuteContext()?.intentId ?? 'page';
  const send = async (latest: unknown[], drag: number, step?: string): Promise<CoreIpcToolReply> => {
    if (getCurrentCoreProject()?.id !== project) {
      return { success: false, error: 'The project changed before this was sent; nothing was written' };
    }
    const [v, opts] = latest as [number, CoreIpcExecuteOptions];
    const group = step ?? coreGestureGroup(kind, trackId, drag);
    const [tool, params] = kind === 'vol' ? ['dsl_track_volume', { trackId, volume: v }] as const : ['dsl_track_pan', { trackId, pan: v }] as const;
    return coreIpcViaTool(tool, params, { ...opts, ...(group !== undefined ? { coreGroup: group } : {}) });
  };
  return (await coalesceFaderTick(`page\u0000${kind}\u0000${trackId}`, context, [value, options], send, named)) as CoreIpcToolReply;
}

/** A deck's output on a core project: the one output pair (audio_set_output_device's core body); Deck B is retired. */
export async function coreIpcDeckOutput(deckId: string, deviceId: string, options: CoreIpcExecuteOptions): Promise<CoreIpcToolReply> {
  if (deckId === 'loop-b' || deckId === 'right' || deckId === 'B') {
    return { success: false, error: DECK_B_RETIRED_MESSAGE, errorCode: DECK_B_RETIRED_CODE, message: DECK_B_RETIRED_MESSAGE };
  }
  return coreIpcViaTool('audio_set_output_device', { deviceId }, options);
}
