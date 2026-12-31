import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { apiReady, tracks } from '../flows/studio-page';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { userDataDirUnder } from '../../src/main/services/core-render-cache';
import { isolated } from './isolated-profile';
import { compose, reopen, tool } from './tones';

/**
 * A panel made by somebody else, in the shape of the public plugin template: its class as the default export, no
 * `renderer`, React and the SDK not in its folder. It loads, shows itself, makes a track, brings its agent skill, and is
 * there with what it kept after a restart. A second one that can't load says why in Settings.
 */

const ID = '@my-org/hello-world';
const MAIN = `"use strict"; Object.defineProperty(exports, "__esModule", { value: true });
var react = require("react"), jsx = require("react/jsx-runtime"), sdk = require("@signalsandsorcery/plugin-sdk");
function Panel(props) {
  var s = react.useState(null), kept = s[0], keep = s[1];
  react.useEffect(function () { props.host.getProjectData("kept").then(keep); }, [props.host]);
  return jsx.jsxs("div", { "data-testid": "by-others", children: ["kept: " + kept, jsx.jsx(sdk.VolumeSlider, { value: 0.5, onChange: function () {} }),
    jsx.jsx("button", { onClick: async function () {
      await props.host.createTrack({ name: "From outside", role: "lead", loadSynth: false });
      await props.host.setProjectData("kept", "yes"); keep("yes");
    }, children: "Make a track" })] });
}
class HelloWorldPlugin {
  constructor() { this.id = "${ID}"; this.displayName = "Hello World"; this.version = "1.0.0"; this.description = "x"; this.generatorType = "midi"; }
  async activate(host) { this.host = host; } async deactivate() { this.host = null; }
  getUIComponent() { return Panel; } getSettingsSchema() { return null; }
  getAgentSkills() { return [{ name: "hello-manners", description: "How to greet a scene", body: "Say hello first." }]; }
}
exports.HelloWorldPlugin = HelloWorldPlugin; exports.default = HelloWorldPlugin;`;

function put(folder: string, id: string, main?: string): void {
  if (homedir() === userInfo().homedir) throw Error('This test only writes to a disposable home folder.');
  const at = join(userDataDirUnder(homedir()), 'plugins', folder);
  mkdirSync(join(at, 'dist'), { recursive: true });
  writeFileSync(join(at, 'plugin.json'), JSON.stringify({ id, displayName: id === ID ? 'Hello World' : 'Not Built', version: '1.0.0', description: 'x', generatorType: 'midi', main: 'dist/index.js', minHostVersion: '2.0.0' }));
  if (main) writeFileSync(join(at, 'dist/index.js'), main);
}

const section = (page: Page) => page.getByTestId(`accordion-section-${ID}`);
async function openIt(page: Page): Promise<void> {
  if (!await section(page).getByTestId('by-others').isVisible()) await section(page).getByText('Hello World').first().click();
  await expect(section(page).getByTestId('by-others')).toBeVisible();
}

test.describe('A panel made by somebody else', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('loads, is shown, makes a track, brings its skill, and is there again after a restart; one that can\'t load says why', async ({ electronApp }, info) => {
    put(ID, ID, MAIN);
    put('not-built', 'not-built');
    let { newApp: app, newPage: page }: { newApp: ElectronApplication; newPage: Page } = await restartApp(electronApp);
    try {
      await apiReady(page);
      const { sceneId } = await compose(page, name => info.outputPath(name), []);
      await openIt(page);
      await expect(section(page).getByTestId('by-others')).toContainText('kept: null');
      await section(page).getByRole('button', { name: 'Make a track' }).click();
      await expect(section(page).getByTestId('by-others')).toContainText('kept: yes');
      expect((await tracks(page, ID)).map(({ name }) => name)).toEqual(['From outside']);
      expect(JSON.stringify(await tool(page, 'skill_search', { query: 'greet' }))).toContain('hello-manners');
      expect(await tool(page, 'skill_load', { name: 'hello-manners' })).toMatchObject({ body: 'Say hello first.' });
      await reopen(page, sceneId);
      await openIt(page);
      await expect(section(page).getByTestId('by-others'), 'kept in the project').toContainText('kept: yes');

      await page.evaluate(() => window.dispatchEvent(new CustomEvent('openSettings', { detail: { section: 'Manage Plugins' } })));
      await expect(page.getByTestId('plugin-error-not-built')).toContainText('Plugin entry point not found');
      await expect(page.getByTestId('plugin-toggle-not-built')).toBeDisabled();

      ({ newApp: app, newPage: page } = await restartApp(app));
      await apiReady(page);
      expect((await page.evaluate(() => (window as unknown as { electronAPI: { pluginManager: { list(): Promise<{ id: string; status: string }[]> } } }).electronAPI.pluginManager.list())).filter(({ id }) => [ID, 'not-built'].includes(id)).map(({ id, status }) => [id, status]))
        .toEqual([[ID, 'active'], ['not-built', 'failed']]);
      await expect(section(page), 'shown after a restart').toBeVisible();
    } finally {
      await app.close();
    }
  });
});
