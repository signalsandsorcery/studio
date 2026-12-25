/** @jest-environment jsdom */
/** Settings on Web lists what is missing there. Each entry is asked of the Web app itself: when one is built, this fails. */
import { WEB_LIMITATIONS } from '../../../shared/preview/preview-limitations';
import { loadBrowserShim } from './loadBrowserShim';

type Answer = Record<string, unknown>;
type Call = (...args: unknown[]) => Promise<Answer>;
interface Web {
  capabilities: { supportsTransitions: boolean; supportsNativeSurge: boolean };
  pluginManager: { scan: Call };
  pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<unknown> };
  pack: { startDownload: Call };
  samplePack: { startDownload: Call };
  projectBinding: { createTransitionScene: Call };
  binding: { openProjectFile: Call; exportProjectToAbleton: Call; exportSceneToAbleton: Call };
  mcp: { getStatus: Call; callTool: Call; execute: Call };
  bridge: { install: Call };
  tools: { execute: Call };
}

const refused = (answer: Answer): boolean => answer.success === false && answer.unsupported === true;

/** For each entry: the calls that would do it are all refused, or there is nothing to call. */
const STILL_MISSING: Record<string, (web: Web) => Promise<boolean>> = {
  'web-plug-ins': async (web) => {
    const instruments = await web.pluginHost.invoke('@signalsandsorcery/synth-generator', 'getAvailableInstruments', []) as { name: string }[];
    return !web.capabilities.supportsNativeSurge && refused(await web.pluginManager.scan()) && instruments.map(({ name }) => name).join() === 'Web Poly Synth';
  },
  'web-factory-samples': async (web) => refused(await web.pack.startDownload('drums')) && refused(await web.samplePack.startDownload('drums')),
  'web-transitions': async (web) => !web.capabilities.supportsTransitions && refused(await web.projectBinding.createTransitionScene({})),
  'web-agents': async (web) => {
    const calls = [await web.mcp.callTool('x', {}), await web.mcp.execute('x', {}), await web.bridge.install()];
    return (await web.mcp.getStatus()).connected === false && calls.every(refused);
  },
  'web-ableton': async (web) => [
    await web.binding.exportProjectToAbleton('p'), await web.binding.exportSceneToAbleton('p', 's'), await web.tools.execute('arranger_export_ableton', {}),
  ].every(refused),
  'web-desktop-projects': async (web) => {
    const opening = web.binding.openProjectFile();
    const picker = document.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(picker, 'files', { value: [new File(['x'], 'Song.sasproject')] });
    picker.dispatchEvent(new Event('change'));
    const { success, error } = await opening;
    return picker.accept === '.sasplay' && success === false && /Desktop project/.test(String(error));
  },
};

describe('what Settings says is missing on Web', () => {
  let web: Web;
  beforeAll(() => { web = loadBrowserShim<Web>(); });

  it('every entry is asked for here, and nothing else', () => {
    expect(Object.keys(STILL_MISSING).sort()).toEqual(WEB_LIMITATIONS.map(({ id }) => id).sort());
  });

  it.each(WEB_LIMITATIONS.map(({ id }) => id))('%s is still missing: otherwise take it out of WEB_LIMITATIONS', async (id) => {
    expect(await STILL_MISSING[id]!(web)).toBe(true);
  });
});
