/** @jest-environment node */
/** The main process reads a Web song too, so the reader must load and work with no page around it. */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from '@jest/globals';
import { buildSasplayZip } from '../../../renderer/services/browserSasplayExport';
import { parseSasplayZip } from '../../../shared/sasplay/reader';

describe('the song file reader outside a page', () => {
  it('reads a song, and refuses a cut one', () => {
    expect(typeof (globalThis as { window?: unknown }).window).toBe('undefined');
    const { bytes } = buildSasplayZip({ projectId: 'p1', projectName: 'Song', bpm: 100, scenes: [{ id: 's1', name: 'Verse' }], tracks: [] });
    expect(parseSasplayZip(new Uint8Array(Buffer.from(bytes)))).toMatchObject({ ok: true, project: { projectName: 'Song', bpm: 100, activeSceneId: 's1' } });
    expect(parseSasplayZip(bytes.slice(0, 60))).toMatchObject({ ok: false });
  });

  it('takes nothing from the page\'s code', () => {
    const dir = path.resolve(__dirname, '../../../shared/sasplay');
    for (const file of fs.readdirSync(dir)) expect([file, fs.readFileSync(path.join(dir, file), 'utf8')]).toEqual([file, expect.not.stringMatching(/from '[^']*renderer/)]);
  });
});
