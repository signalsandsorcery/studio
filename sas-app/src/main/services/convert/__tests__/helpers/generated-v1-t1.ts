import { once } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import archiver from 'archiver';
import { buildV1Fixture, makeWav, type V1Fixture } from './generated-v1-a4';

export interface T1Fixture extends V1Fixture {
  sasprojPath: string;
  backupPath: string;
}

async function writeBundle(target: string, projectId: string): Promise<void> {
  const output = fs.createWriteStream(target, { flags: 'wx' });
  const closed = once(output, 'close');
  const archive = archiver('zip');
  archive.on('error', error => output.destroy(error));
  archive.pipe(output);
  archive.append(JSON.stringify({ projectId, title: 'Generated oracle fixture' }), {
    name: 'fixture.json',
    date: new Date('2026-01-01T00:00:00Z'),
  });
  await Promise.all([archive.finalize(), closed]);
}

export async function buildT1Fixture(prefix: string): Promise<T1Fixture> {
  const fixture = await buildV1Fixture(prefix, 'sas-music-engine.db');
  try {
    const mode = fixture.db.pragma('journal_mode = WAL', { simple: true });
    if (mode !== 'wal') throw new Error('Generated Oracle fixture requires WAL mode');
    fixture.db.pragma('wal_autocheckpoint = 0');
    fixture.db.prepare('UPDATE tracks SET updated_at = ? WHERE id = ?').run(
      '2026-01-01 00:00:00', fixture.ids.midiTrack,
    );

    const projectDir = path.join(fixture.userData, 'projects');
    const sasprojPath = path.join(projectDir, 'fixture.sasproj');
    const backupPath = path.join(projectDir, '.sasproj-backups', 'fixture', 'backup.sasproj');
    const renderPath = path.join(fixture.userData, 'render-cache', 'scene-render-1.wav');
    const stemPath = path.join(fixture.userData, 'layer-stems', 'stem-1.wav');
    for (const target of [backupPath, renderPath, stemPath]) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
    }
    await writeBundle(sasprojPath, fixture.projectId);
    fs.copyFileSync(sasprojPath, backupPath, fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(renderPath, makeWav(960, 17), { flag: 'wx' });
    fs.writeFileSync(stemPath, makeWav(480, 23), { flag: 'wx' });
    return { ...fixture, sasprojPath, backupPath };
  } catch (error) {
    fixture.close();
    throw error;
  }
}
