/** The tools an agent has on Web, through the real shim: it finds a track by its name, reads its effects' knobs and sets one. */
import { describe, expect, it } from '@jest/globals';
import { loadBrowserShim } from './loadBrowserShim';

const CHAT = '@signalsandsorcery/chat-plugin';
const BASS = '@signalsandsorcery/bass-generator';
interface Answer { success: boolean; error?: string; message?: string; data?: unknown; changes?: Record<string, unknown> }
interface ShimApi {
  undo: { undo(): Promise<unknown> };
  pluginHost: { invoke(plugin: string, method: string, args?: unknown[]): Promise<unknown> };
}

async function open() {
  const api = loadBrowserShim<ShimApi>();
  const tool = (name: string, params: Record<string, unknown> = {}) =>
    api.pluginHost.invoke(CHAT, 'executeAppTool', [name, params]) as Promise<Answer>;
  const make = async (name: string) => (await api.pluginHost.invoke(BASS, 'createTrack', [{ name, role: 'bass' }]) as { id: string }).id;
  const value = async (place: Record<string, unknown>, knob: number) =>
    ((await tool('fx_list_params', { ...place, pluginIndex: 0 })).changes?.parameters as Array<{ value: number }>)[knob].value;
  return { api, tool, make, value };
}

describe('Web: an agent works on effects', () => {
  it('is offered the tools under Desktop\'s names, each with what it needs', async () => {
    const { api } = await open();
    const tools = await api.pluginHost.invoke(CHAT, 'listAppTools', [{ scope: 'scene' }]) as Array<{ name: string; inputSchema: { required: string[] } }>;
    expect(tools.map(({ name }) => name)).toEqual(['list_effects', 'fx_list_plugins', 'fx_add_plugin', 'fx_remove_plugin', 'fx_set_bypass',
      'fx_move_plugin', 'fx_list_params', 'fx_set_param', 'dsl_animate_list', 'dsl_animate_add', 'dsl_animate_update', 'dsl_animate_remove', 'export_audio']);
    expect(tools.find(({ name }) => name === 'fx_set_param')?.inputSchema.required).toEqual(['pluginIndex', 'paramIndex', 'value']);
  });

  it.each([['a track', { track: 'low end' }], ['a panel\'s bus', { panel: 'bass' }]])('sets a knob on %s, and one Undo takes it back', async (_, place) => {
    const { api, tool, make, value } = await open();
    await make('Low End');
    const effects = (await tool('list_effects', { query: 'eq' })).changes?.effects as Array<{ pluginId: string }>;
    expect(await tool('fx_add_plugin', { ...place, pluginId: effects[0].pluginId })).toMatchObject({ success: true, changes: { pluginIndex: 0 } });
    expect((await tool('fx_list_params', { ...place, pluginIndex: 0 })).changes?.parameters).toEqual(
      expect.arrayContaining([0, 1, 2].map((index) => ({ index, name: ['Low', 'Mid', 'High'][index], value: 0, min: -24, max: 24, unit: 'dB' }))));
    await tool('fx_set_param', { ...place, pluginIndex: 0, paramIndex: 1, value: -6 });
    // Two settings of one knob are two steps, however quickly an agent makes them.
    expect(await tool('fx_set_param', { ...place, pluginIndex: 0, paramIndex: 1, value: -99 })).toMatchObject({ success: true, changes: { value: -24 } });
    expect(await value(place, 1)).toBe(-24);
    await api.undo.undo();
    expect(await value(place, 1)).toBe(-6);
  });

  it('adds at a slot, moves, bypasses and removes', async () => {
    const { tool, make } = await open();
    const track = await make('Low End');
    const names = async () => ((await tool('fx_list_plugins', { track })).changes?.plugins as Array<{ id: string; enabled: boolean }>)
      .map(({ id, enabled }) => `${id}${enabled ? '' : ' off'}`);
    await tool('fx_add_plugin', { track, pluginId: 'web-reverb' });
    await tool('fx_add_plugin', { track, pluginId: 'web-limiter', index: 0 });
    expect(await names()).toEqual(['web-limiter', 'web-reverb']);
    await tool('fx_move_plugin', { track, fromIndex: 0, toIndex: 1 });
    await tool('fx_set_bypass', { track, pluginIndex: 1, bypass: true });
    expect(await names()).toEqual(['web-reverb', 'web-limiter off']);
    await tool('fx_remove_plugin', { track, pluginIndex: 0 });
    expect(await names()).toEqual(['web-limiter off']);
  });

  it('refuses in words, and changes nothing', async () => {
    const { tool, make } = await open();
    await make('Low');
    await make('Low');
    await make('Sub');
    await tool('fx_add_plugin', { track: 'Sub', pluginId: 'web-eq-3band' });
    const before = await tool('fx_list_params', { track: 'Sub', pluginIndex: 0 });
    const eq = { track: 'Sub', pluginIndex: 0, paramIndex: 0, value: 3 };
    for (const [name, params, error] of [
      ['fx_set_param', { ...eq, track: undefined }, 'missing_track'],
      ['fx_set_param', { ...eq, track: 'Violins' }, 'track_not_found'],
      ['fx_set_param', { ...eq, track: 'Low' }, 'clarification_needed'],
      ['fx_set_param', { ...eq, panel: 'bass' }, 'ambiguous_place'],
      ['fx_list_plugins', { panel: 'constructor' }, 'unknown_panel'],
      ['fx_set_param', { ...eq, pluginIndex: 4 }, 'NO_FX'],
      ['fx_set_param', { ...eq, pluginIndex: '0' }, 'bad_index'],
      ['fx_set_param', { ...eq, paramIndex: 3 }, 'VALIDATION_ERROR'],
      ['fx_set_param', { ...eq, value: 'loud' }, 'bad_value'],
      ['fx_add_plugin', { track: 'Sub', pluginId: 'web-reverb', index: 5 }, 'bad_index'],
      ['fx_add_plugin', { track: 'Sub', pluginId: 'Serum' }, 'PLUGIN_NOT_FOUND'],
    ] as const) {
      expect({ params, ...(await tool(name, params)) }).toMatchObject({ params, success: false, error, message: expect.stringMatching(/\w/) });
    }
    expect(await tool('fx_list_params', { track: 'Sub', pluginIndex: 0 })).toEqual(before);
    expect((await tool('fx_list_plugins', { track: 'Sub' })).changes?.plugins).toHaveLength(1);
  });
});
