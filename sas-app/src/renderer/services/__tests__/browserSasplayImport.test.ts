import { BrowserPluginStateStore } from '../browserPluginState';
import { loadProjectState } from '../browserProjectPersistence';
import { buildSasplayZip } from '../browserSasplayExport';
import { PLAYABLE_SONG_MESSAGE, parseSasplayZip, restoreSasplayProject } from '../browserSasplayImport';

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipEntries(entries: Array<{ name: string; payload: string; method?: number; flags?: number; crcOverride?: number }>): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = enc.encode(e.payload);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, e.flags ?? 0, true);
    lv.setUint16(8, e.method ?? 0, true);
    lv.setUint32(14, e.crcOverride ?? crc32(data), true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);
  }
  const totalLocal = locals.reduce((sum, l) => sum + l.length, 0);
  const out = new Uint8Array(totalLocal + 22);
  let pos = 0;
  for (const l of locals) {
    out.set(l, pos);
    pos += l.length;
  }
  const ev = new DataView(out.buffer);
  ev.setUint32(pos, 0x06054b50, true);
  return out;
}

function buildSingleEntryZip(name: string, payload: string, method = 0): Uint8Array {
  return buildZipEntries([{ name, payload, method }]);
}

describe('browserSasplayImport round-trip & safety validation', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps where a clip starts, and drops a place that is out of range', () => {
    const audio = { sha256: 'a'.repeat(64), storage: 'opfs', rate: 48000, frames: 100, offset: 24000 };
    const opened = (offset: number): unknown => {
      const zip = buildSasplayZip({
        projectId: 'p', projectName: 'Takes', bpm: 120, beatsPerBar: 4, activeSceneId: 's', scenes: [{ id: 's', name: 'Verse' }],
        tracks: [{
          id: 't', pluginId: 'recorder', sceneId: 's', name: 'Take', role: null, contentType: 'audio',
          volume: 0.75, pan: 0, muted: false, soloed: false, meta: { audio: { ...audio, offset } },
        }],
      });
      const read = parseSasplayZip(zip.bytes);
      if (!read.ok) throw Error(read.error);
      return JSON.parse(JSON.stringify(read)).project.tracks[0].meta.audio;
    };
    expect(opened(24000)).toEqual(audio);
    expect(opened(-100)).toEqual({ sha256: audio.sha256, storage: 'opfs' });
  });

  it('round-trips buildSasplayZip -> parseSasplayZip -> restoreSasplayProject identically', () => {
    const zip = buildSasplayZip({
      projectId: 'proj-rt-1',
      projectName: 'Echo Chamber',
      bpm: 132,
      beatsPerBar: 3,
      activeSceneId: 'scene-1',
      scenes: [
        {
          id: 'scene-1',
          name: 'Verse',
          genre: 'ambient',
          bars: 8,
          timeSignature: '3/4',
          contractPrompt: 'warm tape pad',
          chords: [], // cleared by a new length
        },
      ],
      tracks: [
        {
          id: 'trk-pad',
          pluginId: 'synth',
          sceneId: 'scene-1',
          name: 'Pad',
          role: 'pad',
          contentType: 'midi',
          volume: 0.75,
          pan: -0.25,
          muted: false,
          soloed: true,
        },
        {
          id: 'trk-kick',
          pluginId: 'drums',
          sceneId: 'scene-1',
          name: 'Kick',
          role: 'kick',
          contentType: 'sample',
          volume: 0.9,
          pan: 0,
          muted: true,
          soloed: false,
        },
      ],
    });

    const parsed = parseSasplayZip(zip.bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.project.projectId).toBe('proj-rt-1');
    expect(parsed.project.projectName).toBe('Echo Chamber');
    expect(parsed.project.bpm).toBe(132);
    expect(parsed.project.beatsPerBar).toBe(3);
    expect(parsed.project.activeSceneId).toBe('scene-1');
    expect(parsed.project.scenes).toHaveLength(1);
    expect(parsed.project.scenes[0]).toMatchObject({
      id: 'scene-1',
      genre: 'ambient',
      bars: 8,
      timeSignature: '3/4',
      contractPrompt: 'warm tape pad',
    });
    expect(parsed.project.tracks).toHaveLength(2);
    expect(parsed.project.tracks.map((t) => t.id)).toEqual(['trk-pad', 'trk-kick']);

    const pluginStore = new BrowserPluginStateStore();
    const restored = restoreSasplayProject(parsed.project, { storage: localStorage, pluginStore });
    expect(restored).toEqual({ success: true, scenesRestored: 1, tracksRestored: 2 });

    const persisted = loadProjectState('proj-rt-1', localStorage);
    expect(persisted.bpm).toBe(132);
    expect(persisted.beatsPerBar).toBe(3);
    expect(persisted.activeSceneId).toBe('scene-1');
    expect(persisted.scenes['scene-1'].timeSignature).toBe('3/4');
    expect(persisted.scenes['scene-1'].chords).toEqual([]);
    expect(pluginStore.listSceneTracks('scene-1')).toHaveLength(2);
  });

  it('rejects empty, corrupt, truncated, non-STORE, and missing-project archives cleanly', () => {
    expect(parseSasplayZip(new Uint8Array(0)).ok).toBe(false);
    expect(parseSasplayZip(new Uint8Array(32).fill(0xaa)).ok).toBe(false);
    expect(parseSasplayZip(buildSingleEntryZip('manifest.json', '{}')).ok).toBe(false);
    expect(parseSasplayZip(buildSingleEntryZip('project.json', '{}', 8)).ok).toBe(false);
    expect(parseSasplayZip(buildSingleEntryZip('project.json', 'not-json')).ok).toBe(false);
    expect(parseSasplayZip(buildSingleEntryZip('project.json', '[]')).ok).toBe(false);

    const truncated = buildSingleEntryZip('project.json', '{"id":"x"}').subarray(0, 35);
    expect(parseSasplayZip(truncated).ok).toBe(false);
  });

  it('names a playable song bundle instead of reporting a missing project.json (#683 Q-W2)', () => {
    const song = buildZipEntries([
      { name: 'manifest.json', payload: JSON.stringify({ proposalVersion: 3, requiredFeatures: [], sampleRateHz: 48000 }) },
      { name: 'audio/clip-a.flac', payload: 'fLaC' },
    ]);
    const res = parseSasplayZip(song);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('PLAYABLE_SONG');
    expect(res.error).toBe(PLAYABLE_SONG_MESSAGE);
    expect(res.error).not.toMatch(/project\.json/);

    const v1OpenSong = buildZipEntries([
      { name: 'manifest.json', payload: JSON.stringify({ protocolVersion: '1.0.0', workId: 'dawn', entryNode: 'a', nodes: [{ id: 'a' }], edges: [] }) },
      { name: 'audio/clip-a.flac', payload: 'fLaC' },
    ]);
    const v1Res = parseSasplayZip(v1OpenSong);
    expect(v1Res).toEqual({ ok: false, code: 'PLAYABLE_SONG', error: PLAYABLE_SONG_MESSAGE });

    // Not a song: a manifest without an integer proposalVersion or 1.x protocolVersion+nodes keeps the old refusal.
    for (const manifest of ['{}', '{"proposalVersion":"3"}', '{"proposalVersion":3.5}', '{"protocolVersion":"2.0.0","nodes":[]}', 'not-json']) {
      const other = parseSasplayZip(buildSingleEntryZip('manifest.json', manifest));
      expect(other).toEqual({ ok: false, error: 'This file is not a song saved by Studio. (no project.json)' });
    }
  });

  it('strips prototype-pollution keys and clamps out-of-range numeric fields', () => {
    const payload = JSON.stringify({
      id: 'proj-safe',
      name: 'Safe',
      bpm: 999,
      beatsPerBar: 0,
      activeSceneId: '__proto__',
      scenes: [
        { id: '__proto__', name: 'Evil' },
        { id: 'constructor', name: 'Evil2' },
        { id: 'scene-ok', bars: 200, timeSignature: 'bad-meter' },
      ],
      tracks: [
        { id: 'prototype', pluginId: 'drums', name: 'BadTrack' },
        { id: 'trk-ok', pluginId: 'drums', sceneId: 'scene-ok', volume: 9, pan: -5 },
      ],
    });
    const parsed = parseSasplayZip(buildSingleEntryZip('project.json', payload));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.project.bpm).toBe(300);
    expect(parsed.project.beatsPerBar).toBe(1);
    expect(parsed.project.activeSceneId).toBe('scene-ok');
    expect(parsed.project.scenes.map((s) => s.id)).toEqual(['scene-ok']);
    expect(parsed.project.scenes[0].bars).toBe(64);
    expect(parsed.project.scenes[0].timeSignature).toBeUndefined();
    expect(parsed.project.tracks).toHaveLength(1);
    expect(parsed.project.tracks[0]).toMatchObject({ id: 'trk-ok', volume: 1, pan: -1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects whitespace-padded unsafe keys in isSafeKey (trim-before-check)', () => {
    const payload = JSON.stringify({
      id: '  __proto__  ',
      name: 'TrimmedGuard',
      activeSceneId: ' constructor ',
      scenes: [
        { id: ' __proto__ ', name: 'Bad1' },
        { id: '\tprototype\n', name: 'Bad2' },
        { id: 'scene-ok', name: 'Good' },
      ],
      tracks: [
        { id: ' __proto__ ', pluginId: 'drums', name: 'BadTrack' },
        { id: 'trk-1', pluginId: ' constructor ', name: 'BadPlugin' },
        { id: 'trk-ok', pluginId: 'drums', sceneId: 'scene-ok', name: 'GoodTrack' },
      ],
    });
    const parsed = parseSasplayZip(buildSingleEntryZip('project.json', payload));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.project.projectId).not.toBe('__proto__');
    expect(parsed.project.activeSceneId).toBe('scene-ok');
    expect(parsed.project.scenes.map((s) => s.id)).toEqual(['scene-ok']);
    expect(parsed.project.tracks.map((t) => t.id)).toEqual(['trk-ok']);
  });

  it('rejects unsafe ZIP entry names and duplicate entry names', () => {
    for (const badName of ['../evil.json', 'dir\\project.json', 'bad\0.json', 'project.json ', 'project.json.']) {
      const res = parseSasplayZip(buildSingleEntryZip(badName, '{}'));
      expect(res.ok).toBe(false);
    }

    const dup = buildZipEntries([
      { name: 'project.json', payload: '{"id":"a"}' },
      { name: 'project.json', payload: '{"id":"b"}' },
    ]);
    const dupRes = parseSasplayZip(dup);
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) {
      expect(dupRes.error).toMatch(/duplicate/i);
    }
  });

  it('rejects GPBF bit 3 (data descriptor) and CRC32 mismatch', () => {
    const bit3 = buildZipEntries([{ name: 'project.json', payload: '{}', flags: 0x08 }]);
    const bit3Res = parseSasplayZip(bit3);
    expect(bit3Res.ok).toBe(false);
    if (!bit3Res.ok) {
      expect(bit3Res.error).toMatch(/data descriptor/i);
    }

    const badCrc = buildZipEntries([{ name: 'project.json', payload: '{}', crcOverride: 0xdeadbeef }]);
    const crcRes = parseSasplayZip(badCrc);
    expect(crcRes.ok).toBe(false);
    if (!crcRes.ok) {
      expect(crcRes.error).toMatch(/crc32/i);
    }
  });

  const song = (change: Record<string, unknown> = {}): Uint8Array => buildSingleEntryZip('project.json', JSON.stringify({
    id: 'p', name: 'Song', bpm: 97, activeSceneId: 's1', scenes: [{ id: 's1' }],
    tracks: [{ id: 't', pluginId: 'synth', sceneId: 's1', midiClip: { notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 }] } }],
    ...change,
  }));

  it('refuses a file cut anywhere in the song, in a sentence the musician can read', () => {
    const whole = song();
    const end = whole.length - 22; // the directory's end follows, which holds no music
    expect(parseSasplayZip(whole.subarray(0, end)).ok).toBe(true);
    for (let length = 0; length < end; length += 1) {
      const read = parseSasplayZip(whole.subarray(0, length));
      expect(read.ok ? 'opened' : read.error).toMatch(/^This song file is damaged, so it was not opened\. \(it is .*cut short\)$/);
    }
  });

  it('opens files of the first versions: no list of tracks, no scenes, tracks without notes', () => {
    expect(parseSasplayZip(song({ activeSceneId: null, scenes: [], tracks: undefined }))).toMatchObject({ ok: true, project: { bpm: 97, scenes: [], tracks: [] } });
    expect(parseSasplayZip(song({ activeSceneId: null, scenes: [], tracks: [{ id: 't', pluginId: 'synth', sceneId: 'scene-1', hasMidi: true, volume: 0.4 }] })))
      .toMatchObject({ ok: true, project: { tracks: [{ id: 't', sceneId: 'scene-1', volume: 0.4 }] } });
  });

  it.each([
    ['tracks that are no list', { tracks: 'zzz' }],
    ['scenes that are no list', { scenes: {} }],
    ['two scenes with one id', { scenes: [{ id: 's1', name: 'Verse' }, { id: 's1', name: 'Chorus' }] }],
    ['a note no song reaches', { tracks: [{ id: 't', pluginId: 'synth', sceneId: 's1', midiClip: { notes: [{ pitch: 60, startBeat: 1e300, durationBeats: 1, velocity: 90 }] } }] }],
  ])('refuses %s, where it would open with music missing or never end', (_what, change) => {
    const read = parseSasplayZip(song(change));
    expect(read.ok ? 'opened' : read.error).toMatch(/^This song file is damaged/);
  });

  it('refuses lists within lists without end, wherever they are: whoever walks through them would stop with a full stack', () => {
    const lists = '['.repeat(5000) + ']'.repeat(5000);
    for (const change of [`"unknown":${lists}`, `"scenes":[{"id":"s1"}],"tracks":[{"id":"t","pluginId":"synth","sceneId":"s1","meta":{"deep":${lists}}}]`]) {
      const read = parseSasplayZip(buildSingleEntryZip('project.json', `{"id":"p","name":"Song",${change}}`));
      expect(read.ok ? 'opened' : read.error).toMatch(/^This song file is damaged.*nested too deeply/);
    }
  });

  it('reads 100,000 scenes in the time of a blink or two, and does not stand still', () => {
    const from = performance.now();
    const read = parseSasplayZip(song({ scenes: Array.from({ length: 100_000 }, (_, i) => ({ id: `s${i}` })), tracks: [] }));
    expect(read.ok && read.project.scenes).toHaveLength(100_000);
    expect(performance.now() - from).toBeLessThan(5000);
  });
});
