/**
 * Linux: the UI names the real discovery file. Main passes getRuntimeDir() to the sandboxed preload as
 * `--sas-discovery-dir=<dir>`; the preload's copy of the argument's name equals shared/paths DISCOVERY_DIR_ARG.
 */
import { DISCOVERY_DIR_ARG } from '../../shared/paths';

jest.mock('electron', () => ({
  ipcRenderer: { on: jest.fn(), once: jest.fn(), removeListener: jest.fn(), removeAllListeners: jest.fn(), invoke: jest.fn(), send: jest.fn(), sendSync: jest.fn() },
  contextBridge: { exposeInMainWorld: jest.fn() },
  webUtils: { getPathForFile: jest.fn() },
}));

it('reads the folder main passed, else states the rule', async () => {
  const preload = await import('../index');
  expect(preload.PRELOAD_DISCOVERY_DIR_ARG).toBe(DISCOVERY_DIR_ARG);
  expect(preload.mcpDiscoveryHintFromArgv(['electron', `${DISCOVERY_DIR_ARG}/run/user/1000/signals-and-sorcery`]))
    .toBe('/run/user/1000/signals-and-sorcery/mcp.json');
  expect(preload.mcpDiscoveryHintFromArgv(['electron'])).toBe('$XDG_RUNTIME_DIR/signals-and-sorcery/mcp.json');
});
