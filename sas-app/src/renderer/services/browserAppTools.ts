/**
 * The app tools an agent can use on Web: the effects of a track or of a panel's bus, and their knobs.
 *
 * Names, arguments and answers are Desktop's (main/tools/fx-rack-tools.ts, main/tools/core/core-api-gap-handlers.ts), and a
 * track is found by Desktop's resolver, so one agent works on both. Web adds `panel`, for the effects on a panel's bus. Every
 * change goes through the call the panel's own controls make: saved, heard at once, one Undo step (an effect added at a slot
 * is two, as on Desktop: the add and the move).
 */
import { resolveTrack } from '../../main/services/entity-resolver';
import { noSelectorsResult, selectorList, type AnimateToolScene } from '../../main/tools/animate-tool-handlers';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { decodePluginErrorFromIpc } from '../../shared/plugin-error-ipc';
import { PANEL_PLUGIN_IDS, panelNamed } from '../../shared/constants/panel-names';
import { availableWebFx } from './browserPanelFx';
import type { PluginAppTool, PluginAppToolResult } from '../../shared/types/plugin-sdk.types';

export interface AppToolsHost {
  /** The tracks of the active scene, or null when no scene is open. */
  scene(): { id: string; tracks: ReadonlyArray<{ id: string; name: string; role: string | null; pluginId: string }> } | null;
  /** A call of the panel that owns the track or the bus. */
  invoke(pluginId: string, method: string, args: unknown[]): Promise<unknown>;
}

/** `changes` holds what Desktop's tools put there; `data` is the same, where the SDK's type has it. */
type Result = PluginAppToolResult & { changes?: Record<string, unknown> };
type Params = Readonly<Record<string, unknown>>;

const PLACE = {
  track: { type: 'string', description: 'Track id or name. Leave out when you pass panel.' },
  panel: { type: 'string', description: `The effects on a panel's bus instead of a track's: ${Object.keys(PANEL_PLUGIN_IDS).join(' | ')}` },
} as const;
const SLOT = { type: 'number', description: '0-based slot of the effect, from fx_list_plugins' } as const;
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): PluginAppTool =>
  ({ name, description, scope: 'scene', inputSchema: { type: 'object', properties, required } });

const TOOLS: readonly PluginAppTool[] = [
  tool('list_effects', 'List the effects Web Studio has: the pluginIds fx_add_plugin takes.',
    { query: { type: 'string', description: 'Only effects whose name holds these letters' } }),
  tool('fx_list_plugins', 'List the effects on a track, or on a panel\'s bus, in the order the sound passes them.', PLACE),
  tool('fx_add_plugin', 'Add an effect to a track or a panel\'s bus, at the end or at a slot.',
    { ...PLACE, pluginId: { type: 'string', description: 'From list_effects' }, index: { ...SLOT, description: 'Slot to put it in. Omit for the end.' } }, ['pluginId']),
  tool('fx_remove_plugin', 'Remove one effect.', { ...PLACE, pluginIndex: SLOT }, ['pluginIndex']),
  tool('fx_set_bypass', 'Bypass one effect, or turn it on again. Its knobs are kept.',
    { ...PLACE, pluginIndex: SLOT, bypass: { type: 'boolean', description: 'true to bypass, false to turn on' } }, ['pluginIndex', 'bypass']),
  tool('fx_move_plugin', 'Move one effect to another slot.', { ...PLACE, fromIndex: SLOT, toIndex: SLOT }, ['fromIndex', 'toIndex']),
  tool('fx_list_params', 'List the knobs of one effect: index, name, value, min, max and unit. Use it before fx_set_param.',
    { ...PLACE, pluginIndex: SLOT }, ['pluginIndex']),
  tool('fx_set_param', 'Set one knob of one effect. The value is in the knob\'s own unit and range, as fx_list_params gives them; past an end, the end is used.',
    { ...PLACE, pluginIndex: SLOT, paramIndex: { type: 'number', description: '0-based knob, from fx_list_params' }, value: { type: 'number', description: 'In the knob\'s unit' } },
    ['pluginIndex', 'paramIndex', 'value']),
];

/** The panel calls of a track's effects, and of a bus's. */
const CALLS = {
  track: {
    list: 'getTrackExternalFx', add: 'loadTrackExternalFx', remove: 'removeTrackExternalFx', enable: 'setTrackExternalFxEnabled',
    move: 'moveTrackExternalFx', params: 'getTrackExternalFxParams', set: 'setTrackExternalFxParam',
  },
  bus: {
    list: 'getPanelBusState', add: 'loadPanelBusFx', remove: 'removePanelBusFx', enable: 'setPanelBusFxEnabled',
    move: 'movePanelBusFx', params: 'getPanelBusFxParams', set: 'setPanelBusFxParam',
  },
} as const;
type FxCall = keyof typeof CALLS.track;

/** Where the effects are, its words, and the ids an answer names it by. */
interface Place { kind: keyof typeof CALLS; pluginId: string; id: string; name: string; ids: Record<string, string> }
type Entry = { index: number; pluginId: string; name: string };

class Refused extends Error {
  constructor(message: string, readonly code: string) { super(message); }
}

const slot = (params: Params, key: string): number => {
  const value = params[key];
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  throw new Refused(`${key} must be a 0-based integer`, 'bad_index');
};

type SceneTrack = NonNullable<ReturnType<AppToolsHost['scene']>>['tracks'][number];
/** The one track the words name, by Desktop's resolver. More than one is asked back, never guessed. */
function trackNamed(tracks: readonly SceneTrack[], words: string): SceneTrack {
  const found = resolveTrack({ selector: words }, tracks.map(({ id, name, role }) => ({ id, name, role })));
  if (found.status === 'ambiguous') {
    const names = (found.candidates ?? []).map(({ candidate }) => `${candidate.name} (${candidate.id})`).join(', ');
    throw new Refused(`"${words}" could be: ${names}. Pass the id.`, 'clarification_needed');
  }
  const track = tracks.find(({ id }) => id === found.match?.id);
  if (!track) throw new Refused(`Track not found in this scene: ${words}`, 'track_not_found');
  return track;
}

/** Where Desktop's Animate tools find the scene and its tracks on Web. */
export function animateToolScene(scene: AppToolsHost['scene']): AnimateToolScene {
  const refused = (action: string, code: string, message: string): { ok: false; errorResult: OperationResult } =>
    ({ ok: false, errorResult: { success: false, action, message, error: code } });
  return {
    async scene(action) {
      const id = scene()?.id;
      return id ? { ok: true, projectId: '', sceneId: id } : refused(action, 'no_scene', 'The project has no scene: create one first');
    },
    async resolve(raw, action) {
      const words = selectorList(raw);
      if (words.length === 0) return noSelectorsResult(action);
      try {
        const tracks = words.map((one) => trackNamed(scene()?.tracks ?? [], one));
        return { ok: true, dbIds: tracks.map(({ id }) => id), names: tracks.map(({ name }) => name) };
      } catch (error: unknown) {
        if (error instanceof Refused) return refused(action, error.code, error.message);
        throw error;
      }
    },
  };
}

export class BrowserAppTools {
  constructor(private readonly host: AppToolsHost) {}

  list(options?: { scope?: string }): PluginAppTool[] {
    return options?.scope === 'project' ? [] : TOOLS.map((one) => ({ ...one }));
  }

  has(name: string): boolean { return TOOLS.some((one) => one.name === name); }

  async run(action: string, raw: unknown): Promise<Result> {
    const params: Params = raw !== null && typeof raw === 'object' ? raw as Params : {};
    try {
      const { message, changes } = await this.act(action, params);
      return { success: true, action, message, changes, data: changes };
    } catch (error: unknown) {
      const code = error instanceof Refused ? error.code : 'fx_call_failed';
      return { success: false, action, message: error instanceof Error ? error.message : String(error), error: code };
    }
  }

  private async act(action: string, params: Params): Promise<{ message: string; changes: Record<string, unknown> }> {
    if (action === 'list_effects') return this.effects(params.query);
    const place = this.place(params);
    const at = place.name;
    switch (action) {
      case 'fx_list_plugins': {
        const plugins = await this.chain(place);
        return { message: `${plugins.length} effect(s) on ${at}`, changes: { ...place.ids, plugins } };
      }
      case 'fx_add_plugin': {
        const to = params.index === undefined ? null : slot(params, 'index');
        if (typeof params.pluginId !== 'string' || !params.pluginId.trim()) throw new Refused('pluginId is required: see list_effects', 'missing_plugin_id');
        const count = (await this.chain(place)).length;
        // Checked before anything is added, so a wrong slot adds nothing.
        if (to !== null && to > count) throw new Refused(`There is no slot ${to}: ${at} has ${count} effect(s)`, 'bad_index');
        const added = await this.call<Entry>(place, 'add', params.pluginId.trim());
        if (to !== null && to !== added.index) await this.call(place, 'move', added.index, to);
        const pluginIndex = to ?? added.index;
        return { message: `Added ${added.name} to ${at} at slot ${pluginIndex}`, changes: { ...place.ids, pluginIndex, pluginId: added.pluginId, name: added.name } };
      }
      case 'fx_remove_plugin': {
        const removedIndex = slot(params, 'pluginIndex');
        await this.call(place, 'remove', removedIndex);
        return { message: `Removed slot ${removedIndex} from ${at}`, changes: { ...place.ids, removedIndex } };
      }
      case 'fx_set_bypass': {
        const pluginIndex = slot(params, 'pluginIndex');
        if (typeof params.bypass !== 'boolean') throw new Refused('bypass must be true or false', 'bad_bypass');
        await this.call(place, 'enable', pluginIndex, !params.bypass);
        return { message: `${params.bypass ? 'Bypassed' : 'Enabled'} slot ${pluginIndex} on ${at}`, changes: { ...place.ids, pluginIndex, enabled: !params.bypass } };
      }
      case 'fx_move_plugin': {
        const [fromIndex, toIndex] = [slot(params, 'fromIndex'), slot(params, 'toIndex')];
        await this.call(place, 'move', fromIndex, toIndex);
        return { message: `Moved slot ${fromIndex} to ${toIndex} on ${at}`, changes: { ...place.ids, fromIndex, toIndex } };
      }
      case 'fx_list_params': {
        const pluginIndex = slot(params, 'pluginIndex');
        const { name, params: parameters } = await this.call<{ name: string; params: unknown[] }>(place, 'params', pluginIndex);
        return { message: `${name} on ${at} has ${parameters.length} knob(s)`, changes: { ...place.ids, pluginIndex, parameters } };
      }
      case 'fx_set_param': {
        const [pluginIndex, paramIndex] = [slot(params, 'pluginIndex'), slot(params, 'paramIndex')];
        if (typeof params.value !== 'number' || !Number.isFinite(params.value)) throw new Refused('value must be a finite number', 'bad_value');
        const { param } = await this.call<{ param: { name: string; value: number; unit: string } }>(place, 'set', pluginIndex, paramIndex, params.value);
        return {
          message: `Set ${param.name} of slot ${pluginIndex} on ${at} to ${param.value}${param.unit && ` ${param.unit}`}`,
          changes: { ...place.ids, pluginIndex, paramIndex, value: param.value },
        };
      }
      default: throw new Refused(`Tool "${action}" is not registered`, 'unknown_tool');
    }
  }

  private effects(query: unknown): { message: string; changes: Record<string, unknown> } {
    const all = availableWebFx();
    const words = typeof query === 'string' ? query.trim().toLowerCase() : '';
    const effects = all.filter(({ name }) => name.toLowerCase().includes(words));
    return { message: `${effects.length} effect(s)`, changes: { effects, count: effects.length, total: all.length, notReady: false } };
  }

  private async chain(place: Place): Promise<Array<Entry & { id: string }>> {
    const answer = await this.call<Entry[] | { fx: Entry[] }>(place, 'list');
    return (Array.isArray(answer) ? answer : answer.fx).map((fx) => ({ ...fx, id: fx.pluginId }));
  }

  private async call<T>(place: Place, what: FxCall, ...args: unknown[]): Promise<T> {
    const answer = await this.host.invoke(place.pluginId, CALLS[place.kind][what], [place.id, ...args]);
    const refused = decodePluginErrorFromIpc(answer);
    if (refused) throw new Refused(refused.message, refused.code);
    const failed = answer as { success?: boolean; error?: string } | null;
    if (failed?.success === false) throw new Refused(failed.error ?? 'The change was not made', 'fx_call_failed');
    return answer as T;
  }

  private place(params: Params): Place {
    const scene = this.host.scene();
    if (!scene) throw new Refused('The project has no scene: create one first', 'no_scene');
    const track = typeof params.track === 'string' ? params.track.trim() : '';
    if (params.panel !== undefined) {
      if (track) throw new Refused('Pass track or panel, not both', 'ambiguous_place');
      const named = panelNamed(params.panel);
      if (!named) throw new Refused(`Unknown panel "${String(params.panel)}". Panels: ${Object.keys(PANEL_PLUGIN_IDS).join(', ')}`, 'unknown_panel');
      return { kind: 'bus', pluginId: named.pluginId, id: scene.id, name: `the ${named.panel} bus`, ids: { panel: named.panel, sceneId: scene.id } };
    }
    if (!track) throw new Refused('Pass track="<name or id>", or panel for the effects on a panel\'s bus', 'missing_track');
    const owner = trackNamed(scene.tracks, track);
    return { kind: 'track', pluginId: owner.pluginId, id: owner.id, name: `'${owner.name}'`, ids: { trackId: owner.id, trackName: owner.name } };
  }
}
