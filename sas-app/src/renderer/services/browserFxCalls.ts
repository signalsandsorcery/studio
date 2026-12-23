// The effect calls of a panel, one rule for its bus and for its tracks: what each does to a saved chain, what it refuses,
// and what the open controls write (components/WebFxEditor.tsx).
import { PLUGIN_ERROR_IPC_KEY, type PluginErrorIpcEnvelope } from '../../shared/plugin-error-ipc';
import { showFxEditor } from './browserFxEditor';
import {
  addPanelFx, enablePanelFx, MAX_PANEL_FX, movePanelFx, panelFxEntries, removePanelFx, setPanelFxParam, webFxSpec, type PanelFx,
} from './browserPanelFx';

export type FxEdit = 'load' | 'remove' | 'enable' | 'move' | 'edit';
/** Each call that edits a bus's chain. */
export const BUS_FX_CALLS: ReadonlyMap<string, FxEdit> = new Map([
  ['loadPanelBusFx', 'load'], ['removePanelBusFx', 'remove'], ['setPanelBusFxEnabled', 'enable'], ['movePanelBusFx', 'move'],
  ['showPanelBusFxEditor', 'edit'],
]);
/** Each call that edits a track's chain. */
export const TRACK_FX_CALLS: ReadonlyMap<string, FxEdit> = new Map([
  ['loadTrackExternalFx', 'load'], ['removeTrackExternalFx', 'remove'], ['setTrackExternalFxEnabled', 'enable'],
  ['moveTrackExternalFx', 'move'], ['showTrackExternalFxEditor', 'edit'],
]);
const LABELS: Readonly<Record<Exclude<FxEdit, 'edit'>, string>> = {
  load: 'Add effect', remove: 'Remove effect', enable: 'Switch effect on or off', move: 'Move effect',
};

export interface FxChainPlace {
  /** The chain as it is saved now, or null when its scene or track is gone or another project is open. */
  read: () => PanelFx[] | null;
  /** Save a chain as one Undo step. Values with one `drag` that follow each other quickly, or in one press, join. */
  save: (chain: PanelFx[], label: string, drag?: string, press?: string) => Promise<{ success: boolean }>;
}

export const refusedFxCall = (method: string, code: string, message: string): PluginErrorIpcEnvelope =>
  ({ [PLUGIN_ERROR_IPC_KEY]: { code, message, details: { method } } });

/** One effect call. `args` are the call's own, after its scene or track. */
export async function fxCall(edit: FxEdit, method: string, args: readonly unknown[], place: FxChainPlace): Promise<unknown> {
  const chain = place.read();
  if (!chain) return refusedFxCall(method, 'NOT_FOUND', 'This scene or track is not in the project');
  const index = args[0];
  if (edit === 'load') {
    const next = addPanelFx(chain, index);
    if (!next) {
      return webFxSpec(index) ? refusedFxCall(method, 'FX_LIMIT', `There is room for ${MAX_PANEL_FX} effects here`)
        : refusedFxCall(method, 'PLUGIN_NOT_FOUND', `Not an effect Web Studio has: ${String(index)}`);
    }
    const saved = await place.save(next, LABELS.load);
    return saved.success ? panelFxEntries(next)[next.length - 1] : saved;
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
        const next = read() && setPanelFxParam(place.read() ?? [], index, key, value);
        return next ? (await place.save(next, 'Change effect', `${index}\u0000${key}`, press)).success : false;
      },
    });
    return { success: true };
  }
  let next: PanelFx[] | null = null;
  if (edit === 'remove') next = removePanelFx(chain, index);
  else if (edit === 'move') next = movePanelFx(chain, index, args[1]);
  else if (typeof args[1] === 'boolean') next = enablePanelFx(chain, index, args[1]);
  return next ? place.save(next, LABELS[edit]) : noFx;
}
