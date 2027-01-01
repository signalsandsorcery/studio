/**
 * @jest-environment node
 *
 * A project as one file: out through the real zip, back in as a new project, byte for byte. The projects are made up.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import archiver from 'archiver';

const mockOpenPrepared = jest.fn<(prepare: (folder: string) => Promise<{ ok: boolean; path?: string; errorCode?: string; error?: string }>, hooks?: unknown) => Promise<Record<string, unknown>>>();
jest.mock('../core-project-session', () => ({
  openPreparedCoreProject: (...a: Parameters<typeof mockOpenPrepared>) => mockOpenPrepared(...a),
  uniquePackagePath: (folder: string, name: string) => mockPlace(folder, name),
}));
const mockPlace = (folder: string, name: string): string => {
  for (let i = 1; ; i++) {
    const p = path.join(folder, `${i === 1 ? name : `${name} ${i}`}.sasproject`);
    if (!fs.existsSync(p)) return p;
  }
};

import { exportProjectArchive, openProjectArchive, unpackProjectArchive, verifyProjectArchive } from '../project-archive';
import { verifySasprojectPackage } from '../core-package-verify';

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
let root: string;
let projects: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-archive-'));
  projects = path.join(root, 'projects');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const tone = Buffer.from(Array.from({ length: 50_000 }, (_, i) => (i * 7919) % 251));

/** A small whole project: the document, one sound, one log. */
function writeProject(at: string, extra?: { external?: boolean; without?: string }): void {
  const files: Record<string, Buffer> = {
    'project.json': Buffer.from(JSON.stringify({ name: 'Ä song', scenes: [1, 2, 3] })),
    [`audio/${sha(tone)}.wav`]: tone,
    [`data/${sha(Buffer.from('notes'))}.json`]: Buffer.from('notes'),
  };
  const log = Buffer.from('{"seq":1}\n{"seq":2}\n');
  const entry = (b: Buffer): { sha256: string; size: number } => ({ sha256: sha(b), size: b.length });
  const manifest = {
    schema: 'sas-project/1', generation: 4,
    files: Object.fromEntries(Object.entries(files).map(([k, b]) => [k, entry(b)])),
    logs: { 'log.jsonl': entry(log) },
    audio: { [sha(tone)]: { mode: 'embedded', ext: 'wav' }, ...(extra?.external ? { ['a'.repeat(64)]: { mode: 'external', ext: 'wav' } } : {}) },
  };
  for (const [rel, bytes] of Object.entries({ ...files, 'log.jsonl': log, 'manifest.json': Buffer.from(JSON.stringify(manifest)) })) {
    if (extra?.without && rel.startsWith(extra.without)) continue;
    fs.mkdirSync(path.dirname(path.join(at, rel)), { recursive: true });
    fs.writeFileSync(path.join(at, rel), bytes);
  }
}
const engineCopy = (extra?: Parameters<typeof writeProject>[1]) => async (dest: string) => {
  writeProject(dest, extra);
  return { success: true, projectId: 'core:/m/A.sasproject', filePath: dest };
};
function tree(dir: string, rel = ''): Record<string, string> {
  return Object.assign({}, ...fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).map((e) => {
    const under = path.posix.join(rel, e.name);
    return e.isDirectory() ? tree(dir, under) : { [under]: sha(fs.readFileSync(path.join(dir, under))) };
  })) as Record<string, string>;
}
async function zipOf(file: string, fill: (a: archiver.Archiver) => void): Promise<string> {
  const a = archiver('zip');
  const out = fs.createWriteStream(file);
  const done = new Promise<void>((r) => { out.on('close', () => r()); });
  a.pipe(out);
  fill(a);
  await a.finalize();
  await done;
  return file;
}
const unpack = (file: string, freeBytes?: () => Promise<number | null>) =>
  unpackProjectArchive(file, projects, { place: (name) => mockPlace(projects, name), ...(freeBytes ? { freeBytes } : {}) });
const left = (): string[] => (fs.existsSync(projects) ? fs.readdirSync(projects) : []);

describe('a project as one file', () => {
  it('goes out and comes back byte for byte, twice without replacing anything, and leaves no scratch behind', async () => {
    const target = path.join(root, 'Ä song.sasproject.zip');
    const made = await exportProjectArchive(target, undefined, engineCopy());
    expect(made).toMatchObject({ success: true, filePath: target, bytes: fs.statSync(target).size, notes: [] });
    expect(fs.readdirSync(root)).toEqual([path.basename(target)]);

    const original = path.join(root, 'original.sasproject');
    writeProject(original);
    const before = sha(fs.readFileSync(target));
    const first = await unpack(target);
    expect(first).toEqual({ ok: true, path: path.join(projects, 'Ä song.sasproject'), warnings: [] });
    expect(tree(path.join(projects, 'Ä song.sasproject'))).toEqual(tree(original));
    expect(await verifySasprojectPackage(path.join(projects, 'Ä song.sasproject'))).toMatchObject({ ok: true, report: { ok: true } });
    expect(await unpack(target)).toMatchObject({ ok: true, path: path.join(projects, 'Ä song 2.sasproject') });
    expect(left().sort()).toEqual(['Ä song 2.sasproject', 'Ä song.sasproject']);
    expect(sha(fs.readFileSync(target))).toBe(before);
  });

  it('a name without .sasproject still holds a project folder', async () => {
    const target = path.join(root, 'Backup.ZIP');
    expect(await exportProjectArchive(target, undefined, engineCopy())).toMatchObject({ success: true });
    expect(await unpack(target)).toMatchObject({ ok: true, path: path.join(projects, 'Backup.sasproject') });
  });

  it('a taken name is refused before the engine is asked; a confirmed one is replaced; a folder never', async () => {
    const target = path.join(root, 'Song.zip');
    fs.writeFileSync(target, 'mine');
    const engine = jest.fn(engineCopy());
    expect(await exportProjectArchive(target, undefined, engine)).toMatchObject({ success: false, errorCode: 'EXPORT_EXISTS' });
    expect(engine).not.toHaveBeenCalled();
    expect(fs.readFileSync(target, 'utf8')).toBe('mine');
    expect(await exportProjectArchive(target, { replace: true }, engine)).toMatchObject({ success: true });
    fs.mkdirSync(path.join(root, 'Folder.zip'));
    expect(await exportProjectArchive(path.join(root, 'Folder.zip'), { replace: true }, engine)).toMatchObject({ success: false, errorCode: 'EXPORT_EXISTS' });
  });

  it('an engine that refuses, or a copy that cannot be zipped, leaves the earlier file and no scratch', async () => {
    const target = path.join(root, 'Song.zip');
    fs.writeFileSync(target, 'earlier');
    expect(await exportProjectArchive(target, { replace: true }, async () => ({ success: false, errorCode: 'ENGINE_BUSY', error: 'busy' }))).toEqual({ success: false, errorCode: 'ENGINE_BUSY', error: 'busy' });
    const r = await exportProjectArchive(target, { replace: true }, async (dest) => {
      writeProject(dest);
      fs.symlinkSync('/etc/hosts', path.join(dest, 'link'));
      return { success: true };
    });
    expect(r).toMatchObject({ success: false, errorCode: 'EXPORT_FAILED' });
    expect(fs.readFileSync(target, 'utf8')).toBe('earlier');
    expect(fs.readdirSync(root)).toEqual(['Song.zip']);
  });

  it('sounds kept outside the project are told at the export and at the open', async () => {
    const target = path.join(root, 'Song.sasproject.zip');
    const made = await exportProjectArchive(target, undefined, engineCopy({ external: true }));
    expect(made.notes?.[0]).toContain('One sound is kept outside the project');
    const r = await unpack(target);
    expect(r.ok && r.warnings[0]).toContain('One sound was kept outside the project');
  });
});

describe('a file from somewhere else', () => {
  const files = (a: archiver.Archiver, top = 'Song.sasproject', extra?: Parameters<typeof writeProject>[1]): void => {
    const made = fs.mkdtempSync(path.join(root, 'src-'));
    writeProject(made, extra);
    a.directory(made, top);
  };
  const refused = async (file: string, words: RegExp): Promise<void> => {
    const r = await unpack(file);
    expect(r).toMatchObject({ ok: false, errorCode: 'PROJECT_FILE' });
    expect(!r.ok && r.error).toMatch(words);
    expect(left()).toEqual([]);
  };

  it('a project folder that the operating system zipped opens; its own additions stay out', async () => {
    const file = await zipOf(path.join(root, 'Song.sasproject (1).zip'), (a) => {
      files(a);
      a.append('x', { name: '__MACOSX/Song.sasproject/._project.json' });
      a.append('x', { name: 'Song.sasproject/.DS_Store' });
      a.append('x', { name: 'Song.sasproject/.cache/render.wav' });
      a.append('', { name: 'Song.sasproject/.lock' });
    });
    const r = await unpack(file);
    expect(r).toMatchObject({ ok: true, path: path.join(projects, 'Song.sasproject'), warnings: [] });
    expect(fs.readdirSync(path.join(projects, 'Song.sasproject')).sort()).toEqual(['audio', 'data', 'log.jsonl', 'manifest.json', 'project.json']);
  });

  it('is refused with a reason, and nothing is left behind', async () => {
    const zip = (name: string, fill: (a: archiver.Archiver) => void): Promise<string> => zipOf(path.join(root, name), fill);
    await refused(await zip('photos.zip', (a) => a.append('x', { name: 'photo.jpg' })), /must hold one folder/);
    await refused(await zip('two.zip', (a) => { files(a); files(a, 'Other.sasproject'); }), /must hold one folder/);
    await refused(await zip('empty.zip', (a) => a.append('x', { name: 'Song.sasproject/readme.txt' })), /manifest\.json is not in it/);
    await refused(await zip('link.zip', (a) => { files(a); a.symlink('Song.sasproject/audio/out', '../../../secret'); }), /holds a link/);
    await refused(await zip('twice.zip', (a) => { files(a); a.append('other', { name: 'Song.sasproject/project.json' }); }), /damaged/);
    await refused(await zip('part.zip', (a) => files(a, 'Song.sasproject', { without: 'project.json' })), /missing or damaged/);
    const text = path.join(root, 'text.zip');
    fs.writeFileSync(text, 'not a zip at all, only words that are long enough to be looked at');
    await refused(text, /damaged, or only a part/);
  });

  it('a path that climbs out is refused before anything is written', async () => {
    // archiver cleans such names itself, so the bytes are changed afterwards to a name of the same length.
    const file = await zipOf(path.join(root, 'climb.zip'), (a) => { files(a); a.append('evil', { name: 'Song.sasproject/aa/aa/evil.txt' }); });
    const bytes = fs.readFileSync(file).toString('latin1').split('Song.sasproject/aa/aa/evil.txt').join('Song.sasproject/../../evil.txt');
    fs.writeFileSync(file, Buffer.from(bytes, 'latin1'));
    await refused(file, /./);
    expect(fs.existsSync(path.join(root, 'evil.txt'))).toBe(false);
  });

  it('a cut download and a changed byte are found', async () => {
    const target = path.join(root, 'Song.sasproject.zip');
    await exportProjectArchive(target, undefined, engineCopy());
    const whole = fs.readFileSync(target);
    fs.writeFileSync(target, whole.subarray(0, whole.length / 2));
    await refused(target, /only a part of it arrived/);
    const changed = Buffer.from(whole);
    changed[whole.indexOf(tone.subarray(100, 140)) + 5] ^= 0xff; // the sound is stored, so its bytes are in the file as they are
    fs.writeFileSync(target, changed);
    await refused(target, /is damaged/);
  });

  it('a file that the project needs was missing already: refused, as the engine would', async () => {
    const file = await zipOf(path.join(root, 'Song.zip'), (a) => files(a, 'Song.sasproject', { without: 'data/' }));
    const r = await unpack(file);
    expect(r).toMatchObject({ ok: false });
    expect(left()).toEqual([]);
  });

  it('a full disk is told before the first byte', async () => {
    const target = path.join(root, 'Song.sasproject.zip');
    await exportProjectArchive(target, undefined, engineCopy());
    expect(await unpack(target, async () => 1000)).toMatchObject({ ok: false, errorCode: 'DISK_FULL', error: expect.stringContaining('Not enough free disk space') });
    expect(left()).toEqual([]);
    expect(await unpack(target, async () => null)).toMatchObject({ ok: true });
  });

  it('a check leaves nothing, and says what it found', async () => {
    const target = path.join(root, 'Song.sasproject.zip');
    await exportProjectArchive(target, undefined, engineCopy());
    const scratch = path.join(root, 'scratch');
    expect(await verifyProjectArchive(target, scratch)).toMatchObject({ ok: true, report: { ok: true, blobsChecked: 2, logsChecked: 1 } });
    expect(fs.readdirSync(scratch)).toEqual([]);
  });
});

describe('openProjectArchive', () => {
  it('opens what it unpacked; an open that fails after that says where the project is', async () => {
    const target = path.join(root, 'Song.sasproject.zip');
    await exportProjectArchive(target, undefined, engineCopy({ external: true }));
    mockOpenPrepared.mockImplementation(async (prepare) => {
      const r = await prepare(projects);
      return r.ok ? { success: true, projectId: `core:${r.path}`, projectPath: r.path } : { success: false, ...r };
    });
    const opened = await openProjectArchive(target);
    expect(opened).toMatchObject({ success: true, projectPath: path.join(projects, 'Song.sasproject') });
    expect(opened.warnings).toHaveLength(1);
    mockOpenPrepared.mockImplementation(async (prepare) => { await prepare(projects); return { success: false, errorCode: 'ENGINE_ERROR', error: 'The engine stopped.' }; });
    const failed = await openProjectArchive(target);
    expect(failed.error).toBe(`The engine stopped. The project was unpacked and is kept: ${path.join(projects, 'Song 2.sasproject')}`);
    mockOpenPrepared.mockImplementation(async () => ({ success: false, errorCode: 'RECORDING_UNRESOLVED', error: 'Project change paused.' }));
    expect(await openProjectArchive(target)).toMatchObject({ success: false, error: 'Project change paused.' });
    expect(left()).toHaveLength(2);
  });
});
