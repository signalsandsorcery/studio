/**
 * @jest-environment node
 *
 * Integration tests for the PITCHED instrument import path: a folder of WAVs →
 * per-instrument `<category>/<id>/manifest.json` with a single zone whose
 * `root_midi` is resolved from the WAV `smpl` chunk → filename note token →
 * default 60. Real temp dirs + real files; the detect-key (audio-tool) path is
 * never exercised (analyzePitch off), so no binary is spawned.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let tmpUserData: string;
let tmpSource: string;

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => tmpUserData,
  getSamplePacksDir: () => path.join(tmpUserData, 'sample-packs'),
  getUserDataSubpath: (...parts: string[]) => path.join(tmpUserData, ...parts),
  expandUserDataPath: (p: string) => p,
  APP_NAME: 'signals-and-sorcery-test',
}));
jest.mock('electron', () => ({ BrowserWindow: { getAllWindows: (): unknown[] => [] } }));
jest.mock('../sample-ingestion-service', () => ({
  computeMD5: (filePath: string): Promise<string> =>
    new Promise((resolve, reject) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const c = require('crypto');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const f = require('fs');
      const hash = c.createHash('md5');
      const stream = f.createReadStream(filePath);
      stream.on('data', (chunk: Buffer) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    }),
}));

import { UserSampleImportService } from '../user-sample-import-service';

// ── WAV builders (a real RIFF with an optional smpl chunk) ───────────────────
function chunk(id: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(id, 0, 'latin1');
  header.writeUInt32LE(data.length, 4);
  const pad = data.length % 2 === 1 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([header, data, pad]);
}
function smplData(note: number): Buffer {
  const b = Buffer.alloc(36);
  b.writeUInt32LE(note, 12);
  return b;
}
function wav(opts: { smplNote?: number; unique: string }): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(44100, 4);
  fmt.writeUInt32LE(44100, 8);
  fmt.writeUInt16LE(1, 12);
  fmt.writeUInt16LE(8, 14);
  const chunks = [chunk('fmt ', fmt)];
  if (opts.smplNote !== undefined) chunks.push(chunk('smpl', smplData(opts.smplNote)));
  // Unique data bytes so each file's md5 differs.
  chunks.push(chunk('data', Buffer.from(`audio-${opts.unique}`)));
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), ...chunks]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}
function writeWav(abs: string, opts: { smplNote?: number; unique: string }): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, wav(opts));
}

function buildSource(): string {
  const root = path.join(tmpSource, 'My Inst Pack');
  // smpl chunk wins → root 62.
  writeWav(path.join(root, 'Pianos', 'Mellow.wav'), { smplNote: 62, unique: 'mellow' });
  // No chunk, filename note token C3 → root 48.
  writeWav(path.join(root, 'Pianos', 'Grand_C3.wav'), { unique: 'grand' });
  // No chunk, no token → default 60.
  writeWav(path.join(root, 'Basses', 'Sub.wav'), { unique: 'sub' });
  return root;
}

beforeEach(() => {
  tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'usi-inst-ud-'));
  tmpSource = fs.mkdtempSync(path.join(os.tmpdir(), 'usi-inst-src-'));
});
afterEach(() => {
  fs.rmSync(tmpUserData, { recursive: true, force: true });
  fs.rmSync(tmpSource, { recursive: true, force: true });
});

describe('instrument import (pitched single-zone)', () => {
  it('suggests categories and exposes instrument categories as valid targets', async () => {
    const scan = await UserSampleImportService.scanSource(buildSource(), 'instruments');
    const byName = Object.fromEntries(scan.groups.map((g) => [g.folderName, g]));
    expect(byName.Pianos.suggestedRole).toBe('pianos');
    expect(byName.Basses.suggestedRole).toBe('basses');
    expect(scan.validTargets).toContain('pianos');
    expect(scan.totalImportableFiles).toBe(3);
  });

  it('writes <category>/<id>/manifest.json with the resolved root note', async () => {
    const scan = await UserSampleImportService.scanSource(buildSource(), 'instruments');
    const folderRoles: Record<string, string> = {};
    for (const g of scan.groups) folderRoles[g.sourceFolder] = g.suggestedRole ?? '';

    const result = await UserSampleImportService.commitImport({
      scanId: scan.scanId,
      packName: 'My Inst Pack',
      folderRoles,
      skipDuplicates: false,
    });
    expect(result.success).toBe(true);
    expect(result.importedFiles).toBe(3);

    const packRoot = path.join(tmpUserData, 'user-samples', 'instruments', 'my-inst-pack');

    // smpl chunk → 62.
    const mellow = JSON.parse(
      fs.readFileSync(path.join(packRoot, 'pianos', 'mellow', 'manifest.json'), 'utf-8'),
    );
    expect(mellow.schema_version).toBe(1);
    expect(mellow.zones).toHaveLength(1);
    expect(mellow.zones[0]).toMatchObject({ sample: 'mellow.wav', root_midi: 62, min_midi: 0, max_midi: 127 });
    expect(mellow.loop).toBeNull();
    expect(fs.existsSync(path.join(packRoot, 'pianos', 'mellow', 'mellow.wav'))).toBe(true);

    // filename token C3 → 48.
    const grand = JSON.parse(
      fs.readFileSync(path.join(packRoot, 'pianos', 'grand-c3', 'manifest.json'), 'utf-8'),
    );
    expect(grand.zones[0].root_midi).toBe(48);

    // nothing → default 60.
    const sub = JSON.parse(
      fs.readFileSync(path.join(packRoot, 'basses', 'sub', 'manifest.json'), 'utf-8'),
    );
    expect(sub.zones[0].root_midi).toBe(60);

    // Pack manifest records rootMidi + rootSource per file.
    const packManifest = JSON.parse(fs.readFileSync(path.join(packRoot, '_import-manifest.json'), 'utf-8'));
    const sources = Object.fromEntries(packManifest.files.map((f: { relPath: string; rootSource: string }) => [f.relPath.split('/')[1], f.rootSource]));
    expect(sources.mellow).toBe('smpl');
    expect(sources['grand-c3']).toBe('filename');
    expect(sources.sub).toBe('default');
  });
});
