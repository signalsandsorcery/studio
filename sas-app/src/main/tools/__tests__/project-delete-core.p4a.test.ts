/**
 * @jest-environment node
 *
 * P4a (S-871). Steve, verbatim: D-681 "Remove from list only (Recommended)". `project_delete` of a project made with
 * the new engine removes its library-index row and nothing else: the package folder is byte-identical afterwards,
 * and no file-removal API (fs rm/unlink/rmdir, the macOS Trash) is reachable from the core delete path (D-452: a
 * ported album song must never be lost to a delete).
 *
 * Scratch only: the package and the library index live in a fresh tmp folder; no real user data, no engine.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockTrashItem = jest.fn(async () => undefined);
jest.mock('electron', () => ({ shell: { trashItem: mockTrashItem }, app: { getPath: () => '/nonexistent-test-userdata' } }));
const mockRemoveBinding = jest.fn(() => true);
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), removeProjectBinding: mockRemoveBinding },
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { LibraryIndex } from '../../library/library-index';
import { setCoreProjectSessionDeps, _resetCoreProjectSessionForTests, type CoreProjectSessionDeps } from '../../services/core-project-session';
import { setCurrentCoreProject, type CoreProjectState } from '../../services/core-project-state';
import { coreProjectId } from '../../../shared/types/project-ref';
import { project_delete } from '../project-document-tools';
import { classifyToolForCore } from '../tool-core-classification';

let scratch: string;
let lib: LibraryIndex;

function writePackage(dir: string, uuid: string, name: string): void {
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  const project = JSON.stringify({ id: uuid, name, tempo: 120 });
  fs.writeFileSync(path.join(dir, 'project.json'), project);
  fs.writeFileSync(path.join(dir, 'logs', 'intents.jsonl'), '{"seq":1}\n');
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      schema: 'sas-project/1',
      formatVersion: 1,
      generation: 1,
      lastSeq: 1,
      committedAt: '2026-11-24T10:00:00Z',
      coreVersion: 'test',
      files: { 'project.json': { sha256: createHash('sha256').update(project).digest('hex'), size: project.length } },
      logs: {},
      audio: {},
    })
  );
}

/** Every file under `dir` (relative path → sha256 of its bytes), plus every folder, and the folder's mtime. */
function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p);
      if (e.isDirectory()) {
        out[`${rel}/`] = 'dir';
        walk(p);
      } else out[rel] = createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

function coreState(pkg: string): CoreProjectState {
  return {
    id: coreProjectId(pkg),
    path: pkg,
    uuid: 'u-open',
    name: 'Open',
    tempo: 120,
    mode: 'readWrite',
    readOnly: false,
    readOnlyWhy: null,
    seq: 1,
    committed: { generation: 1, lastSeq: 1 },
    notices: [],
    openedAt: 0,
  } as CoreProjectState;
}

const REMOVERS = ['rmSync', 'rm', 'unlinkSync', 'unlink', 'rmdirSync', 'rmdir', 'renameSync', 'rename'] as const;

beforeEach(() => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sas-p4a-delete-')));
  lib = new LibraryIndex(path.join(scratch, 'library.db'));
  setCoreProjectSessionDeps({ library: () => lib, now: () => new Date('2026-11-24T12:00:00.000Z') } as unknown as CoreProjectSessionDeps);
  jest.clearAllMocks();
});

afterEach(() => {
  jest.restoreAllMocks();
  setCurrentCoreProject(null);
  _resetCoreProjectSessionForTests();
  lib.close(); // Windows does not delete an open file
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('P4a: project_delete of a new-engine project (D-681: remove from list only)', () => {
  it('runs as-is on a core project (lifecycle), so a core project can be removed while another is open', () => {
    expect(classifyToolForCore('project_delete')).toEqual({ core: 'native', route: 'as-is', why: 'lifecycle' });
  });

  it('removes the library row; the package folder is byte-identical and no remove / trash API is called', async () => {
    const pkg = path.join(scratch, 'Songs', 'Keep Me.sasproject');
    writePackage(pkg, 'u-keep', 'Keep Me');
    lib.recordOpened(pkg, { uuid: 'u-keep', name: 'Keep Me', tempo: 120 }, '2026-11-24T10:00:00.000Z');
    expect(lib.get(pkg)).not.toBeNull();
    const before = fingerprint(pkg);
    const mtime = fs.statSync(pkg).mtimeMs;

    // The CommonJS module object itself (every `import * as fs` in the app reads through to it).
    const nodeFs = jest.requireActual<typeof import('fs')>('fs');
    const spies = [
      ...REMOVERS.map((m) => jest.spyOn(nodeFs, m as never)),
      ...(['rm', 'unlink', 'rmdir', 'rename'] as const).map((m) => jest.spyOn(nodeFs.promises, m as never)),
    ];
    const r = await project_delete.handler({ projectId: coreProjectId(pkg) });

    expect(r.success).toBe(true);
    expect(r.changes).toMatchObject({ kind: 'core', path: pkg, folderTouched: false });
    expect(r.events?.[0]).toMatchObject({ type: 'project:deleted', payload: { projectId: coreProjectId(pkg) } });
    expect(lib.get(pkg)).toBeNull();
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(mockTrashItem).not.toHaveBeenCalled();
    expect(mockRemoveBinding).not.toHaveBeenCalled();
    expect(fingerprint(pkg)).toEqual(before);
    expect(fs.statSync(pkg).mtimeMs).toBe(mtime);
  });

  it('#683: the open project comes off the list and stays open; its folder is byte-identical', async () => {
    const pkg = path.join(scratch, 'Open.sasproject');
    writePackage(pkg, 'u-open', 'Open');
    lib.recordOpened(pkg, { uuid: 'u-open', name: 'Open', tempo: 120 }, '2026-11-24T10:00:00.000Z');
    const open = coreState(pkg);
    setCurrentCoreProject(open);
    const before = fingerprint(pkg);
    const r = await project_delete.handler({ projectId: coreProjectId(pkg) });
    expect(r).toMatchObject({ success: true, changes: { kind: 'core', path: pkg, folderTouched: false, stillOpen: true } });
    expect(r.message).toContain('still open');
    expect(lib.get(pkg)).toBeNull();
    // Nothing was closed: the same project is the open one.
    const { getCurrentCoreProject } = await import('../../services/core-project-state');
    expect(getCurrentCoreProject()).toBe(open);
    expect(fingerprint(pkg)).toEqual(before);
    // The same folder by another spelling (a trailing slash) is the open project too.
    lib.recordOpened(pkg, { uuid: 'u-open', name: 'Open', tempo: 120 }, '2026-11-24T10:00:00.000Z');
    expect(await project_delete.handler({ projectId: coreProjectId(`${pkg}/`) })).toMatchObject({ success: true, changes: { stillOpen: true } });
    // Another project, while this one is open, is not marked open.
    const other = path.join(scratch, 'Other.sasproject');
    writePackage(other, 'u-other', 'Other');
    lib.recordOpened(other, { uuid: 'u-other', name: 'Other', tempo: 120 }, '2026-11-24T10:00:00.000Z');
    expect(await project_delete.handler({ projectId: coreProjectId(other) })).toMatchObject({ success: true, changes: { stillOpen: false } });
  });

  it('#683: every project_delete is approval-gated, the open project like any other', () => {
    expect(project_delete.irreversible).toBe(true);
    expect(project_delete.irreversibleWhen).toBeUndefined();
  });

  it('#683: through the registry, removing the open project asks for approval and, approved, removes it from the list', async () => {
    const approval = await import('../../services/approval-gate');
    const ask = jest.spyOn(approval, 'requireToolApproval').mockResolvedValue({ approved: true } as never);
    const { ToolRegistry } = await import('../../services/tool-registry');
    const reg = ToolRegistry.getInstance();
    reg.clear();
    reg.register(project_delete);
    const open = path.join(scratch, 'Open.sasproject');
    writePackage(open, 'u-open', 'Open');
    lib.recordOpened(open, { uuid: 'u-open', name: 'Open', tempo: 120 }, '2026-11-24T10:00:00.000Z');
    setCurrentCoreProject(coreState(open));
    const r = await reg.execute('project_delete', { projectId: coreProjectId(open) }, { provenance: 'agent' });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ success: true, changes: { stillOpen: true } });
    expect(lib.get(open)).toBeNull();
    ask.mockRestore();
    reg.clear();
  });

  it('a legacy id is refused while a new-engine project is open, and when the legacy DB is retired: the DB is never changed', async () => {
    const open = path.join(scratch, 'Open.sasproject');
    writePackage(open, 'u-open', 'Open');
    setCurrentCoreProject(coreState(open));
    const a = await project_delete.handler({ projectId: 'legacy-uuid-1' });
    expect(a).toMatchObject({ success: false, error: 'legacy_project_not_deletable' });
    setCurrentCoreProject(null);
    const b = await project_delete.handler({ projectId: 'legacy-uuid-1' });
    expect(b).toMatchObject({ success: false, error: 'legacy_project_not_deletable' });
    expect(mockRemoveBinding).not.toHaveBeenCalled();
  });

  it('no file-removal API is reachable from the core delete path (source guard)', () => {
    const src = (rel: string): string => fs.readFileSync(path.join(__dirname, rel), 'utf8');
    const body = (text: string, start: string): string => {
      const i = text.indexOf(start);
      expect(i).toBeGreaterThanOrEqual(0);
      const j = text.indexOf('\n}\n', i);
      return text.slice(i, j);
    };
    const tool = body(src('../project-document-tools.ts'), 'async function deleteCoreProjectFromList(');
    const session = body(src('../../services/core-project-session.ts'), 'export function removeCoreProjectFromList(');
    const libText = src('../../library/library-index.ts');
    const method = (start: string): string => {
      const i = libText.indexOf(start);
      expect(i).toBeGreaterThanOrEqual(0);
      return libText.slice(i, libText.indexOf('\n  }\n', i));
    };
    const libRemove = method('  remove(packagePath: string): boolean {');
    const libRemember = method('  removeAndRemember(packagePath: string, removedAtIso: string): boolean {');
    expect(libRemove).toMatch(/DELETE FROM projects WHERE path = \?/);
    expect(libRemember).toMatch(/DELETE FROM projects WHERE path = \?/);
    expect(libRemember).toMatch(/INSERT INTO removed_paths/);
    const FORBIDDEN = /\b(rmSync|rmdirSync|unlinkSync|renameSync|trashItem|moveToTrash)\b|\bfs\.(rm|rmdir|unlink|rename)\b|\.promises\.(rm|rmdir|unlink|rename)\b|shell\./;
    for (const code of [tool, session, libRemove, libRemember]) expect(code).not.toMatch(FORBIDDEN);
    // the tool's core path calls exactly the list removal, which remembers it (D-691)
    expect(tool).toMatch(/removeCoreProjectFromList\(ref\.path\)/);
    expect(session).toMatch(/d\.library\(\)\.removeAndRemember\(packagePath, d\.now\(\)\.toISOString\(\)\)/);
  });

  describe('D-691 "Remember removals (Recommended)" (#139 M2): a removal survives the library rebuild', () => {
    it('delete -> rebuild of the default folder: still gone; open the folder again -> listed again; the folder byte-identical throughout', async () => {
      const songs = path.join(scratch, 'Songs');
      const pkg = path.join(songs, 'Keep Me.sasproject');
      const other = path.join(songs, 'Other.sasproject');
      writePackage(pkg, 'u-keep', 'Keep Me');
      writePackage(other, 'u-other', 'Other');
      lib.rebuild([songs]);
      expect(lib.get(pkg)).not.toBeNull();
      const before = fingerprint(pkg);
      const mtime = fs.statSync(pkg).mtimeMs;

      const r = await project_delete.handler({ projectId: coreProjectId(pkg) });
      expect(r.success).toBe(true);
      expect(lib.get(pkg)).toBeNull();
      expect(lib.isRemembered(pkg)).toBe(true);

      // the next run's rebuild of the default projects folder (listCoreAwareProjects) skips it, twice over
      for (let i = 0; i < 2; i++) {
        const report = lib.rebuild([songs]);
        expect(report.skippedRemoved).toEqual([pkg]);
        expect(lib.get(pkg)).toBeNull();
        expect(lib.get(other)).not.toBeNull();
      }
      expect(lib.list().map((row) => row.path)).toEqual([other]);
      expect(fingerprint(pkg)).toEqual(before);

      // opening the folder again (the open's library write) brings it back, and a rebuild keeps it
      lib.recordOpened(pkg, { uuid: 'u-keep', name: 'Keep Me', tempo: 120 }, '2026-11-24T13:00:00.000Z');
      expect(lib.isRemembered(pkg)).toBe(false);
      expect(lib.get(pkg)).toMatchObject({ uuid: 'u-keep', name: 'Keep Me' });
      expect(lib.rebuild([songs]).skippedRemoved).toEqual([]);
      expect(lib.get(pkg)).not.toBeNull();

      expect(fingerprint(pkg)).toEqual(before);
      expect(fs.statSync(pkg).mtimeMs).toBe(mtime);
    });

    it('the record is keyed by the canonical path (a symlinked root lands on the same key) and survives reopening the index', async () => {
      const real = path.join(scratch, 'Real');
      const link = path.join(scratch, 'Link');
      const pkg = path.join(real, 'Song.sasproject');
      writePackage(pkg, 'u-song', 'Song');
      fs.symlinkSync(real, link);
      lib.rebuild([link]);
      expect(lib.get(pkg)).not.toBeNull();
      expect((await project_delete.handler({ projectId: coreProjectId(path.join(link, 'Song.sasproject')) })).success).toBe(true);
      expect(lib.rememberedRemovals()).toEqual([pkg]);
      lib.close();
      lib = new LibraryIndex(path.join(scratch, 'library.db'));
      expect(lib.rebuild([link]).skippedRemoved).toEqual([pkg]);
      expect(lib.get(pkg)).toBeNull();
    });

    it('a remembered package whose folder is gone (its parent there) is forgotten at the rebuild', async () => {
      const songs = path.join(scratch, 'Songs');
      const pkg = path.join(songs, 'Gone.sasproject');
      writePackage(pkg, 'u-gone', 'Gone');
      lib.rebuild([songs]);
      expect((await project_delete.handler({ projectId: coreProjectId(pkg) })).success).toBe(true);
      // the test removes its own scratch package (not the app): nothing of the app's delete path is involved
      fs.rmSync(pkg, { recursive: true, force: true });
      lib.rebuild([songs]);
      expect(lib.rememberedRemovals()).toEqual([]);
    });
  });
});
