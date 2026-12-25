import { webcrypto } from 'node:crypto';
import { BrowserPanels } from '../browserPanels';
import { loadBrowserShim } from './loadBrowserShim';

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, 'crypto', {
    value: webcrypto,
    configurable: true,
  });
}

interface ShimApi {
  binding: { newProject: (p: { name: string }) => Promise<{ success: boolean; projectId: string }> };
  plugins?: { list: () => Promise<Array<{ id: string; enabled: boolean }>> };
  pluginManager?: { list: () => Promise<Array<{ id: string; enabled: boolean }>> };
  pluginHost: { invoke: (pluginId: string, method: string, args: unknown[]) => Promise<unknown> };
}

function makeTinyWavBase64(frames = 4800): string {
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  const put = (at: number, s: string) => { for (let i = 0; i < s.length; i += 1) bytes[at + i] = s.charCodeAt(i); };
  put(0, 'RIFF');
  view.setUint32(4, 36 + frames * 2, true);
  put(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 48000, true);
  view.setUint32(28, 96000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  put(36, 'data');
  view.setUint32(40, frames * 2, true);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

describe('Lyria 4 prompt2audio Web Lab integration', () => {
  const origFetch = global.fetch;

  beforeEach(() => {
    localStorage.clear();
    const files = new Map<string, Uint8Array>();
    const makeDir = () => ({
      getDirectoryHandle: async () => makeDir(),
      getFileHandle: async (name: string) => ({
        createWritable: async () => {
          let buf = new Uint8Array(0);
          return {
            write: async (data: ArrayBuffer | Uint8Array) => {
              buf = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data.slice(0));
            },
            close: async () => { files.set(name, buf); },
            abort: async () => undefined,
          };
        },
        getFile: async () => {
          const data = files.get(name);
          if (!data) throw new DOMException('missing', 'NotFoundError');
          return new Blob([data.slice().buffer as ArrayBuffer]);
        },
      }),
      removeEntry: async (name: string) => { files.delete(name); },
      entries: async function* () {
        for (const k of files.keys()) yield [k, {}] as const;
      },
    });
    Object.defineProperty(globalThis.navigator, 'storage', {
      value: { getDirectory: async () => makeDir() },
      configurable: true,
    });
  });

  afterEach(() => {
    global.fetch = origFetch;
  });

  it('BrowserPanels enables @signalsandsorcery/prompt2audio and excludes instruments on Web Lab', async () => {
    const panels = await new BrowserPanels('test:', () => undefined).list();
    const p2a = panels.find((p) => p.id === '@signalsandsorcery/prompt2audio');
    const instr = panels.find((p) => p.id === '@signalsandsorcery/instrument-generator');
    expect(p2a).toMatchObject({ id: '@signalsandsorcery/prompt2audio', enabled: true, generatorType: 'audio' });
    expect(instr).toBeUndefined();
  });

  it('refuses generateAudioTexture when signed out', async () => {
    const api = loadBrowserShim<ShimApi>();
    await api.binding.newProject({ name: 'Guest' });
    const res = await api.pluginHost.invoke('@signalsandsorcery/prompt2audio', 'generateAudioTexture', [
      { prompt: 'ambient synthwave', generation: 'song' },
    ]);
    expect(res).toMatchObject({
      __sasPluginError: {
        code: 'AUTH_REQUIRED',
        message: expect.stringMatching(/Sign in/i),
      },
    });
  });

  it('sends Lyria 4 song payload to /v1/lyria/generate and stores WAV in browser storage', async () => {
    let seenBody: Record<string, unknown> | null = null;
    const wavB64 = makeTinyWavBase64(4800);
    global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/lyria/generate') {
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            audio_content: wavB64,
            mime_type: 'audio/wav',
            duration_seconds: 60,
            measured_seconds: 60.5,
            generation: 'song',
            model: 'lyria-4',
            song_plan: '[0:00 - 0:15] Intro\n[0:15 - 1:00] Groove',
            prompt_used: 'warm synthwave groove',
          }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ meta: { id: 'p-lyria', title: 'Lyria', current_generation: 1 } }) } as Response;
    }) as typeof fetch;

    const api = loadBrowserShim<ShimApi>(() => {
      localStorage.setItem('sas-auth_token', JSON.stringify('jwt-lyria'));
    });
    await api.binding.newProject({ name: 'Lyria' });

    const res = (await api.pluginHost.invoke('@signalsandsorcery/prompt2audio', 'generateAudioTexture', [
      { prompt: 'warm synthwave groove', generation: 'song', instrumental: true, negativePrompt: 'harsh noise' },
    ])) as { filePath: string; durationSeconds: number; generation: string; songPlan: string; model: string };

    expect(seenBody).toMatchObject({
      description: 'warm synthwave groove',
      generation: 'song',
      instrumental: true,
      negative_prompt: 'harsh noise',
      bpm: expect.any(Number),
      key: expect.any(String),
    });
    expect(res.filePath).toMatch(/^browser-audio:\/\//);
    expect(res.generation).toBe('song');
    expect(res.model).toBe('lyria-4');
    expect(res.durationSeconds).toBe(60.5);
    expect(res.songPlan).toContain('Intro');
  });

  it('surfaces 422 content filter and 429 rate limit errors clearly', async () => {
    let status = 422;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/v1/lyria/generate') {
        return {
          ok: false,
          status,
          json: async () => ({ detail: status === 422 ? 'Prompt blocked by content filter' : 'Daily song limit reached' }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ meta: { id: 'p-err', title: 'Err', current_generation: 1 } }) } as Response;
    }) as typeof fetch;

    const api = loadBrowserShim<ShimApi>(() => {
      localStorage.setItem('sas-auth_token', JSON.stringify('jwt-err'));
    });
    await api.binding.newProject({ name: 'Err' });

    const filtered = await api.pluginHost.invoke('@signalsandsorcery/prompt2audio', 'generateAudioTexture', [
      { prompt: 'blocked', generation: 'song' },
    ]);
    expect(filtered).toMatchObject({
      __sasPluginError: {
        code: 'CONTENT_FILTER',
        message: expect.stringMatching(/content filter/i),
      },
    });

    status = 429;
    const limited = await api.pluginHost.invoke('@signalsandsorcery/prompt2audio', 'generateAudioTexture', [
      { prompt: 'too many', generation: 'song' },
    ]);
    expect(limited).toMatchObject({
      __sasPluginError: {
        code: 'RATE_LIMIT',
        message: expect.stringMatching(/Daily song limit/i),
      },
    });
  });
});
