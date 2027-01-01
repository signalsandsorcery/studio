import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { _electron as electron, type Page } from '@playwright/test';
import { apiReady } from '../flows/studio-page';
import { getRuntimeDir } from '../../src/shared/paths';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, master, PARTS, tool } from './tones';

/** Two people signed in on one computer, each with their own Studio: only the tool port is one for both. */

const port = Number(process.env.SAS_NATIVE_MCP_PORT);
const health = (): Promise<string> => fetch(`http://127.0.0.1:${port}/health`).then(async r => ((await r.json()) as { server: string }).server, () => 'nobody');
const names = async (page: Page): Promise<string[]> => ((await tool(page, 'scene_get_all', {})).scenes as { name: string }[]).map(({ name }) => name);
const status = (page: Page): Promise<unknown> => page.evaluate(() => (window as unknown as { electronAPI: { setup: { toolPortStatus(): Promise<unknown> } } }).electronAPI.setup.toolPortStatus());

test.describe('A second Studio on one computer, in disposable desktop profiles', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('it works beside the first, says that it has no tool port, and an assistant reaches the first alone', async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await expect.poll(() => status(page)).toEqual({ state: 'open', port });

    // Beside the first one's home: the engine's socket below it has room for about 100 characters.
    const home = join(process.env.HOME!, '../two');
    for (const folder of ['tmp', 'data', 'run', 'AppData/Roaming', 'AppData/Local']) mkdirSync(join(home, folder), { recursive: true, mode: 0o700 });
    const second = await electron.launch({
      args: [join(__dirname, '../../dist/main/index.js')],
      env: {
        ...process.env as Record<string, string>, NODE_ENV: 'production', ELECTRON_DISABLE_SINGLE_INSTANCE: 'true',
        HOME: home, CFFIXED_USER_HOME: home, TMPDIR: join(home, 'tmp'), ELECTRON_USER_DATA_PATH: join(home, 'data'),
        // Linux keeps an app's folders where these say, whatever HOME is.
        ...process.platform === 'linux' && Object.fromEntries([['CONFIG_HOME', 'config'], ['CACHE_HOME', 'cache'], ['DATA_HOME', 'data'], ['STATE_HOME', 'state'], ['RUNTIME_DIR', 'run']].map(([name, folder]) => [`XDG_${name}`, join(home, folder!)])),
        // Windows too, and it has other names for the home.
        ...process.platform === 'win32' && { USERPROFILE: home, APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local'), TEMP: join(home, 'tmp'), TMP: join(home, 'tmp') },
        SAS_API_PORT: String(Number(process.env.SAS_API_PORT) + 40), SAS_AUDIO_ENGINE_PORT: String(Number(process.env.SAS_AUDIO_ENGINE_PORT) + 40),
      },
    });
    try {
      const other = await second.firstWindow();
      await other.waitForLoadState('domcontentloaded');
      await apiReady(other);
      await expect.poll(() => status(other)).toEqual({ state: 'taken', port, byStudio: true });

      // Each has its own song, and both are heard at once.
      await compose(other, name => info.outputPath(`second ${name}`), [PARTS[0]]);
      await other.getByRole('button', { name: 'Settings', exact: true }).click();
      await other.getByRole('button', { name: 'AI Agent Workflows' }).click();
      await expect(other.getByRole('dialog', { name: 'Settings' }).getByText(`Another copy of Studio on this computer has the tool port (${port})`).first()).toBeVisible();
      await other.keyboard.press('Escape');

      await Promise.all([page, other].map(each => tool(each, 'dsl_play', {})));
      for (const [who, each] of [['first', page], ['second', other]] as const) await expect.poll(() => master(each), `the ${who} is heard`).toBeGreaterThan(-60);

      const assistant = new Client({ name: 'two-studios', version: '1.0.0' });
      const at = new URL(`http://127.0.0.1:${port}/sse`);
      await expect(new Client({ name: 'two-studios', version: '1.0.0' }).connect(new SSEClientTransport(at)), 'the port asks for the key').rejects.toThrow('401');
      // The key stands in the first Studio's own folder, where an assistant reads it.
      const { token } = JSON.parse(readFileSync(join(getRuntimeDir(), 'mcp.json'), 'utf8')) as { token: string };
      const headers = { Authorization: `Bearer ${token}` };
      await assistant.connect(new SSEClientTransport(at, { requestInit: { headers }, eventSourceInit: { fetch: (url, init) => fetch(url, { ...init, headers: { ...init?.headers, ...headers } }) } }));
      const answer = await assistant.callTool({ name: 'sas_run', arguments: { action: 'scene_create', params: { name: 'By an assistant' } } });
      await assistant.close();
      expect(answer.isError ?? false, JSON.stringify(answer.content)).toBe(false);
      await expect.poll(() => names(page)).toContain('By an assistant');
      expect(await names(other)).not.toContain('By an assistant');
    } finally { await second.close(); }

    // The second one's quit takes nothing from the first.
    expect(await health()).toBe('native-mcp');
    expect(await status(page)).toEqual({ state: 'open', port });
    await expect.poll(() => master(page), 'the first plays on').toBeGreaterThan(-60);
  });
});
