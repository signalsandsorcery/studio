/**
 * @jest-environment node
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import archiver from 'archiver';

import { project_verify_backup, VERIFY_SCRATCH_PREFIX } from '../project-integrity-tools';
import { md5OfString } from '../../services/bundle-integrity';

/** Build a .sasproj-shaped zip at zipPath from a manifest + named file blobs. */
function buildZip(
  zipPath: string,
  manifest: unknown,
  files: Record<string, string>
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 6 } });
    output.on('close', () => resolve());
    archive.on('error', reject);
    archive.pipe(output);
    archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
    for (const [name, content] of Object.entries(files)) {
      archive.append(content, { name });
    }
    archive.finalize();
  });
}

/**
 * The verifier's own scratch folders for one call: `mkdtemp` is watched while `run` runs, and every folder it made
 * with the verifier's prefix is returned. The check is about THIS call only: async work another test or suite left
 * running in this worker may create and remove scratch folders of its own at any moment.
 */
async function scratchMadeBy<T>(run: () => Promise<T>): Promise<{ result: T; made: string[] }> {
  const promises = jest.requireActual<typeof import('fs/promises')>('fs/promises');
  const real = promises.mkdtemp.bind(promises);
  const made: string[] = [];
  const spy = jest.spyOn(promises, 'mkdtemp').mockImplementation((async (prefix: string, options?: unknown) => {
    const folder = await (real as (p: string, o?: unknown) => Promise<string>)(prefix, options);
    if (path.basename(prefix).startsWith(VERIFY_SCRATCH_PREFIX)) made.push(folder);
    return folder;
  }) as typeof promises.mkdtemp);
  try {
    return { result: await run(), made };
  } finally {
    spy.mockRestore();
  }
}

describe('project_verify_backup', () => {
  let dir: string;
  // Each test gets its own temp root (os.tmpdir() reads these on every call), so the scratch-folder checks see only
  // this test's verifier, never another suite's running in parallel.
  const tempVars = ['TMPDIR', 'TMP', 'TEMP'] as const;
  let savedTemp: Partial<Record<(typeof tempVars)[number], string | undefined>> = {};

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-tool-'));
    const tmpRoot = path.join(dir, 'tmp');
    fs.mkdirSync(tmpRoot);
    savedTemp = Object.fromEntries(tempVars.map(name => [name, process.env[name]]));
    for (const name of tempVars) process.env[name] = tmpRoot;
  });
  afterEach(() => {
    for (const name of tempVars) {
      const value = savedTemp[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const DATA = JSON.stringify({
    scenes: [], tracks: [], audioTracks: [], sampleTracks: [], chordProgressions: [],
  }, null, 2);
  const SAMPLE = 'RIFF....fake-wav-bytes';

  async function makeBackup(
    opts: { tamperData?: boolean; tamperAsset?: boolean; noChecksums?: boolean } = {}
  ): Promise<string> {
    const files: Record<string, string> = {
      'project-data.json': opts.tamperData ? DATA + ' TAMPERED' : DATA,
      'samples/kick.wav': opts.tamperAsset ? SAMPLE + ' TAMPERED' : SAMPLE,
    };
    const manifest: Record<string, unknown> = {
      formatVersion: 2,
      appVersion: '9.9.9-test',
      exportedAt: '2026-06-15T00:00:00.000Z',
    };
    if (!opts.noChecksums) {
      // Checksums are computed from the PRISTINE content, so tampering => mismatch.
      manifest.checksums = {
        'project-data.json': md5OfString(DATA),
        'samples/kick.wav': md5OfString(SAMPLE),
      };
    }
    const zipPath = path.join(dir, 'backup.sasproj');
    await buildZip(zipPath, manifest, files);
    return zipPath;
  }

  it('reports a clean backup as intact', async () => {
    const res = await project_verify_backup.handler({ path: await makeBackup() });
    expect(res.success).toBe(true);
    expect(res.changes).toMatchObject({
      ok: true,
      structureOk: true,
      hasChecksums: true,
      filesChecked: 2,
      corruptFiles: [],
      missingFiles: [],
    });
    expect(res.message).toMatch(/intact/);
  });

  it('flags a corrupt project-data.json as a structural failure', async () => {
    const res = await project_verify_backup.handler({ path: await makeBackup({ tamperData: true }) });
    expect(res.success).toBe(true); // the verification itself ran
    expect(res.changes).toMatchObject({ ok: false, structureOk: false });
    expect(res.message).toMatch(/CORRUPT|integrity problems/);
  });

  it('flags a corrupt asset but keeps structureOk true', async () => {
    const res = await project_verify_backup.handler({ path: await makeBackup({ tamperAsset: true }) });
    expect(res.changes).toMatchObject({ ok: false, structureOk: true });
    expect((res.changes as { corruptFiles?: string[] }).corruptFiles).toContain('samples/kick.wav');
  });

  it('reports a pre-checksum backup as readable-but-unverifiable', async () => {
    const res = await project_verify_backup.handler({ path: await makeBackup({ noChecksums: true }) });
    expect(res.changes).toMatchObject({ ok: true, hasChecksums: false });
  });

  it.each([
    ['legacy-readable', undefined, DATA, true, 'none', 0, false],
    ['legacy-missing', undefined, null, false, 'none', 0, false],
    ['legacy-malformed', undefined, '{broken', false, 'none', 0, false],
    ['legacy-missing-data-arrays', undefined, '{"scenes":[]}', false, 'none', 0, false],
    ['empty-map', {}, DATA, true, 'none', 0, false],
    ['asset-only', { 'samples/kick.wav': md5OfString(SAMPLE) }, DATA, true, 'partial', 1, false],
    ['anchor-only', { 'project-data.json': md5OfString(DATA) }, DATA, true, 'partial', 1, false],
    ['anchor-only-missing-unchecked-asset', { 'project-data.json': md5OfString(DATA) }, DATA, true, 'partial', 1, false],
    ['modern', { 'project-data.json': md5OfString(DATA), 'samples/kick.wav': md5OfString(SAMPLE) }, DATA, true, 'complete', 2, true],
  ])('reports %s with accurate structural and checksum coverage', async (
    name, checksums, projectData, structureOk, checksumCoverage, filesChecked, intact
  ) => {
    const zip = path.join(dir, name + '.sasproj');
    const manifest = {
      formatVersion: 2,
      project: { originalId: 'synthetic', name: 'Checksum fixture', tempo: 120 },
      assets: { samples: [{ archivePath: 'samples/kick.wav' }], audioTracks: [] },
      ...(checksums === undefined ? {} : { checksums }),
    };
    const files: Record<string, string> = {};
    if (name !== 'anchor-only-missing-unchecked-asset') files['samples/kick.wav'] = SAMPLE;
    if (typeof projectData === 'string') files['project-data.json'] = projectData;
    await buildZip(zip, manifest, files);
    const beforeBytes = fs.readFileSync(zip);
    const { result, made } = await scratchMadeBy(() => project_verify_backup.handler({ path: zip }));
    console.info('Backup verifier verdict:', JSON.stringify({ name, success: result.success, changes: result.changes, message: result.message }));
    expect(made).toHaveLength(1);
    expect(fs.existsSync(made[0])).toBe(false);
    expect(fs.readFileSync(zip)).toEqual(beforeBytes);
    expect(result.success).toBe(true);
    const missingUnchecked = name === 'anchor-only-missing-unchecked-asset';
    expect(result.changes).toMatchObject({
      ok: Boolean(structureOk) && !missingUnchecked, structureOk, checksumCoverage, filesChecked, hasChecksums: Number(filesChecked) > 0,
    });
    if (checksumCoverage === 'partial') expect(result.changes).toMatchObject({ uncheckedFiles: missingUnchecked ? 0 : 1 });
    if (missingUnchecked) {
      expect(result.changes).toMatchObject({ missingFiles: ['samples/kick.wav'], corruptFiles: [] });
      expect(result.message).toContain('samples/kick.wav');
    }
    if (intact) expect(result.message).toMatch(/is intact/);
    else expect(result.message).not.toMatch(/is intact/);
    if (name === 'legacy-missing') expect(result.changes).toMatchObject({ missingFiles: ['project-data.json'] });
    if (name === 'legacy-malformed' || name === 'legacy-missing-data-arrays') {
      expect(result.changes).toMatchObject({ corruptFiles: ['project-data.json'] });
    }
  });

  it.each([false, true])('reports missing declared sample, audio and freeze paths (hashed anchor: %s)', async withAnchor => {
    const zip = path.join(dir, 'missing-assets.sasproj');
    const data = JSON.stringify({ ...JSON.parse(DATA), trackFreezes: [
      { archivePath: 'frozen/tracks/./missing.wav' },
    ] });
    const manifest = {
      formatVersion: 2,
      project: { originalId: 'synthetic', name: 'Declared files', tempo: 120 },
      assets: {
        samples: [{ archivePath: 'samples/lost.wav' }, { archivePath: 'samples/./good.wav' }, { archivePath: null }],
        audioTracks: [
          { rawArchivePath: 'audio-tracks/raw/./lost.wav', processedArchivePath: 'audio-tracks/processed/good.wav' },
          { rawArchivePath: 'audio-tracks/raw/lost.wav', processedArchivePath: null },
        ],
      },
      frozenAudio: [{ archivePath: 'frozen/missing.wav' }, { archivePath: 'frozen/good.wav' }],
      ...(withAnchor ? { checksums: { 'project-data.json': md5OfString(data) } } : {}),
    };
    await buildZip(zip, manifest, {
      'project-data.json': data, 'samples/good.wav': SAMPLE,
      'audio-tracks/processed/good.wav': SAMPLE, 'frozen/good.wav': SAMPLE,
    });
    const source = fs.readFileSync(zip);
    const { result, made } = await scratchMadeBy(() => project_verify_backup.handler({ path: zip }));
    console.info('Declared ZIP assets verdict:', JSON.stringify({ withAnchor, success: result.success, changes: result.changes, message: result.message }));
    expect(made).toHaveLength(1);
    expect(fs.existsSync(made[0])).toBe(false);
    expect(fs.readFileSync(zip)).toEqual(source);
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({
      ok: false, structureOk: true, corruptFiles: [], checksumCoverage: withAnchor ? 'partial' : 'none',
      uncheckedFiles: withAnchor ? 3 : 4,
      missingFiles: ['samples/lost.wav', 'audio-tracks/raw/lost.wav', 'frozen/missing.wav', 'frozen/tracks/missing.wav'],
    });
    expect(result.message).toContain('samples/lost.wav');
  });

  it('fails clearly when the path does not exist', async () => {
    const res = await project_verify_backup.handler({ path: path.join(dir, 'nope.sasproj') });
    expect(res.success).toBe(false);
    expect(res.error).toBeDefined();
  });

  it('fails when no path is given', async () => {
    const res = await project_verify_backup.handler({});
    expect(res.success).toBe(false);
  });
});
