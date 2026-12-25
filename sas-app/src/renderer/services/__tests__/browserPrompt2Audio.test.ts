import { webcrypto } from 'node:crypto';
import { BrowserPanels } from '../browserPanels';
import { browserLoopEngine } from '../browserLoopEngine';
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

  it('BrowserPanels hides both @signalsandsorcery/prompt2audio and instruments on Web Lab for now', async () => {
    const panels = await new BrowserPanels('test:', () => undefined).list();
    const p2a = panels.find((p) => p.id === '@signalsandsorcery/prompt2audio');
    const instr = panels.find((p) => p.id === '@signalsandsorcery/instrument-generator');
    expect(p2a).toBeUndefined();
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

  it('maps audio_usage_info including dailySongsUsed and dailySongLimit', async () => {
    const wavB64 = makeTinyWavBase64(4800);
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/v1/lyria/generate') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            audio_content: wavB64,
            mime_type: 'audio/wav',
            duration_seconds: 60,
            generation: 'song',
            model: 'lyria-4',
            audio_usage_info: {
              daily_used: 2,
              daily_limit: 20,
              daily_remaining: 18,
              monthly_used: 5,
              monthly_limit: 100,
              monthly_remaining: 95,
              daily_songs_used: 1,
              daily_song_limit: 10,
            },
          }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ meta: { id: 'p-usage', title: 'Usage', current_generation: 1 } }) } as Response;
    }) as typeof fetch;

    const api = loadBrowserShim<ShimApi>(() => {
      localStorage.setItem('sas-auth_token', JSON.stringify('jwt-usage'));
    });
    await api.binding.newProject({ name: 'Usage' });

    const res = (await api.pluginHost.invoke('@signalsandsorcery/prompt2audio', 'generateAudioTexture', [
      { prompt: 'ambient pads', generation: 'song' },
    ])) as { audioUsageInfo: Record<string, unknown> };

    expect(res.audioUsageInfo).toEqual({
      dailyUsed: 2,
      dailyLimit: 20,
      dailyRemaining: 18,
      monthlyUsed: 5,
      monthlyLimit: 100,
      monthlyRemaining: 95,
      dailySongsUsed: 1,
      dailySongLimit: 10,
    });
  });

  it('fits clip WAV to exact scene bars when fitToScene is true and BPM is detected', async () => {
    const sampleRate = 48000;
    const fourBars120Frames = sampleRate * 8; // 4 bars at 120 BPM = 8.0s
    const bytes = new Uint8Array(44 + fourBars120Frames * 2);
    const view = new DataView(bytes.buffer);
    const put = (at: number, s: string) => { for (let i = 0; i < s.length; i += 1) bytes[at + i] = s.charCodeAt(i); };
    put(0, 'RIFF');
    view.setUint32(4, 36 + fourBars120Frames * 2, true);
    put(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    put(36, 'data');
    view.setUint32(40, fourBars120Frames * 2, true);
    for (let i = 0; i < fourBars120Frames; i += 1) {
      view.setInt16(44 + i * 2, Math.round(Math.sin(i * 0.05) * 16000), true);
    }
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    const wavB64 = btoa(bin);

    const bpmSpy = jest.spyOn(browserLoopEngine, 'bpm').mockResolvedValue(120);
    const stretchSpy = jest.spyOn(browserLoopEngine, 'stretch').mockImplementation(async (wav, speed) => {
      // Return a WAV scaled to 1/speed duration to mimic time-stretching
      const outFrames = Math.max(1, Math.round(fourBars120Frames / speed));
      const out = new Uint8Array(44 + outFrames * 2);
      const ov = new DataView(out.buffer);
      out.set(wav.subarray(0, 44), 0);
      ov.setUint32(4, 36 + outFrames * 2, true);
      ov.setUint32(40, outFrames * 2, true);
      return out;
    });

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/v1/lyria/generate') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            audio_content: wavB64,
            mime_type: 'audio/wav',
            duration_seconds: 8,
            generation: 'clip',
            model: 'lyria-3',
          }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ meta: { id: 'p-fit', title: 'Fit', current_generation: 1 } }) } as Response;
    }) as typeof fetch;

    try {
      const api = loadBrowserShim<ShimApi>(() => {
        localStorage.setItem('sas-auth_token', JSON.stringify('jwt-fit'));
      });
      await api.binding.newProject({ name: 'Fit' });

      const res = (await api.pluginHost.invoke('@signalsandsorcery/prompt2audio', 'generateAudioTexture', [
        { prompt: 'funky clav loop', generation: 'clip', bpm: 128, barCount: 4, fitToScene: true },
      ])) as { filePath: string; durationSeconds: number; fittedToScene: boolean; fitWarning: string | null };

      expect(bpmSpy).toHaveBeenCalledTimes(1);
      expect(stretchSpy).toHaveBeenCalledTimes(1);
      expect(stretchSpy.mock.calls[0][1]).toBeCloseTo(128 / 120, 4);
      expect(res.fittedToScene).toBe(true);
      expect(res.fitWarning).toBeNull();
      expect(res.durationSeconds).toBeCloseTo((4 * 240) / 128, 2);
    } finally {
      bpmSpy.mockRestore();
      stretchSpy.mockRestore();
    }
  });

  it('keeps raw clip and returns fitWarning when BPM cannot be detected', async () => {
    const wavB64 = makeTinyWavBase64(4800);
    const bpmSpy = jest.spyOn(browserLoopEngine, 'bpm').mockResolvedValue(null);
    const stretchSpy = jest.spyOn(browserLoopEngine, 'stretch');

    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/v1/lyria/generate') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            audio_content: wavB64,
            mime_type: 'audio/wav',
            duration_seconds: 30,
            generation: 'clip',
            model: 'lyria-3',
          }),
        } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ meta: { id: 'p-nofit', title: 'NoFit', current_generation: 1 } }) } as Response;
    }) as typeof fetch;

    try {
      const api = loadBrowserShim<ShimApi>(() => {
        localStorage.setItem('sas-auth_token', JSON.stringify('jwt-nofit'));
      });
      await api.binding.newProject({ name: 'NoFit' });

      const res = (await api.pluginHost.invoke('@signalsandsorcery/prompt2audio', 'generateAudioTexture', [
        { prompt: 'rain wash', generation: 'clip', bpm: 120, barCount: 4, fitToScene: true },
      ])) as { fittedToScene: boolean; fitWarning: string | null };

      expect(bpmSpy).toHaveBeenCalledTimes(1);
      expect(stretchSpy).not.toHaveBeenCalled();
      expect(res.fittedToScene).toBe(false);
      expect(res.fitWarning).toMatch(/confirm tempo/i);
    } finally {
      bpmSpy.mockRestore();
      stretchSpy.mockRestore();
    }
  });
});
