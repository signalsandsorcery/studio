// The effect calls of a panel, one rule for its bus and for its tracks: what each does to a saved chain, what it refuses,
// and what the open controls write (components/WebFxEditor.tsx).
import { PLUGIN_ERROR_IPC_KEY, type PluginErrorIpcEnvelope } from '../../shared/plugin-error-ipc';
import { showFxEditor } from './browserFxEditor';
import {
  addPanelFx, enablePanelFx, MAX_PANEL_FX, movePanelFx, panelFxEntries, panelFxParams, removePanelFx, setPanelFxParam, webFxSpec, type PanelFx,
} from './browserPanelFx';

export type FxEdit = 'load' | 'remove' | 'enable' | 'move' | 'edit' | 'params' | 'set';
/** Each call that edits a bus's chain. */
export const BUS_FX_CALLS: ReadonlyMap<string, FxEdit> = new Map([
  ['loadPanelBusFx', 'load'], ['removePanelBusFx', 'remove'], ['setPanelBusFxEnabled', 'enable'], ['movePanelBusFx', 'move'],
  ['showPanelBusFxEditor', 'edit'], ['getPanelBusFxParams', 'params'], ['setPanelBusFxParam', 'set'],
]);
/** Each call that edits a track's chain. */
export const TRACK_FX_CALLS: ReadonlyMap<string, FxEdit> = new Map([
  ['loadTrackExternalFx', 'load'], ['removeTrackExternalFx', 'remove'], ['setTrackExternalFxEnabled', 'enable'],
  ['moveTrackExternalFx', 'move'], ['showTrackExternalFxEditor', 'edit'],
  ['getTrackExternalFxParams', 'params'], ['setTrackExternalFxParam', 'set'],
]);
const LABELS: Readonly<Record<Exclude<FxEdit, 'edit' | 'params'>, string>> = {
  load: 'Add effect', remove: 'Remove effect', enable: 'Switch effect on or off', move: 'Move effect', set: 'Change effect',
};

/** What an edit makes of the chain it finds, or null when what it edits is not there. */
export type FxChange = (chain: PanelFx[]) => PanelFx[] | null;

export interface FxChainPlace {
  /** The chain as it is saved now, or null when its scene or track is gone or another project is open. */
  read: () => PanelFx[] | null;
  /**
   * Change the chain as one Undo step. `change` gets the chain when its turn to save comes, so two edits made at once are
   * both kept. Values with one `drag` that follow each other quickly, or in one press, join. Answers the saved chain, or
   * null when `change` made none.
   */
  save: (change: FxChange, label: string, drag?: string, press?: string) => Promise<{ success: boolean; chain?: PanelFx[] | null; error?: string }>;
}

export const refusedFxCall = (method: string, code: string, message: string): PluginErrorIpcEnvelope =>
  ({ [PLUGIN_ERROR_IPC_KEY]: { code, message, details: { method } } });

/** One effect call. `args` are the call's own, after its scene or track. */
export async function fxCall(edit: FxEdit, method: string, args: readonly unknown[], place: FxChainPlace): Promise<unknown> {
  const chain = place.read();
  if (!chain) return refusedFxCall(method, 'NOT_FOUND', 'This scene or track is not in the project');
  const index = args[0];
  if (edit === 'load') {
    if (!webFxSpec(index)) return refusedFxCall(method, 'PLUGIN_NOT_FOUND', `Not an effect Web Studio has: ${String(index)}`);
    const saved = await place.save((now) => addPanelFx(now, index), LABELS.load);
    if (!saved.success) return saved;
    return saved.chain ? panelFxEntries(saved.chain)[saved.chain.length - 1]
      : refusedFxCall(method, 'FX_LIMIT', `There is room for ${MAX_PANEL_FX} effects here`);
  }
  const noFx = refusedFxCall(method, 'NO_FX', 'There is no such effect here');
  if (edit === 'edit') {
    const shown = typeof index === 'number' ? chain[index] : undefined;
    if (typeof index !== 'number' || !shown) return noFx;
    const read = (): PanelFx | null => {
      const fx = place.read()?.[index];
      return fx?.pluginId === shown.pluginId ? fx : null;
    };
    showFxEditor({
      read,
      set: async (key, value, press) => {
        const saved = await place.save(
          (now) => (now[index]?.pluginId === shown.pluginId ? setPanelFxParam(now, index, key, value) : null),
          'Change effect', `${index}\u0000${key}`, press);
        return saved.success && Boolean(saved.chain);
      },
    });
    return { success: true };
  }
  const held = typeof index === 'number' ? chain[index] : undefined;
  if (edit === 'params') return held ? { name: webFxSpec(held.pluginId)?.name ?? held.pluginId, params: panelFxParams(held) } : noFx;
  if (edit === 'set') {
    const [, knob, value] = args;
    if (typeof index !== 'number' || !held) return noFx;
    const key = typeof knob === 'number' ? webFxSpec(held.pluginId)?.params[knob]?.key : undefined;
    if (key === undefined || typeof value !== 'number' || !Number.isFinite(value)) {
      return refusedFxCall(method, 'VALIDATION_ERROR', key === undefined ? 'There is no such knob on this effect' : 'The value must be a number');
    }
    const saved = await place.save(
      (now) => (now[index]?.pluginId === held.pluginId ? setPanelFxParam(now, index, key, value) : null), LABELS.set);
    if (!saved.success) return { success: false, error: saved.error };
    const fx = saved.chain?.[index];
    return fx ? { success: true, param: panelFxParams(fx)[knob as number] } : noFx;
  }
  const changes: Record<'remove' | 'move' | 'enable', FxChange> = {
    remove: (now) => removePanelFx(now, index),
    move: (now) => movePanelFx(now, index, args[1]),
    enable: (now) => (typeof args[1] === 'boolean' ? enablePanelFx(now, index, args[1]) : null),
  };
  const saved = await place.save(changes[edit], LABELS[edit]);
  if (!saved.success) return { success: false, error: saved.error };
  return saved.chain ? { success: true } : noFx;
}
