/** @jest-environment node */
/** Every example that a tool gives for `sas`, and that an answer repeats as the next step, is a command this `sas` runs. */
import { main } from '../sas';
import { ApiClient, type ToolInfo } from '../api-client';

jest.mock('electron-store', () => ({ __esModule: true, default: jest.fn(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn(), has: jest.fn() })) }));
jest.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => process.env.HOME, getAppPath: () => process.env.HOME, getVersion: () => '0.0.0-test', on: jest.fn(), once: jest.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { on: jest.fn(), handle: jest.fn() }, shell: {}, dialog: {},
}));

/** The words of a command line, as a shell splits them; what comes after a pipe is another command. */
function words(line: string): string[] {
  const out: string[] = [];
  for (const [, one] of line.matchAll(/((?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"])+)/g)) {
    if (one === '|' || one === '#' || one === '&&') break;
    out.push(one.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_all, single?: string, double?: string) => single ?? (double ?? '').replace(/\\(.)/g, '$1')));
  }
  return out;
}

it('each example runs its own tool, with parameters the tool has', async () => {
  const { registerAllTools } = await import('../../src/main/tools/register-all-tools');
  const { ToolRegistry } = await import('../../src/main/services/tool-registry');
  registerAllTools();
  const tools = ToolRegistry.getInstance().listTools({ includeDeferred: true }) as unknown as (ToolInfo & { cli?: { examples?: string[] } })[];
  expect(tools.length).toBeGreaterThan(200);
  jest.spyOn(ApiClient.prototype, 'listActions').mockResolvedValue(tools);
  const execute = jest.spyOn(ApiClient.prototype, 'execute').mockResolvedValue({ success: true });
  let said = '';
  jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  jest.spyOn(process.stderr, 'write').mockImplementation((text) => { said += String(text); return true; });
  const wrong: string[] = [];
  for (const tool of tools) {
    for (const example of tool.cli?.examples ?? []) {
      said = '';
      execute.mockClear();
      const [program, ...rest] = words(example).map((word) => word.replace(/^<value>$/, '1')); // a number stands there
      const code = program === 'sas' ? await main(rest) : 'not sas';
      const [action, params = {}] = execute.mock.calls[0] ?? [];
      const missing = (tool.inputSchema.required ?? []).filter((name) => ![name, ...(tool.inputSchema.properties?.[name] as { aliases?: string[] }).aliases ?? []].some((one) => one in params));
      if (code !== 0 || action !== tool.name || said !== '' || missing.length > 0) wrong.push(`${tool.name}: ${example} -> ${code} ${action} ${missing.length ? `without ${missing}` : ''} ${said.split('\n')[0]}`);
    }
  }
  jest.restoreAllMocks();
  expect(wrong).toEqual([]);
});
