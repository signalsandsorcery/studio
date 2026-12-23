import { BrowserPluginStateStore } from '../browserPluginState';
import {
  performBrowserSaveProjectAs,
  saveProjectState,
  saveSceneGenre,
  setSceneBars,
  setSceneTimeSignature,
} from '../browserProjectPersistence';
import { buildSasplayZip } from '../browserSasplayExport';

function readStoreZipEntries(bytes: Uint8Array): Record<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dec = new TextDecoder();
  const entries: Record<string, string> = {};
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig !== 0x04034b50) break;
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = dec.decode(bytes.subarray(nameStart, nameStart + nameLen));
    entries[name] = dec.decode(bytes.subarray(dataStart, dataStart + compSize));
    offset = dataStart + compSize;
  }
  return entries;
}

describe('browser .sasplay export round-trip with scenes + tracks + BPM + meter', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('embeds persisted scenes, created plugin tracks, BPM, and meter into project.json', () => {
    const pluginStore = new BrowserPluginStateStore();
    pluginStore.addTrack(
      'drums',
      { id: 'trk-kick', name: 'Kick', role: 'kick', contentType: 'sample', volume: 0.9 },
      'scene-1',
    );
    pluginStore.addTrack(
      'bass',
      { id: 'trk-sub', name: 'Sub Bass', role: 'bass', contentType: 'midi', muted: true },
      'scene-1',
    );

    // The project has the scene before it is edited: an edit never makes one.
    const updatedAt = new Date(0).toISOString();
    saveProjectState({
      projectId: 'src-proj', activeSceneId: 'scene-1', updatedAt, scenes: { 'scene-1': { id: 'scene-1', updatedAt } },
    }, localStorage);
    saveSceneGenre('src-proj', 'scene-1', 'house', localStorage);
    setSceneBars('src-proj', 'scene-1', 8, localStorage);
    setSceneTimeSignature('src-proj', 'scene-1', '3/4', localStorage);

    let capturedBytes: Uint8Array | null = null;
    const res = performBrowserSaveProjectAs({
      projectId: 'saved-copy-1',
      sourceProjectId: 'src-proj',
      projectName: 'Night Drive',
      bpm: 128,
      beatsPerBar: 3,
      tracks: pluginStore.listSceneTracks('scene-1').map((t) => ({ ...t })),
      persistProjects: () => ({ ok: true }),
      persistActiveProject: () => ({ ok: true }),
      buildZip: (input) => {
        const zip = buildSasplayZip(input);
        capturedBytes = zip.bytes;
        return zip;
      },
      storage: localStorage,
      doc: undefined,
    });

    expect(res.success).toBe(true);
    expect(res.filePath).toBe('Night-Drive.sasplay');
    expect(capturedBytes).not.toBeNull();

    const entries = readStoreZipEntries(capturedBytes!);
    expect(Object.keys(entries).sort()).toEqual(['manifest.json', 'project.json']);

    const manifest = JSON.parse(entries['manifest.json']) as Record<string, unknown>;
    expect(manifest.format).toBe('sasplay');
    expect(manifest.projectId).toBe('saved-copy-1');

    const project = JSON.parse(entries['project.json']) as {
      id: string;
      name: string;
      bpm: number;
      beatsPerBar: number;
      activeSceneId: string;
      scenes: Array<{ id: string; genre?: string; bars?: number; timeSignature?: string }>;
      tracks: Array<{ id: string; name: string; pluginId: string; muted?: boolean; volume?: number }>;
    };
    expect(project.id).toBe('saved-copy-1');
    expect(project.name).toBe('Night Drive');
    expect(project.bpm).toBe(128);
    expect(project.beatsPerBar).toBe(3);
    expect(project.activeSceneId).toBe('scene-1');
    expect(project.scenes).toHaveLength(1);
    expect(project.scenes[0]).toMatchObject({
      id: 'scene-1',
      genre: 'house',
      bars: 8,
      timeSignature: '3/4',
    });
    expect(project.tracks).toHaveLength(2);
    expect(project.tracks.map((t) => t.id)).toEqual(['trk-kick', 'trk-sub']);
    expect(project.tracks[0]).toMatchObject({ pluginId: 'drums', volume: 0.9 });
    expect(project.tracks[1]).toMatchObject({ pluginId: 'bass', muted: true });
  });
});
