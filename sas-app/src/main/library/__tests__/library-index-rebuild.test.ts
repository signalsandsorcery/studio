/**
 * S-483 (doc 12 §2.5; 09 §7 item 5): the library index is rebuildable from the packages. A rebuild gives the same
 * rows as the live index (written at open and on each commit), and a rebuild over the live index changes nothing.
 * Scratch folders only; no real user data.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { COMMIT_JOURNAL, LibraryIndex, readPackageSummary, scanForPackages } from '../library-index';

let scratch: string;
const open: LibraryIndex[] = [];

function index(name: string): LibraryIndex {
  const i = new LibraryIndex(path.join(scratch, name));
  open.push(i);
  return i;
}

function sha(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

function manifestFor(project: Buffer, savedAt: string, generation: number): Record<string, unknown> {
  return {
    schema: 'sas-project/1',
    formatVersion: 6,
    generation,
    savedAt,
    appVersion: '',
    coreVersion: 'test',
    files: { 'project.json': { sha256: sha(project), size: project.length } },
    logs: {},
    audio: {},
  };
}

function writePackage(dir: string, doc: Record<string, unknown>, savedAt: string, generation = 2): void {
  fs.mkdirSync(dir, { recursive: true });
  const project = Buffer.from(JSON.stringify(doc));
  fs.writeFileSync(path.join(dir, 'project.json'), project);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifestFor(project, savedAt, generation)));
}

beforeEach(() => {
  // Canonical: keys are realpaths (os.tmpdir() is under the /var -> /private/var symlink on macOS).
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 's483-lib-')));
});

afterEach(() => {
  for (const i of open.splice(0)) i.close();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('readPackageSummary', () => {
  it('reads id, name and tempo from the hash-listed project.json and savedAt from the manifest', () => {
    const p = path.join(scratch, 'A.sasproject');
    writePackage(p, { id: 'u-a', name: 'A', tempo: 128.5, meter: { num: 4, den: 4 } }, '2026-11-01T00:00:00Z');
    expect(readPackageSummary(p)).toEqual({
      ok: true,
      summary: { path: p, uuid: 'u-a', name: 'A', tempo: 128.5, savedAt: '2026-11-01T00:00:00Z', formatVersion: 6, generation: 2, projectSha: expect.any(String), fellBack: false },
    });
  });

  it('a commit torn after the rename: manifest.prev.json + the old project.json in the journal under its hash', () => {
    // The core's commit (crates/package/src/package.rs, JOURNAL = ".commit/prev"): the outgoing version of a replaced
    // file is hard-linked to `.commit/prev/<sha256>` BEFORE the new bytes are renamed in; the manifest is written last
    // and the old one becomes manifest.prev.json. A crash between the rename and the manifest leaves exactly this.
    const p = path.join(scratch, 'Torn.sasproject');
    writePackage(p, { id: 'u-t', name: 'Old', tempo: 90 }, '2026-11-01T00:00:00Z', 2);
    const oldBytes = fs.readFileSync(path.join(p, 'project.json'));
    fs.copyFileSync(path.join(p, 'manifest.json'), path.join(p, 'manifest.prev.json'));
    fs.mkdirSync(path.join(p, '.commit', 'prev'), { recursive: true });
    fs.linkSync(path.join(p, 'project.json'), path.join(p, '.commit', 'prev', sha(oldBytes)));
    const tmp = path.join(p, '.project.json.tmp');
    fs.writeFileSync(tmp, JSON.stringify({ id: 'u-t', name: 'New', tempo: 91 }));
    fs.renameSync(tmp, path.join(p, 'project.json'));
    // manifest.json still lists the OLD hash (the new manifest was never written), so it fails at the path and is
    // accepted from the journal; with manifest.json gone, manifest.prev.json does the same.
    expect(readPackageSummary(p)).toMatchObject({ ok: true, summary: { name: 'Old', tempo: 90, fellBack: false } });
    fs.rmSync(path.join(p, 'manifest.json'));
    expect(readPackageSummary(p)).toMatchObject({ ok: true, summary: { name: 'Old', tempo: 90, fellBack: true } });
    // The pre-fix lookup (`.commit/prev/project.json`) is not what the core writes: with only that, nothing verifies.
    fs.rmSync(path.join(p, '.commit', 'prev', sha(oldBytes)));
    fs.writeFileSync(path.join(p, '.commit', 'prev', 'project.json'), oldBytes);
    expect(readPackageSummary(p)).toMatchObject({ ok: false });
  });

  it('an unchanged project.json (the manifest lists the hash already read) is not read at all (S8)', () => {
    const p = path.join(scratch, 'Same.sasproject');
    writePackage(p, { id: 'u-s', name: 'Same', tempo: 100 }, 't1');
    const first = readPackageSummary(p);
    if (!first.ok) throw new Error('unreadable');
    fs.writeFileSync(path.join(p, 'project.json'), 'garbage that would not parse');
    const known = { projectSha: first.summary.projectSha, uuid: 'u-s', name: 'Same', tempo: 100 };
    expect(readPackageSummary(p, known)).toMatchObject({ ok: true, summary: { name: 'Same', tempo: 100 } });
    expect(readPackageSummary(p)).toMatchObject({ ok: false });
  });

  it('a newer schema major is not read; a missing folder is "missing"', () => {
    const p = path.join(scratch, 'Next.sasproject');
    writePackage(p, { id: 'u', name: 'n', tempo: 1 }, 'x');
    const m = JSON.parse(fs.readFileSync(path.join(p, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(p, 'manifest.json'), JSON.stringify({ ...m, schema: 'sas-project/2' }));
    expect(readPackageSummary(p)).toMatchObject({ ok: false, missing: false });
    expect(readPackageSummary(path.join(scratch, 'Gone.sasproject'))).toMatchObject({ ok: false, missing: true });
  });
});

describe('scanForPackages', () => {
  it('finds packages under nested folders, never descends into a package or a dot folder', () => {
    writePackage(path.join(scratch, 'root', 'A.sasproject'), { id: 'a', name: 'A', tempo: 1 }, 't');
    writePackage(path.join(scratch, 'root', 'sub', 'B.sasproject'), { id: 'b', name: 'B', tempo: 1 }, 't');
    writePackage(path.join(scratch, 'root', 'A.sasproject', 'Inner.sasproject'), { id: 'i', name: 'I', tempo: 1 }, 't');
    writePackage(path.join(scratch, 'root', '.hidden', 'H.sasproject'), { id: 'h', name: 'H', tempo: 1 }, 't');
    expect(scanForPackages(path.join(scratch, 'root'))).toEqual([
      path.join(scratch, 'root', 'A.sasproject'),
      path.join(scratch, 'root', 'sub', 'B.sasproject'),
    ]);
  });
});

describe('rebuild is identical to the live index (09 §7 item 5)', () => {
  it('S5: a root reached through a symlink lands on the same rows as the resolved path the core answers', () => {
    const real = path.join(scratch, 'real', 'Music');
    const link = path.join(scratch, 'Music-link');
    writePackage(path.join(real, 'A.sasproject'), { id: 'u-a', name: 'A', tempo: 120 }, '2026-11-01T00:00:00Z');
    fs.symlinkSync(real, link);
    const idx = index('sym.db');
    // The open writes the core's (resolved) path; the rebuild scans the symlinked root.
    idx.recordOpened(fs.realpathSync.native(path.join(real, 'A.sasproject')), { uuid: 'u-a', name: 'A', tempo: 120 }, 'x');
    const before = idx.dump();
    const r = idx.rebuild([link]);
    expect(r.duplicateUuids).toEqual([]);
    expect(idx.list()).toHaveLength(1);
    expect(idx.dump()).toBe(before);
    expect(idx.get(path.join(link, 'A.sasproject'))?.uuid).toBe('u-a');
  });

  it('a fresh rebuild equals the live index on every package-derived row; a rebuild over the live index changes nothing', () => {
    const root = path.join(scratch, 'Music', 'Signals and Sorcery');
    const elsewhere = path.join(scratch, 'Elsewhere', 'Far.sasproject');
    const a = path.join(root, 'A.sasproject');
    const b = path.join(root, 'Deep', 'B.sasproject');
    writePackage(a, { id: 'u-a', name: 'Alpha', tempo: 120 }, '2026-11-01T00:00:00Z');
    writePackage(b, { id: 'u-b', name: 'Beta', tempo: 87.25 }, '2026-11-02T00:00:00Z');
    writePackage(elsewhere, { id: 'u-f', name: 'Far', tempo: 140 }, '2026-11-03T00:00:00Z');

    // The live index, written as the session writes it: opens, then a commit (rename + tempo) refresh.
    const live = index('live.db');
    live.recordOpened(a, { uuid: 'u-a', name: 'Alpha', tempo: 120 }, '2026-11-04T09:00:00.000Z');
    live.recordOpened(b, { uuid: 'u-b', name: 'Beta', tempo: 87.25 }, '2026-11-04T09:05:00.000Z');
    live.recordOpened(elsewhere, { uuid: 'u-f', name: 'Far', tempo: 140 }, '2026-11-04T09:10:00.000Z');
    writePackage(a, { id: 'u-a', name: 'Alpha (mix)', tempo: 121 }, '2026-11-04T09:30:00Z', 3);
    expect(live.refreshFromPackage(a)).toBe(true);

    // Over the live index: byte-identical dump (last_opened kept, every other column re-derived).
    const before = live.dump();
    const over = live.rebuild([root]);
    expect(live.dump()).toBe(before);
    expect(over).toMatchObject({ scanned: 3, upserted: 3, removed: [], unreadable: [], duplicateUuids: [] });

    // From nothing (the index file lost): the same rows, minus the app-local last_opened.
    const fresh = index('fresh.db');
    fresh.rebuild([root, path.dirname(elsewhere)]);
    const strip = (dump: string): string =>
      dump
        .split('\n')
        .map((l) => {
          const row = JSON.parse(l) as unknown[];
          row[6] = null;
          return JSON.stringify(row);
        })
        .join('\n');
    expect(fresh.dump()).toBe(strip(before));
    expect(fresh.get(a)).toMatchObject({ name: 'Alpha (mix)', tempo: 121, updatedAt: '2026-11-04T09:30:00Z' });
  });

  it('a package gone from disk is removed; an unreadable one keeps its row and is reported', () => {
    const root = path.join(scratch, 'r');
    const a = path.join(root, 'A.sasproject');
    const b = path.join(root, 'B.sasproject');
    writePackage(a, { id: 'u-a', name: 'A', tempo: 1 }, 't1');
    writePackage(b, { id: 'u-b', name: 'B', tempo: 2 }, 't2');
    const idx = index('i.db');
    idx.rebuild([root]);
    fs.rmSync(a, { recursive: true });
    fs.writeFileSync(path.join(b, 'manifest.json'), 'not json');
    const r = idx.rebuild([root]);
    expect(r.removed).toEqual([a]);
    expect(r.unreadable).toEqual([{ path: b, error: expect.any(String) }]);
    expect(idx.list().map((x) => x.path)).toEqual([b]);
  });

  /** The newest save, `Song`, over an older one, `Old name`. */
  const twice = (dir: string): void => {
    writePackage(dir, { id: 'u', name: 'Old name', tempo: 90 }, 't1', 1);
    const [manifest, project] = ['manifest.json', 'project.json'].map((f) => fs.readFileSync(path.join(dir, f)));
    writePackage(dir, { id: 'u', name: 'Song', tempo: 120 }, 't2');
    fs.writeFileSync(path.join(dir, 'manifest.prev.json'), manifest);
    fs.mkdirSync(path.join(dir, COMMIT_JOURNAL), { recursive: true });
    fs.writeFileSync(path.join(dir, COMMIT_JOURNAL, sha(project)), project);
  };
  /** `name` is there, and the system does not give it out. */
  const refuse = (name: string, code: string): void => {
    const real = jest.requireActual<typeof fs>('fs');
    for (const how of ['readFileSync', 'statSync'] as const) {
      const was = real[how] as (...a: unknown[]) => unknown;
      jest.spyOn(real, how).mockImplementation(((file: unknown, ...rest: unknown[]) => {
        if (path.basename(String(file)) === name) throw Object.assign(new Error(`${code}: ${name}`), { code });
        return was(file, ...rest);
      }) as never);
    }
  };

  it.each([['manifest.json', 'EBUSY'], ['manifest.json', 'EIO'], ['A.sasproject', 'ETIMEDOUT'], ['A.sasproject', 'EACCES']])(
    '%s answers %s: the row keeps the newest name, time and last opening', (name, code) => {
      const root = path.join(scratch, 'r');
      const a = path.join(root, 'A.sasproject');
      twice(a);
      const idx = index('i.db');
      idx.recordOpened(a, { uuid: 'u', name: 'Song', tempo: 120 }, 'opened');
      const before = idx.dump();
      try {
        refuse(name, code);
        const r = idx.rebuild([root]);
        expect(r.removed).toEqual([]);
        expect(r.unreadable).toEqual([{ path: a, error: expect.stringContaining(code) }]);
      } finally {
        jest.restoreAllMocks();
      }
      expect(idx.dump()).toBe(before);
      expect(idx.get(a)).toMatchObject({ name: 'Song', tempo: 120, updatedAt: 't2', lastOpened: 'opened' });
      expect(idx.rebuild([root]).upserted).toBe(1);
    });

  it('a package seen for the first time while its newest save is held is listed by the save before', () => {
    const a = path.join(scratch, 'r', 'A.sasproject');
    twice(a);
    const idx = index('i.db');
    try {
      refuse('manifest.json', 'EBUSY');
      idx.rebuild([path.join(scratch, 'r')]);
    } finally {
      jest.restoreAllMocks();
    }
    expect(idx.get(a)).toMatchObject({ name: 'Old name' });
    idx.rebuild([path.join(scratch, 'r')]);
    expect(idx.get(a)).toMatchObject({ name: 'Song', updatedAt: 't2' });
  });

  it('re-read S-E: a package whose parent folder (an unmounted volume) is absent keeps its row', () => {
    const vol = path.join(scratch, 'Volumes', 'Studio');
    const p = path.join(vol, 'Projects', 'Live.sasproject');
    writePackage(p, { id: 'u-live', name: 'Live', tempo: 120 }, 't');
    const idx = index('vol.db');
    idx.recordOpened(p, { uuid: 'u-live', name: 'Live', tempo: 120 }, '2026-11-05T10:00:00.000Z');
    fs.renameSync(vol, path.join(scratch, 'Volumes', 'unmounted-elsewhere'));
    const r = idx.rebuild([]);
    expect(r.unavailable).toEqual([p]);
    expect(r.removed).toEqual([]);
    expect(idx.get(p)).toMatchObject({ uuid: 'u-live', lastOpened: '2026-11-05T10:00:00.000Z' });
  });

  it('two packages with the same uuid (a save-as copy left behind) are both kept and reported', () => {
    const root = path.join(scratch, 'r');
    writePackage(path.join(root, 'A.sasproject'), { id: 'same', name: 'A', tempo: 1 }, 't');
    writePackage(path.join(root, 'A copy.sasproject'), { id: 'same', name: 'A', tempo: 1 }, 't');
    const idx = index('d.db');
    expect(idx.rebuild([root]).duplicateUuids).toEqual(['same']);
    expect(idx.list()).toHaveLength(2);
  });

  it('list is newest first by the later of updated_at and last_opened; remove drops the row only', () => {
    const root = path.join(scratch, 'r');
    const a = path.join(root, 'A.sasproject');
    const b = path.join(root, 'B.sasproject');
    writePackage(a, { id: 'a', name: 'A', tempo: 1 }, '2026-11-01T00:00:00Z');
    writePackage(b, { id: 'b', name: 'B', tempo: 1 }, '2026-11-02T00:00:00Z');
    const idx = index('l.db');
    idx.rebuild([root]);
    expect(idx.list().map((x) => x.name)).toEqual(['B', 'A']);
    idx.recordOpened(a, { uuid: 'a', name: 'A', tempo: 1 }, '2026-11-03T00:00:00.000Z');
    expect(idx.list().map((x) => x.name)).toEqual(['A', 'B']);
    expect(idx.remove(a)).toBe(true);
    expect(fs.existsSync(path.join(a, 'manifest.json'))).toBe(true);
    expect(idx.list().map((x) => x.name)).toEqual(['B']);
  });

  it('refuses an index file written by a newer app', () => {
    const p = path.join(scratch, 'v.db');
    const first = new LibraryIndex(p);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Database = require('better-sqlite3') as typeof import('better-sqlite3');
    first.close();
    const raw = new Database(p);
    raw.pragma('user_version = 99');
    raw.close();
    expect(() => new LibraryIndex(p)).toThrow(/newer/);
  });
});
