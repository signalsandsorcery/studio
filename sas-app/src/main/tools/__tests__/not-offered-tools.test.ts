/** A tool that changes nothing a musician hears is in no list and no search an agent can ask for, and still answers a direct call. */
import { ToolRegistry } from '../../services/tool-registry';
import { toolSearchDefinition } from '../../services/tool-search';
import { clipLauncherTools } from '../clip-launcher-tools';
import { deckLoadTools } from '../deck-load-tools';

const HIDDEN = ['deck_unload', 'clip_launcher_set_quantisation'];
const registry = ToolRegistry.getInstance();
beforeAll(() => { for (const tool of [...deckLoadTools, ...clipLauncherTools]) registry.register(tool); });

it('no list offers them, however it is asked; their neighbours are there', () => {
  for (const opts of [{}, { includeDeferred: true }, { includeDeferred: true, includeUnavailable: true }, { includeDeferred: true, scope: 'project' as const }]) {
    const names = registry.listTools(opts).map((t) => t.name);
    expect(names.filter((n) => HIDDEN.includes(n))).toEqual([]);
  }
  expect(registry.listTools({ includeDeferred: true }).map((t) => t.name)).toEqual(expect.arrayContaining(['deck_load_scene', 'clip_launcher_set_enabled']));
});

it('a search for their very name does not find them', async () => {
  const found = async (query: string) => ((await toolSearchDefinition.handler({ query })).changes!.matches as Array<{ name: string }>).map((t) => t.name);
  for (const name of HIDDEN) expect(await found(name)).not.toContain(name);
  expect(await found('deck_load_scene')).toContain('deck_load_scene');
});

it('a direct call answers that nothing was changed', async () => {
  for (const [name, params] of [['deck_unload', {}], ['clip_launcher_set_quantisation', { type: 'bar' }]] as const) {
    const answer = await registry.get(name)!.handler(params);
    expect(answer).toMatchObject({ success: true, action: name, changes: {} });
    expect(answer.message).toMatch(/^Nothing was changed: /);
  }
});
