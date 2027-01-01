/** @jest-environment node */
/**
 * Panels made by somebody else, as files in a real plugins folder: what loads, what the list says of what does not, and
 * what the page is served. The first plugin has the shape of the public template: it exports its class and names no
 * `renderer`. (React and the SDK, which its folder does not have, come from plugin-host-modules: its own test.)
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let mockFolder = '';
jest.mock('../../../shared/paths', () => ({ ...jest.requireActual('../../../shared/paths'), pluginsDirUnder: () => mockFolder }));
jest.mock('../plugin-host-impl', () => ({ PluginHostImpl: class { _setCapabilities(): void {} } }));
jest.mock('../plugin-enabled-store', () => ({ getPersistedEnabled: () => null, setPersistedEnabled: jest.fn() }));
let mockServe: (request: { url: string }) => Response;
jest.mock('electron', () => ({ protocol: { handle: (_: string, handler: typeof mockServe) => { mockServe = handler; } }, net: { fetch: (url: string) => new Response(`file ${url}`) } }));

import { applyPluginEnabled } from '../plugin-enable-service';
import { loadAllPlugins, removePlugin } from '../plugin-loader';
import { registerPluginProtocol } from '../plugin-protocol';
import { PluginRegistry } from '../plugin-registry';
import { contributeAgentSkills, SkillLoader, withdrawAgentSkills } from '../skill-loader';
import { panelUrl } from '../../../shared/plugin-panel-url';

const registry = PluginRegistry.getInstance();
const body = (id: string, more = ''): string => `
  class HelloWorldPlugin {
    constructor() { this.id = '${id}'; }
    async activate(host) { this.host = host; }
    async deactivate() { this.host = null; }
    getUIComponent() { return () => null; }
    getSettingsSchema() { return null; }
    ${more}
  }`;
const template = (id: string, more = ''): string => `${body(id, more)}
  exports.HelloWorldPlugin = HelloWorldPlugin; exports.default = HelloWorldPlugin;`;

function put(folder: string, manifest: unknown, main?: string): string {
  const at = path.join(mockFolder, folder);
  fs.mkdirSync(path.join(at, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(at, 'plugin.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest));
  if (main !== undefined) fs.writeFileSync(path.join(at, 'dist/index.js'), main);
  return at;
}
const manifest = (id: string, more = {}): Record<string, unknown> => ({ id, displayName: `The ${id}`, version: '1.0.0', description: 'x', generatorType: 'midi', main: 'dist/index.js', ...more });
const list = (): Array<[string, string, string | undefined]> => registry.getAllPlugins().map((r) => [r.plugin.id, r.status, r.error]);

beforeEach(() => {
  mockFolder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'panels-')));
  registry.clear();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => fs.rmSync(mockFolder, { recursive: true, force: true }));

it('loads a class, an instance and a class that is only named', async () => {
  put('hello-world', manifest('@my-org/hello-world'), template('@my-org/hello-world'));
  put('@you/instance', manifest('@you/instance'), `${template('@you/instance')} exports.default = new HelloWorldPlugin();`);
  put('named', manifest('named'), `${body('named')} exports.NamedPlugin = HelloWorldPlugin;`);
  await loadAllPlugins();
  expect(list().sort()).toEqual([['@my-org/hello-world', 'active', undefined], ['@you/instance', 'active', undefined], ['named', 'active', undefined]]);
});

it('is not built in because its own file says so', async () => {
  put('says-so', manifest('says-so', { builtIn: true }), template('says-so'));
  await loadAllPlugins();
  expect(registry.get('says-so')?.manifest.builtIn).toBe(false);
});

it('keeps every plugin that can\'t run in the list, with its reason, and never turns it on', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  fs.writeFileSync(path.join(outside, 'plugin.json'), JSON.stringify(manifest('linked')));
  fs.symlinkSync(outside, path.join(mockFolder, 'linked'));
  put('not-built', manifest('not-built'));
  put('throws', manifest('throws'), 'throw Error("no luck")');
  put('no-ui', manifest('no-ui'), 'exports.default = { id: "no-ui", activate() {}, deactivate() {} }');
  put('other-id', manifest('other-id'), template('something-else'));
  put('broken-json', '{ "id": ');
  put('no-version', manifest('no-version', { version: undefined }), template('no-version'));
  fs.mkdirSync(path.join(mockFolder, 'not-a-plugin'));
  await loadAllPlugins();
  const said = Object.fromEntries(list().map(([id, status, error]) => [id, `${status}: ${error}`]));
  expect(Object.keys(said).sort()).toEqual(['broken-json', 'linked', 'no-ui', 'no-version', 'not-built', 'other-id', 'throws']);
  expect(said.linked).toBe('failed: This is a link to another folder, and Studio does not follow it. Copy the folder here instead.');
  expect(said['not-built']).toMatch(/^failed: Plugin entry point not found: .*index\.js$/);
  expect(said.throws).toMatch(/^failed: .*no luck$/);
  expect(said['no-ui']).toMatch(/^failed: .*getUIComponent\(\)/);
  expect(said['other-id']).toMatch(/^failed: .*"something-else".*"other-id"$/);
  expect(said['broken-json']).toMatch(/^failed: plugin\.json can't be read: /);
  expect(said['no-version']).toMatch(/^failed: .*version/);
  await expect(applyPluginEnabled('throws', true)).rejects.toThrow(/can't be turned on.*no luck/);
  expect(registry.get('throws')).toMatchObject({ status: 'failed', enabled: false });

  // Taking a link out of the list leaves what it points to.
  await removePlugin('linked');
  expect(fs.existsSync(path.join(mockFolder, 'linked'))).toBe(false);
  expect(fs.existsSync(path.join(outside, 'plugin.json'))).toBe(true);
  fs.rmSync(outside, { recursive: true });
});

it('does not list a plugin that was removed', async () => {
  const at = put('gone', manifest('gone'), template('gone'));
  put('stays', manifest('stays'), template('stays'));
  await loadAllPlugins();
  await removePlugin('gone');
  expect(fs.existsSync(at)).toBe(false);
  expect(list()).toEqual([['stays', 'active', undefined]]);
});

it('tries a mended plugin again, and leaves the ones that run alone', async () => {
  const at = put('late', manifest('late'));
  put('fine', manifest('fine'), template('fine'));
  await loadAllPlugins();
  const running = registry.get('fine')?.plugin;
  fs.writeFileSync(path.join(at, 'dist/index.js'), template('late'));
  await loadAllPlugins();
  expect(list().sort()).toEqual([['fine', 'active', undefined], ['late', 'active', undefined]]);
  expect(registry.get('fine')?.plugin).toBe(running);
});

it('of two folders with one id, the first by name runs and the second says why it does not', async () => {
  put('a-copy', manifest('twice'), template('twice'));
  put('b-copy', manifest('twice'), template('twice'));
  await loadAllPlugins();
  await loadAllPlugins();
  expect(list()).toEqual([['twice', 'active', undefined], ['twice (b-copy)', 'failed', 'Its id "twice" belongs to another plugin already.']]);
});

it('serves the panel of a scoped id with capitals, as its bundle or as its main file for the page', async () => {
  const main = template('@My-Org/hello');
  put('@My-Org/hello', manifest('@My-Org/hello'), main);
  registerPluginProtocol();
  // What a browser makes of the address of a standard scheme.
  const asked = (url: string): string => { const u = new URL(url.replace('sas-plugin:', 'http:')); return `sas-plugin://${u.host}${u.pathname}${u.search}`; };
  const wrapped = await (await mockServe({ url: asked(panelUrl({ id: '@My-Org/hello', main: './dist/index.js' })) })).text();
  expect(wrapped).toBe(`__SAS_PANEL_FROM_MAIN__("@My-Org/hello", function (module, exports, require) {${main}\n});`);
  const bundle = await (await mockServe({ url: asked(panelUrl({ id: '@My-Org/hello', main: 'x.js', renderer: 'dist/index.js' })) })).text();
  expect(bundle).toMatch(/^file file:.*@My-Org\/hello\/dist\/index\.js$/);
});

it('serves a plugin whose folder has another name than its id, and still nothing outside the folder', async () => {
  put('@my-org/my-plugin', manifest('@my-org/hello-world', { renderer: 'dist/index.js' }), template('@my-org/hello-world'));
  await loadAllPlugins();
  registerPluginProtocol();
  expect(await (await mockServe({ url: panelUrl({ id: '@my-org/hello-world', main: 'x.js', renderer: 'dist/index.js' }) })).text()).toMatch(/@my-org\/my-plugin\/dist\/index\.js$/);
  expect((await mockServe({ url: 'sas-plugin://plugins/@my-org/hello-world/%2e%2e/%2e%2e/%2e%2e/outside.js' })).status).toBe(403);
});

it('lists and loads the agent skills of an active plugin, refuses bad ones aloud, and takes them away with it', async () => {
  const skill = (name: string, text: string): string => `{ name: '${name}', description: 'About ${name}', body: ${JSON.stringify(text)} }`;
  put('knows', manifest('knows'), template('knows', `getSkills() { return [{ id: 'hum', description: 'x', inputSchema: { type: 'object' } }]; }
    getAgentSkills() { return [${skill('humming', 'Hum first.')}, ${skill('acting', 'Call {{action:hum}}.')}, ${skill('Bad Name', 'x')}, ${skill('built-in-one', 'mine')}, ${skill('lost', '{{action:nowhere}}')}]; }`));
  const skills = path.join(mockFolder, 'skills-of-the-app');
  fs.mkdirSync(path.join(skills, 'built-in-one'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'built-in-one', 'SKILL.md'), '---\nname: built-in-one\ndescription: The app\'s\n---\nours\n');
  const loader = new SkillLoader({ rootDir: skills });
  await loader.load();
  await loadAllPlugins();
  expect(loader.listSkills().map(({ name, pluginId }) => [name, pluginId]).sort()).toEqual([['built-in-one', undefined], ['humming', 'knows']]);
  expect(loader.readSkill('humming')?.body).toBe('Hum first.');
  expect(loader.readSkill('built-in-one')?.body.trim()).toBe('ours');
  expect(loader.getIssues().map(({ reason }) => reason)).toEqual([
    "knows: the action 'hum' of getSkills() can't be called: Studio has no way yet to run an action that a plugin brings",
    expect.stringMatching(/^knows: 'acting'.*hum/), expect.stringMatching(/^knows: 'Bad Name'/), expect.stringMatching(/^knows: 'lost'.*nowhere/),
  ]);
  await contributeAgentSkills('other', { getSkills: () => [{ id: 'go', description: 'x', inputSchema: { type: 'object' } }], getAgentSkills: () => [{ name: 'going', description: 'x', body: 'Call {{action:go}}.' }] }, ['plugin:other:go']);
  expect(loader.readSkill('going')?.body).toBe('Call plugin:other:go.');
  withdrawAgentSkills('other');
  await registry.deactivate('knows');
  expect(loader.listSkills().map(({ name }) => name)).toEqual(['built-in-one']);
});
