// Behavioral Jest test proving binding.openProjectFile() opens a real .sasplay ZIP,
// restores scenes + tracks + BPM, emits UI events, and surfaces a toast on corrupt files.

import { DESKTOP_PROJECT_MESSAGE } from '../../../shared/sasplay/desktop-project';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { loadProjectState } from '../browserProjectPersistence';
import { buildSasplayZip } from '../browserSasplayExport';

interface ShimApi {
  binding: {
    openProjectFile: () => Promise<{
      success: boolean;
      error?: string;
      projectId?: string;
      projectName?: string;
      scenesRestored?: number;
      tracksRestored?: number;
    }>;
  };
  engineState: {
    getState: () => Promise<{
      activeSceneId: string | null;
      scenes: Array<{ id: string; bars?: number; timeSignature?: string }>;
      transport: { bpm: number };
    }>;
  };
}

function loadFreshShim(): ShimApi {
  localStorage.clear();
  const win = window as unknown as Record<string, unknown>;
  delete win.electronAPI;
  delete win.__SAS_PHASE3__;
  delete win.__SAS_CLERK_GET_TOKEN__;

  const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
  const rawSource = fs
    .readFileSync(shimPath, 'utf8')
    .replace(/\bimport\.meta\b/g, '({ env: {} })');
  const { outputText } = ts.transpileModule(rawSource, {
    fileName: shimPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });

  const shimDir = path.dirname(shimPath);
  const jestRequire = (id: string): unknown =>
    id.startsWith('.') ? require(path.resolve(shimDir, id)) : require(id);
  const cjsExports: Record<string, unknown> = {};
  const cjsModule = { exports: cjsExports };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('require', 'module', 'exports', outputText)(
    jestRequire,
    cjsModule,
    cjsExports,
  );

  return win.electronAPI as ShimApi;
}

function mockPickedFile(fileName: string, bytes: Uint8Array): () => void {
  const origCreateElement = document.createElement.bind(document);
  const origFileReader = (globalThis as Record<string, unknown>).FileReader;

  const spy = jest.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = origCreateElement(tag);
    if (tag.toLowerCase() === 'input') {
      Object.defineProperty(el, 'files', {
        configurable: true,
        value: [{ name: fileName }],
      });
      el.click = () => {
        el.dispatchEvent(new Event('change'));
      };
    }
    return el;
  }) as typeof document.createElement);

  class MockFileReader {
    result: ArrayBuffer | string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsArrayBuffer() {
      this.result = new Uint8Array(bytes).buffer;
      setTimeout(() => this.onload?.(), 0);
    }
    readAsText() {
      this.result = new TextDecoder().decode(bytes);
      setTimeout(() => this.onload?.(), 0);
    }
  }
  (globalThis as Record<string, unknown>).FileReader = MockFileReader;

  return () => {
    spy.mockRestore();
    (globalThis as Record<string, unknown>).FileReader = origFileReader;
  };
}

describe('binding.openProjectFile() .sasplay wiring', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    const win = window as unknown as Record<string, unknown>;
    delete win.electronAPI;
    delete win.__SAS_PHASE3__;
  });

  it('restores scenes, tracks, and BPM from a valid .sasplay file and emits projectSwitched', async () => {
    const api = loadFreshShim();
    const zip = buildSasplayZip({
      projectId: 'sasplay-open-1',
      projectName: 'Midnight Tape',
      bpm: 136,
      beatsPerBar: 4,
      activeSceneId: 'scene-1',
      scenes: [
        { id: 'scene-1', name: 'Intro', genre: 'synthwave', bars: 8, timeSignature: '4/4' },
      ],
      tracks: [
        {
          id: 'trk-open-1',
          pluginId: 'drums',
          sceneId: 'scene-1',
          name: 'Kick',
          role: 'kick',
          contentType: 'sample',
          volume: 0.85,
          pan: 0,
          muted: false,
          soloed: false,
        },
      ],
    });

    const events: string[] = [];
    const onSwitched = () => events.push('sas:project-switched');
    window.addEventListener('sas:project-switched', onSwitched);

    const restoreDom = mockPickedFile('Midnight-Tape.sasplay', zip.bytes);
    try {
      const res = await api.binding.openProjectFile();
      expect(res).toMatchObject({
        success: true,
        projectId: 'sasplay-open-1',
        projectName: 'Midnight Tape',
        scenesRestored: 1,
        tracksRestored: 1,
      });
      expect(events).toContain('sas:project-switched');

      const persisted = loadProjectState('sasplay-open-1', localStorage);
      expect(persisted.bpm).toBe(136);
      expect(persisted.scenes['scene-1']).toMatchObject({ genre: 'synthwave', bars: 8 });
      expect(getBrowserPluginStateStore().listSceneTracks('scene-1').some((t) => t.id === 'trk-open-1')).toBe(true);

      const st = await api.engineState.getState();
      expect(st.transport.bpm).toBe(136);
      expect(st.activeSceneId).toBe('scene-1');
    } finally {
      restoreDom();
      window.removeEventListener('sas:project-switched', onSwitched);
    }
  });

  it('returns error and emits error toast on corrupt/truncated .sasplay files', async () => {
    const api = loadFreshShim();
    const toasts: Array<{ type?: string; message?: string }> = [];
    const onToast = (ev: Event) => {
      toasts.push((ev as CustomEvent<{ type?: string; message?: string }>).detail);
    };
    window.addEventListener('sas:plugin-toast', onToast);

    const restoreDom = mockPickedFile('corrupt.sasplay', new Uint8Array([1, 2, 3, 4]));
    try {
      const res = await api.binding.openProjectFile();
      expect(res.success).toBe(false);
      expect(res.error).toBeTruthy();
      expect(toasts.length).toBeGreaterThanOrEqual(1);
      expect(toasts[0].type).toBe('error');
    } finally {
      restoreDom();
      window.removeEventListener('sas:plugin-toast', onToast);
    }
  });

  it.each([
    ['Night Drive.sasproj', DESKTOP_PROJECT_MESSAGE],
    ['Night Drive.SASPROJECT', DESKTOP_PROJECT_MESSAGE],
    ['Night Drive.saspack', DESKTOP_PROJECT_MESSAGE],
    ['notes.json', 'This file is not a song saved by Studio. (no ZIP archive)'],
  ])('refuses %s in words, and opens no empty project in its name', async (fileName, words) => {
    const api = loadFreshShim();
    const before = JSON.stringify(localStorage);
    const restoreDom = mockPickedFile(fileName, new TextEncoder().encode('{"name":"Night Drive", "tracks":[]}'));
    try {
      expect(await api.binding.openProjectFile()).toEqual({ success: false, error: words });
      expect(JSON.stringify(localStorage)).toBe(before);
    } finally {
      restoreDom();
    }
  });
});
