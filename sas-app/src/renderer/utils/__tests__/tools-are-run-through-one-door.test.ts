/**
 * The desktop app wraps a tool's answer, and code that reads the wrapper as the answer finds nothing and says nothing.
 * So the window runs its tools through `runTool`. The files named here take the answer out themselves, and are tested so.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { runTool } from '../run-tool';

const RENDERER = join(__dirname, '..', '..');
const OPENS_IT_ITSELF = [
  'components/UnownedTracksSection.tsx', 'services/browserMCPClient.ts', 'services/ipcMCPClient.ts',
  'utils/run-tool.ts', 'utils/store-recording-ui.ts',
];
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
  return /\.tsx?$/.test(entry.name) ? [path] : [];
});

it('no other file of the window runs a tool by itself', () => {
  const itself = sources(RENDERER).filter((path) => /\btools\??\s*\.?\s*\.execute\b|\btools\?\.execute\b|\bToolsApi\b/.test(readFileSync(path, 'utf8')));
  expect(itself.map((path) => relative(RENDERER, path).replace(/\\/g, '/')).sort()).toEqual(OPENS_IT_ITSELF);
});

describe('runTool', () => {
  const execute = jest.fn();
  beforeEach(() => { (window as unknown as { electronAPI: unknown }).electronAPI = { tools: { execute } }; });

  it.each([
    ['the wrapped answer', { success: true, result: { success: true, changes: { a: 1 } } }, { success: true, changes: { a: 1 } }],
    ['a wrapped refusal', { success: true, result: { success: false, error: 'busy' } }, { success: false, error: 'busy' }],
    ['a tool that did not run', { success: false, error: 'no such tool' }, { success: false, error: 'no such tool' }],
    ['a bare answer, as the Web app gives it', { success: true, changes: { a: 1 } }, { success: true, changes: { a: 1 } }],
    ['nothing', undefined, { success: false, error: 'The app did not answer.' }],
  ])('reads %s', async (_what, reply, answer) => {
    execute.mockResolvedValue(reply);
    expect(await runTool('any')).toEqual(answer);
  });

  it('a call that breaks is a failure with its reason', async () => {
    execute.mockRejectedValue(new Error('gone'));
    expect(await runTool('any')).toEqual({ success: false, error: 'gone' });
  });
});
