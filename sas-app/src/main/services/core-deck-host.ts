/**
 * S-642 (D-499 headless parity): the panel host's deck and transport methods on a project of the engine core
 * (`deckPlay`, `deckStop`, `getTransportState`, SDK 2.9.0), joined to core-host-methods.ts `CORE_HOST_HANDLERS`.
 *
 * A panel's deck call is the Play / Stop button's (the renderer host bridges it to the deck IPC, renderer-plugin-host.ts):
 * `runDeckPlay` (the freeze, render-lock and in-flight-render refusals, then the core's deck wire, deck B included) and
 * `stopDeck`. The transport read is the legacy body's: `transport.getState`, which the core answers in C++'s shape
 * (clock A: deck B's player runs beside it, as the legacy engine's SimpleLoopPlayer runs beside its transport).
 */

import { PluginError, type PluginMetronomeState, type PluginTransportState } from '../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import type { CoreHostHandler } from './core-host-methods';
import { getCurrentCoreProject } from './core-project-state';
import { DomainEventBus } from './domain-event-bus';
import { METRONOME_SETTING_KEY, MetronomeError, getMetronome as readEngineMetronome, setMetronome as writeEngineMetronome } from './metronome';

function deckIdArg(v: unknown): string | null {
  return v === 'loop-a' || v === 'loop-b' ? v : null;
}

const deckPlay: CoreHostHandler = async (_call, args): Promise<{ success: boolean; error?: string; code?: string }> => {
  const deckId = deckIdArg(args[0]);
  if (!deckId) return { success: false, error: `deckId must be "loop-a" or "loop-b", got ${String(args[0])}` };
  const contentId = typeof args[1] === 'string' && args[1] !== '' ? args[1] : undefined;
  // the SDK still advertises 'transition'; the app's deck surface is scene-only (renderer-plugin-host.ts)
  const contentType = args[2] === 'scene' ? ('scene' as const) : undefined;
  const { runDeckPlay } = await import('../ipc-handlers/deck');
  const r = await runDeckPlay({ deckId, ...(contentId ? { contentId } : {}), ...(contentType ? { contentType } : {}) });
  return { success: r.success, ...(r.error !== undefined ? { error: r.error } : {}), ...(r.code !== undefined ? { code: r.code } : {}) };
};

const deckStop: CoreHostHandler = async (_call, args): Promise<{ success: boolean; error?: string; code?: string }> => {
  const deckId = deckIdArg(args[0]);
  if (!deckId) return { success: false, error: `deckId must be "loop-a" or "loop-b", got ${String(args[0])}` };
  const [{ stopDeck }, { runUserIntent, userProvenance }] = await Promise.all([import('./deck-stop-service'), import('./user-intent')]);
  // the panel's Stop is the user's (a ui.* command's actor carries through), as the Stop button's deck:stop
  const r = await runUserIntent('deck:stop', { deckId }, () => stopDeck(deckId, userProvenance()));
  // D-674: a loop-b stop is refused (DECK_B_RETIRED); the code carries through, as deckPlay's does
  return { success: r.success, ...(r.error !== undefined ? { error: r.error } : {}), ...(r.code !== undefined ? { code: r.code } : {}) };
};

const STOPPED: PluginTransportState = { isPlaying: false, isPaused: false, bpm: 120, position: 0, timeSignature: '4/4' };

const getTransportState: CoreHostHandler = async (): Promise<PluginTransportState> => {
  try {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    const r = await (await getSharedEngine()).transportGetState();
    if (!r.ok || !r.data) return { ...STOPPED };
    const s = r.data;
    return { isPlaying: s.isPlaying, isPaused: s.isPaused, bpm: s.bpm, position: s.position, timeSignature: `${s.timeSignatureNumerator}/${s.timeSignatureDenominator}` };
  } catch {
    return { ...STOPPED };
  }
};

const getMetronome: CoreHostHandler = async (call): Promise<PluginMetronomeState> => {
  if (getCurrentCoreProject()?.id !== call.projectRef) throw new PluginError('NO_PROJECT', 'The metronome read belongs to another project.');
  try {
    return await readEngineMetronome();
  } catch (err) {
    throw new PluginError('ENGINE_ERROR', err instanceof Error ? err.message : String(err));
  }
};

const setMetronome: CoreHostHandler = async (call, [enabled]): Promise<PluginMetronomeState> => {
  if (getCurrentCoreProject()?.id !== call.projectRef) throw new PluginError('NO_PROJECT', 'The metronome switch belongs to another project.');
  try {
    const state = await writeEngineMetronome(enabled);
    DomainEventBus.getInstance().emit(makeDomainEvent('settings:changed', { key: METRONOME_SETTING_KEY }));
    return state;
  } catch (err) {
    if (err instanceof MetronomeError) {
      const code = err.code === 'INVALID_PARAMS'
        ? 'VALIDATION_ERROR'
        : err.code === 'METRONOME_UNAVAILABLE'
          ? 'NOT_IMPLEMENTED'
          : 'ENGINE_ERROR';
      throw new PluginError(code, err.message);
    }
    throw new PluginError('ENGINE_ERROR', err instanceof Error ? err.message : String(err));
  }
};

/** The deck and transport host methods' core handlers. */
export const CORE_DECK_HOST_HANDLERS: Readonly<Record<string, CoreHostHandler>> = {
  deckPlay,
  deckStop,
  getTransportState,
  getMetronome,
  setMetronome,
};
