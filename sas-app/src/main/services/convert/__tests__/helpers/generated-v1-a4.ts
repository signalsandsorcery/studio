import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { applyV1Schema } from './v1-schema/apply-v1-schema';

const ids = {
  sceneA: '1b4e28ba-2fa1-41d2-883f-0016d3cca427',
  sceneB: '20b40000-0000-4000-8000-000000000002',
  midiTrack: '20b40000-0000-4000-8000-000000000003',
  padTrack: '20b40000-0000-4000-8000-000000000004',
  deletedTrack: '20b40000-0000-4000-8000-000000000005',
  audioTrack: '20b40000-0000-4000-8000-000000000006',
  sampleTrack: '20b40000-0000-4000-8000-000000000007',
  sample: '20b40000-0000-4000-8000-000000000008',
  arrangement: '20b40000-0000-4000-8000-000000000009',
};
const projectId = '20b40000-0000-4000-8000-000000000001';

export interface V1Fixture {
  root: string;
  userData: string;
  db: Database.Database;
  dbPath: string;
  projectId: string;
  ids: typeof ids;
  media: { kick: string; loop: string };
  mediaFiles: readonly string[];
  close(): void;
}

export function makeWav(frames: number, seed: number): Buffer {
  const pcmBytes = frames * 2;
  const wav = Buffer.alloc(44 + pcmBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + pcmBytes, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcmBytes, 40);
  for (let i = 0; i < frames; i++) {
    wav.writeInt16LE(((i + seed) % 128 - 64) * 32, 44 + i * 2);
  }
  return wav;
}

export async function buildV1Fixture(
  prefix: string,
  databaseName: 'music.sqlite' | 'sas-music-engine.db' = 'music.sqlite',
): Promise<V1Fixture> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-')));
  const userData = path.join(root, 'profile');
  const mediaDir = path.join(root, 'media');
  const media = { kick: path.join(mediaDir, 'kick.wav'), loop: path.join(mediaDir, 'loop.wav') };
  const mediaFiles = [media.kick, media.loop];
  const dbPath = path.join(userData, databaseName);
  let db: Database.Database | undefined;
  try {
    fs.mkdirSync(userData);
    fs.mkdirSync(mediaDir);
    fs.writeFileSync(media.kick, makeWav(960, 3));
    fs.writeFileSync(media.loop, makeWav(4800, 7));
    const fixtureDb = new Database(dbPath);
    db = fixtureDb;
    applyV1Schema(fixtureDb);
    fixtureDb.transaction(() => {
      fixtureDb.prepare('INSERT INTO projects (id, name, tempo, document_id, project_path) VALUES (?, ?, ?, ?, ?)').run(
        projectId, 'Synthetic Song', 112, 'doc-0000-synthetic', path.join(userData, 'projects', 'fixture.sasproj'),
      );
      const scene = fixtureDb.prepare(
        'INSERT INTO loop_sections (id, project_id, name, position, length_bars) VALUES (?, ?, ?, ?, ?)',
      );
      scene.run(ids.sceneA, projectId, 'Verse', 0, 8);
      scene.run(ids.sceneB, projectId, 'Chorus', 1, 4);
      const notes = JSON.stringify([
        { pitch: 36, velocity: 0, startTime: 0, duration: 0.5 },
        { pitch: 38, velocity: 0, startTime: 1, duration: 0.25 },
      ]);
      const track = fixtureDb.prepare(
        'INSERT INTO tracks (id, project_id, scene_id, track_index, display_name, role, midi_data, volume, pan, muted, soloed, binding_status, plugin_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      track.run(ids.midiTrack, projectId, ids.sceneA, 0, 'Bass', 'basses', notes, 0.8, -0.25, 0, 1, 'bound', 'sas-bass-plugin');
      track.run(ids.padTrack, projectId, ids.sceneB, 0, 'Pad', 'pads', '[]', 0.7, 0, 1, 0, 'bound', null);
      track.run(ids.deletedTrack, projectId, ids.sceneA, 9, 'Deleted', null, '[]', 1, 0, 0, 0, 'deleted', null);
      fixtureDb.prepare(
        'INSERT INTO audio_tracks (id, project_id, scene_id, track_index, display_name, raw_file_path, file_name, volume, offset_samples) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(ids.audioTrack, projectId, ids.sceneA, 2, 'Loop', media.loop, 'loop.wav', 0.6, -480);
      fixtureDb.prepare('INSERT INTO samples (id, filename, file_path, md5_hash) VALUES (?, ?, ?, ?)').run(
        ids.sample, 'kick.wav', media.kick, 'a'.repeat(32),
      );
      fixtureDb.prepare('INSERT INTO sample_tracks (id, project_id, scene_id, sample_id, display_name) VALUES (?, ?, ?, ?, ?)').run(
        ids.sampleTrack, projectId, ids.sceneA, ids.sample, 'Kick',
      );
      fixtureDb.prepare('INSERT INTO arrangements (id, project_id, document_id, name) VALUES (?, ?, ?, ?)').run(
        ids.arrangement, projectId, 'doc-0000-synthetic', 'Song',
      );
      fixtureDb.prepare('INSERT INTO plugin_data (id, plugin_id, project_id, key, value) VALUES (?, ?, ?, ?, ?)').run(
        'fixture-path', 'fixture-panel', projectId, 'media', JSON.stringify({ path: media.kick }),
      );
    })();
    return {
      root, userData, db: fixtureDb, dbPath, projectId, ids, media, mediaFiles,
      close() {
        fixtureDb.close();
        fs.rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    db?.close();
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
