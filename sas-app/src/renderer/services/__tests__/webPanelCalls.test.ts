import fs from 'node:fs';
import path from 'node:path';
import { decodePluginErrorFromIpc } from '../../../shared/plugin-error-ipc';
import { RendererPluginHost, _resetPlatformToastThrottleForTests } from '../renderer-plugin-host';
import { WEB_CALLS_PANELS_LACK, WEB_CALLS_REFUSED_BY_THEIR_FAMILY, WEB_CALLS_THAT_MAY_BE_EMPTY, WEB_REFUSED_CALLS, WEB_UNSUPPORTED_CALLS } from '../webPanelCalls';
import { loadBrowserShim } from './loadBrowserShim';

type Invoke = (pluginId: string, method: string, args: unknown[], scene?: string | null) => Promise<unknown>;
interface Api {
  pluginHost: { invoke: Invoke };
}
const PLUGIN = '@signalsandsorcery/bass-generator';

/** Every call the panels' host can send, read from the host itself, so a new one is checked without a change here. */
const sent = ((): string[] => {
  const source = fs.readFileSync(path.resolve(__dirname, '../renderer-plugin-host.ts'), 'utf8');
  const sites = source.match(/this\.(?:invoke|generate)\b/g) ?? [];
  const names = [...source.matchAll(/this\.(?:invoke|generate)(?:<(?:[^()]|\([^()]*\))*?>)?\(\s*'([\w.]+)'/g)].map((m) => m[1]);
  expect(names.length).toBeGreaterThanOrEqual(sites.length - 2);
  // Messages are sent past `invoke`, so that a panel never waits for them.
  const messages = [...source.matchAll(/pluginHost\.invoke\(this\.pluginId, '(\w+)'/g)].map((m) => m[1]);
  return [...new Set([...names, ...messages])];
})();

/** Built calls that answer nothing here, because there is nothing to find. */
const BUILT_AND_EMPTY_HERE: Readonly<Record<string, string>> = {
  getTrackInfo: 'The track does not exist.',
  getTrackInstrument: 'The track does not exist, or uses the default instrument.',
  getSampleTrackInfo: 'The track does not exist.',
  getTrackSound: 'The track does not exist.',
  showOpenDialog: 'It waits until the user picks a file or closes the dialog.',
  getSampleById: 'There is no such sample.',
  getSamples: 'Nothing was imported.',
  getPluginSampleTracks: 'The scene has no sample track.',
  stopPreview: 'No preview is playing.',
  listSceneAudioTracks: 'The scene has no loop and no audio track.',
  listSceneTracks: 'The scene has no track.',
  getSceneData: 'Nothing was saved under this key.',
  getPluginPresets: 'There is no preset category "no-such-track".',
  getTrackLevels: 'Nothing is playing.',
  getPanelBusLevels: 'The scene is not the open one.',
  postProcessMidi: 'It was given no notes.',
  getSamplePackInfo: 'Web ships one pack inside the page, with nothing to download.',
  listAudioFiles: 'There is no such folder.',
  getUserSampleRoots: 'A browser has no sample folders.',
  getSceneName: 'There is no such scene.',
  getSceneKey: 'There is no such scene.',
  getArrangementOutline: 'The project has no arrangement yet.',
  getProjectData: 'Nothing was saved under this key.',
  setProjectData: 'It saves and promises no answer; browserSongCalls.test.ts reads the value back.',
  getSongLyrics: 'The song has no words yet.',
  setSongDescription: 'It saves and promises no answer; browserSongLyrics.test.ts reads the value back.',
  refreshAnimations: 'What follows from the notes is worked out as the scene is loaded, so there is nothing to send again.',
  getCurrentInputDevice: 'No microphone is chosen.',
  markRecordingChunkBoundary: 'No recording is running, so there is no take to cut.',
  clearRecordingInputClipIndicator: 'It turns the light off and promises no answer.',
  listImportableTracks: 'No other scene has a track this panel could take.',
  listSceneFamilyTracks: 'There is no such scene.',
};

const isNothing = (v: unknown): boolean => v === null || v === undefined || (Array.isArray(v) && v.length === 0);

describe('a panel call Web has not built', () => {
  let api: Api;
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    _resetPlatformToastThrottleForTests();
    api = loadBrowserShim<Api>();
  });
  afterEach(() => jest.restoreAllMocks());

  it('is never answered with silence', async () => {
    const silent: string[] = [];
    const withoutWords: string[] = [];
    for (const method of sent) {
      if (Object.hasOwn(WEB_CALLS_THAT_MAY_BE_EMPTY, method) || Object.hasOwn(BUILT_AND_EMPTY_HERE, method)) continue;
      const answer = await api.pluginHost.invoke(PLUGIN, method, ['no-such-track', 'x', {}], 'scene-1').catch((e: unknown) => ({ threw: String(e) }));
      if (isNothing(answer)) silent.push(method);
      const refused = decodePluginErrorFromIpc(answer)?.code === 'UNSUPPORTED_ON_WEB';
      if (refused && !WEB_REFUSED_CALLS.includes(method)) withoutWords.push(method);
    }
    expect({ silent, withoutWords }).toEqual({ silent: [], withoutWords: [] });
  });

  it('is refused by name, and a name nobody knows is refused too', async () => {
    for (const method of [...WEB_REFUSED_CALLS, 'noSuchCall', 'listNoSuchThings', 'constructor']) {
      const refusal = decodePluginErrorFromIpc(await api.pluginHost.invoke(PLUGIN, method, [], 'scene-1'));
      expect({ method, code: refusal?.code }).toEqual({ method, code: 'UNSUPPORTED_ON_WEB' });
      expect(refusal?.message).toMatch(/\S: not available in Web Studio\./);
      expect(refusal?.details?.method).toBe(method);
    }
  });

  it('is refused in words by its own family too, shown to the musician, and named as unsupported', async () => {
    const toasts: string[] = [];
    const listen = (e: Event): void => void toasts.push(String((e as CustomEvent<{ message: string }>).detail.message));
    window.addEventListener('sas:plugin-toast', listen);
    const host = new RendererPluginHost(PLUGIN);
    const track = await host.createTrack({ name: 'Bass' });
    const args: Record<string, unknown[]> = { composeScene: [{ contractPrompt: 'x' }], removePlugin: [track.id, 0] };
    for (const method of WEB_CALLS_REFUSED_BY_THEIR_FAMILY) {
      const call = (host as unknown as Record<string, (...a: unknown[]) => Promise<{ success?: boolean; error?: string; message?: string }>>)[method];
      const answer = await call.apply(host, args[method] ?? ['x', {}]).catch((e: { message: string; details?: { reason?: string } }) => {
        expect({ method, reason: e.details?.reason }).toEqual({ method, reason: 'UNSUPPORTED_ON_WEB' });
        return { success: false, message: e.message, error: undefined };
      });
      expect({ method, success: answer.success }).toEqual({ method, success: false });
      expect(`${answer.message ?? ''} ${answer.error ?? ''}`).toContain('not available in Web Studio');
      expect(WEB_UNSUPPORTED_CALLS).toContain(method);
      expect(WEB_REFUSED_CALLS).not.toContain(method);
    }
    await Promise.resolve();
    window.removeEventListener('sas:plugin-toast', listen);
    expect(toasts).toContain('Removing the built-in synth: not available in Web Studio. Use the desktop app.');
  });

  it('is in one list only, and an allowed "nothing" says why', async () => {
    for (const [method, { because }] of Object.entries(WEB_CALLS_THAT_MAY_BE_EMPTY)) {
      expect(WEB_REFUSED_CALLS).not.toContain(method);
      expect(because).toMatch(/\.$/);
      expect(decodePluginErrorFromIpc(await api.pluginHost.invoke(PLUGIN, method, ['t'], 'scene-1'))).toBeNull();
    }
    for (const method of [...WEB_REFUSED_CALLS, ...Object.keys(WEB_CALLS_THAT_MAY_BE_EMPTY)]) expect(sent).toContain(method);
    expect(await api.pluginHost.invoke(PLUGIN, 'getHostCapabilities', [])).toMatchObject({ unsupported: [...WEB_UNSUPPORTED_CALLS] });
    expect(WEB_UNSUPPORTED_CALLS).not.toContain('setTrackDrumKit');
  });

  it('is told when the track it changes does not exist, and changes one that does', async () => {
    const host = new RendererPluginHost(PLUGIN);
    host._setActiveSceneId('scene-1');
    const track = await host.createTrack({ name: 'Bass' });
    await host.setTrackVolume(track.id, 0.3);
    expect((await host.getTrackInfo(track.id)).volume).toBe(0.3);
    await expect(host.setTrackVolume('gone', 0.3)).rejects.toMatchObject({ code: 'TRACK_NOT_FOUND' });
    await expect(host.duplicateTrack('gone')).rejects.toMatchObject({ code: 'TRACK_NOT_FOUND' });
  });

  it('is not offered to a panel that shows a button for it', async () => {
    const host = new RendererPluginHost(PLUGIN) as unknown as Record<string, unknown>;
    expect(WEB_CALLS_PANELS_LACK.filter((name) => host[name] !== undefined)).toEqual([]);
    for (const name of WEB_CALLS_PANELS_LACK) {
      expect(decodePluginErrorFromIpc(await api.pluginHost.invoke(PLUGIN, name, []))).toMatchObject({ code: 'UNSUPPORTED_ON_WEB' });
    }
    expect(typeof host.openSampleImportWizard).toBe('function');
    expect(typeof host.listImportableTracks).toBe('function');
  });

  it('reaches the panel as an error, and a pressed control tells the musician once per drag', async () => {
    const toasts: string[] = [];
    const listen = (e: Event): void => void toasts.push(String((e as CustomEvent<{ message: string }>).detail.message));
    window.addEventListener('sas:plugin-toast', listen);
    const host = new RendererPluginHost(PLUGIN);
    for (let i = 0; i < 5; i++) {
      await expect(host.replaceTrackAudio('t', 'x')).rejects.toMatchObject({ code: 'UNSUPPORTED_ON_WEB' });
    }
    await expect(host.readTrackOnsets('t')).rejects.toMatchObject({ code: 'UNSUPPORTED_ON_WEB' });
    await Promise.resolve();
    window.removeEventListener('sas:plugin-toast', listen);
    expect(toasts).toEqual(['Sample tracks: not available in Web Studio. Use the desktop app.']);
  });
});
