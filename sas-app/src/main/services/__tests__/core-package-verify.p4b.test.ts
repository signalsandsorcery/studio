/**
 * @jest-environment node
 *
 * S-871 P4b: the `.sasproject` verifier (core-package-verify.ts) over GENERATED packages in a jest tmp dir, built to
 * the core's layout (sas-engine-core `l2-package` `crates/package/src/manifest.rs`; ADR 0002 "Open, verify, heal").
 * No real project is read. Pins: every listed file, blob and log is hashed; a damaged blob is found even at its listed
 * size; the journal copy of a replaced named file is accepted; traversal and symlinks are refused, never read; the
 * previous manifest decides `opensAt`; and the walk never writes (tree snapshot, a read-only package, open flags).
 * Mac A AMEND (MED-1): containment is checked on disk, not on the path string: a symlinked `audio/`, `.commit/` or
 * deeper folder is refused and the file behind it never opened; every open is O_RDONLY | O_NOFOLLOW; a listed `.lock`
 * is refused. Decoys live in the jest tmp dir only.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

import { PACKAGE_JOURNAL, PACKAGE_LOCK, PACKAGE_OPEN_FLAGS, PACKAGE_SCHEMA, packageMember, verifySasprojectPackage } from '../core-package-verify';
import { COMMIT_JOURNAL, SUPPORTED_PACKAGE_SCHEMA } from '../../library/library-index';

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

interface Fixture {
  root: string;
  pkg: string;
  /** Listed content by path. */
  files: Record<string, Buffer>;
  logLine: Buffer;
}

const PROJECT = Buffer.from(JSON.stringify({ schema: 'sas-project/1', id: 'p-1', name: 'Fixture', tempo: 120 }));
const AUDIO = Buffer.from('RIFF....fake-wav-bytes-0123456789');
const STATE = Buffer.from('plugin-state-bytes');
const DATA = Buffer.from('{"v":1,"samples":[]}');

function writeManifest(pkg: string, name: string, files: Record<string, Buffer>, logs: Record<string, { bytes: Buffer }>, extra: Record<string, unknown> = {}): void {
  const m = {
    schema: 'sas-project/1',
    formatVersion: 12,
    generation: 4,
    savedAt: '2026-11-24T00:00:00Z',
    appVersion: '9.9.9-test',
    coreVersion: '0.0.0-test',
    files: Object.fromEntries(Object.entries(files).map(([rel, b]) => [rel, { sha256: sha(b), size: b.length }])),
    logs: Object.fromEntries(Object.entries(logs).map(([rel, l]) => [rel, { firstSeq: 1, lastSeq: 3, size: l.bytes.length, sha256: sha(l.bytes) }])),
    audio: { [sha(AUDIO)]: { mode: 'embedded', ext: 'wav' } },
    ...extra,
  };
  fs.writeFileSync(path.join(pkg, name), JSON.stringify(m, null, 2));
}

/** A package: project.json, an audio blob, a plugin-state blob, a data blob, a log with an uncommitted tail. */
function makePackage(root: string): Fixture {
  const pkg = path.join(root, 'Fixture.sasproject');
  const files: Record<string, Buffer> = {
    'project.json': PROJECT,
    [`audio/${sha(AUDIO)}.wav`]: AUDIO,
    [`plugin-state/${sha(STATE)}.bin`]: STATE,
    [`data/${sha(DATA)}.json`]: DATA,
  };
  for (const [rel, b] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(pkg, rel)), { recursive: true });
    fs.writeFileSync(path.join(pkg, rel), b);
  }
  const logLine = Buffer.from('{"seq":1}\n{"seq":2}\n{"seq":3}\n');
  // The committed prefix, then an uncommitted tail line (never a failure).
  fs.writeFileSync(path.join(pkg, 'intents.jsonl'), Buffer.concat([logLine, Buffer.from('{"seq":4}\n')]));
  writeManifest(pkg, 'manifest.json', files, { 'intents.jsonl': { bytes: logLine } });
  writeManifest(pkg, 'manifest.prev.json', files, { 'intents.jsonl': { bytes: logLine } }, { generation: 3 });
  fs.writeFileSync(path.join(pkg, '.lock'), '');
  return { root, pkg, files, logLine };
}

/** Every entry under `dir`: type, mode, size, mtime and content hash (a write of any kind changes it). */
function snapshotTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = fs.lstatSync(p);
      const rel = path.relative(dir, p);
      if (st.isDirectory()) {
        out.push(`d ${rel} ${st.mode} ${st.mtimeMs}`);
        walk(p);
      } else if (st.isSymbolicLink()) {
        out.push(`l ${rel} ${fs.readlinkSync(p)}`);
      } else {
        out.push(`f ${rel} ${st.mode} ${st.size} ${st.mtimeMs} ${sha(fs.readFileSync(p))}`);
      }
    }
  };
  walk(dir);
  return out;
}

let root: string;
let fx: Fixture;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'p4b-verify-')));
  fx = makePackage(root);
});

afterEach(() => {
  // Restore write bits a read-only case removed, then remove the jest scratch dir (it is ours: under os.tmpdir()).
  const unlock = (d: string): void => {
    try {
      fs.chmodSync(d, 0o755);
      for (const n of fs.readdirSync(d)) {
        const p = path.join(d, n);
        const st = fs.lstatSync(p);
        if (st.isDirectory()) unlock(p);
        else if (!st.isSymbolicLink()) fs.chmodSync(p, 0o644);
      }
    } catch {
      /* already gone */
    }
  };
  unlock(root);
  expect(root.startsWith(fs.realpathSync(os.tmpdir()))).toBe(true);
  fs.rmSync(root, { recursive: true, force: true });
  jest.restoreAllMocks();
});

/** Record every path given to fs.promises.open and fs.promises.readFile (the only ways the verifier reads bytes). */
function spyOpens(): { opened: string[]; flags: Array<string | number | undefined> } {
  const opened: string[] = [];
  const flags: Array<string | number | undefined> = [];
  const realOpen = fs.promises.open.bind(fs.promises);
  jest.spyOn(fs.promises, 'open').mockImplementation(((p: fs.PathLike, f?: string | number, mode?: fs.Mode) => {
    opened.push(String(p));
    flags.push(f);
    return realOpen(p, f, mode);
  }) as typeof fs.promises.open);
  const realRead = fs.promises.readFile.bind(fs.promises);
  jest.spyOn(fs.promises, 'readFile').mockImplementation(((p: fs.PathLike, o?: { flag?: string | number }) => {
    opened.push(String(p));
    flags.push(o?.flag);
    return realRead(p, o);
  }) as unknown as typeof fs.promises.readFile);
  return { opened, flags };
}

/** The literal flag pair (not the module's constant, so a mutant of the constant is seen). */
const NOFOLLOW_RO = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;

async function report(p: string = fx.pkg) {
  const r = await verifySasprojectPackage(p);
  if (!r.ok) throw new Error(`verify refused: ${r.message}`);
  return r.report;
}

describe('the core layout constants', () => {
  it('match the library index reader (one schema, one journal)', () => {
    expect(PACKAGE_SCHEMA).toBe(SUPPORTED_PACKAGE_SCHEMA);
    expect(PACKAGE_JOURNAL).toBe(COMMIT_JOURNAL);
  });
});

describe('a clean package', () => {
  it('is intact: every named file, blob and the log prefix verified; the uncommitted tail is no failure', async () => {
    const v = await report();
    expect(v).toMatchObject({
      ok: true,
      structureOk: true,
      filesChecked: 5,
      blobsChecked: 3,
      logsChecked: 1,
      corruptFiles: [],
      missingFiles: [],
      refusedPaths: [],
      manifest: 'manifest.json',
      opensAt: 'current',
      generation: 4,
      formatVersion: 12,
      externalAudio: [],
      changedDuringVerify: false,
    });
    expect(v.builtWith).toBe('app 9.9.9-test · core 0.0.0-test · saved 2026-11-24');
  });

  it('accepts a replaced named file from the commit journal (.commit/prev/<sha>)', async () => {
    fs.mkdirSync(path.join(fx.pkg, '.commit', 'prev'), { recursive: true });
    fs.writeFileSync(path.join(fx.pkg, '.commit', 'prev', sha(PROJECT)), PROJECT);
    fs.writeFileSync(path.join(fx.pkg, 'project.json'), Buffer.from('{"newer":"uncommitted"}'));
    expect((await report()).ok).toBe(true);
  });

  it('lists external audio (bytes outside the package)', async () => {
    const files = fx.files;
    writeManifest(fx.pkg, 'manifest.json', files, { 'intents.jsonl': { bytes: fx.logLine } }, { audio: { [sha(AUDIO)]: { mode: 'external', ext: 'wav' } } });
    expect((await report()).externalAudio).toEqual([`audio/${sha(AUDIO)}.wav`]);
  });
});

describe('damage', () => {
  it('finds a blob whose bytes changed at its listed size (the core checks blobs by size only at open)', async () => {
    const rel = `audio/${sha(AUDIO)}.wav`;
    const bad = Buffer.from(AUDIO);
    bad[5] = (bad[5] as number) ^ 0xff;
    fs.writeFileSync(path.join(fx.pkg, rel), bad);
    const v = await report();
    expect(v.ok).toBe(false);
    expect(v.structureOk).toBe(true);
    expect(v.corruptFiles).toEqual([rel]);
    expect(v.problems).toEqual([{ path: rel, kind: 'corrupt', detail: 'its sha256 does not match the manifest' }]);
  });

  it('finds a truncated blob and a missing blob', async () => {
    const audio = `audio/${sha(AUDIO)}.wav`;
    const state = `plugin-state/${sha(STATE)}.bin`;
    fs.writeFileSync(path.join(fx.pkg, audio), AUDIO.subarray(0, 4));
    fs.unlinkSync(path.join(fx.pkg, state));
    const v = await report();
    expect(v.corruptFiles).toEqual([audio]);
    expect(v.missingFiles).toEqual([state]);
    expect(v.problems.find((p) => p.path === audio)?.detail).toBe(`is 4 bytes, the manifest lists ${AUDIO.length}`);
  });

  it('a damaged project.json is a structure failure; the previous save does not help when it lists the same bytes', async () => {
    fs.writeFileSync(path.join(fx.pkg, 'project.json'), Buffer.from('{"torn'));
    const v = await report();
    expect(v).toMatchObject({ ok: false, structureOk: false, corruptFiles: ['project.json'], opensAt: 'recovery' });
  });

  it('a log shorter than its committed prefix, or with a changed prefix, is corrupt', async () => {
    fs.writeFileSync(path.join(fx.pkg, 'intents.jsonl'), fx.logLine.subarray(0, 5));
    expect((await report()).corruptFiles).toEqual(['intents.jsonl']);
    const changed = Buffer.from(fx.logLine);
    changed[2] = 0x58;
    fs.writeFileSync(path.join(fx.pkg, 'intents.jsonl'), changed);
    const v = await report();
    expect(v.corruptFiles).toEqual(['intents.jsonl']);
    expect(v.problems[0]?.detail).toBe('its committed bytes do not match the manifest');
  });

  it('a log found only in the journal (log-<sha>) verifies', async () => {
    fs.mkdirSync(path.join(fx.pkg, '.commit', 'prev'), { recursive: true });
    fs.renameSync(path.join(fx.pkg, 'intents.jsonl'), path.join(fx.pkg, '.commit', 'prev', `log-${sha(fx.logLine)}`));
    expect((await report()).ok).toBe(true);
  });

  it('manifest.json damaged: the report is the previous save, opensAt previous, not ok', async () => {
    fs.writeFileSync(path.join(fx.pkg, 'manifest.json'), '{"schema": "sas-pro');
    const v = await report();
    expect(v).toMatchObject({ ok: false, manifest: 'manifest.prev.json', opensAt: 'previous', generation: 3, structureOk: true });
  });

  it('a latest save that does not verify but a previous one that does: opensAt previous', async () => {
    const extra = Buffer.from('new-blob');
    writeManifest(fx.pkg, 'manifest.json', { ...fx.files, [`data/${sha(extra)}.json`]: extra }, { 'intents.jsonl': { bytes: fx.logLine } });
    const v = await report();
    expect(v).toMatchObject({ ok: false, manifest: 'manifest.json', opensAt: 'previous', missingFiles: [`data/${sha(extra)}.json`] });
  });

  it('no readable manifest at all is not a package; a missing folder is not found', async () => {
    fs.unlinkSync(path.join(fx.pkg, 'manifest.json'));
    fs.unlinkSync(path.join(fx.pkg, 'manifest.prev.json'));
    expect(await verifySasprojectPackage(fx.pkg)).toMatchObject({ ok: false, error: 'not_a_package' });
    expect(await verifySasprojectPackage(path.join(root, 'Nope.sasproject'))).toMatchObject({ ok: false, error: 'not_found' });
  });

  it('another schema is not read as a package', async () => {
    for (const n of ['manifest.json', 'manifest.prev.json']) {
      const m = JSON.parse(fs.readFileSync(path.join(fx.pkg, n), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(path.join(fx.pkg, n), JSON.stringify({ ...m, schema: 'sas-project/2' }));
    }
    expect(await verifySasprojectPackage(fx.pkg)).toMatchObject({ ok: false, error: 'not_a_package' });
  });
});

describe('refusals (never read)', () => {
  it('a listed path that climbs out of the package, or is absolute, is refused and its target never opened', async () => {
    const outside = Buffer.from('outside-bytes');
    fs.writeFileSync(path.join(root, 'outside.txt'), outside);
    const opened: string[] = [];
    const realOpen = fs.promises.open.bind(fs.promises);
    jest.spyOn(fs.promises, 'open').mockImplementation(((p: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
      opened.push(String(p));
      return realOpen(p, flags, mode);
    }) as typeof fs.promises.open);
    const files = { ...fx.files, '../outside.txt': outside, [path.join(root, 'outside.txt')]: outside, 'audio/../../outside.txt': outside };
    writeManifest(fx.pkg, 'manifest.json', files, { 'intents.jsonl': { bytes: fx.logLine } });
    const v = await report();
    expect(v.ok).toBe(false);
    expect(v.refusedPaths.sort()).toEqual(['../outside.txt', path.join(root, 'outside.txt'), 'audio/../../outside.txt'].sort());
    expect(opened.some((p) => p.endsWith('outside.txt'))).toBe(false);
  });

  it('a listed file that is a symlink is refused, never followed', async () => {
    const rel = `audio/${sha(AUDIO)}.wav`;
    fs.writeFileSync(path.join(root, 'real.wav'), AUDIO);
    fs.unlinkSync(path.join(fx.pkg, rel));
    fs.symlinkSync(path.join(root, 'real.wav'), path.join(fx.pkg, rel));
    const v = await report();
    expect(v.refusedPaths).toEqual([rel]);
    expect(v.ok).toBe(false);
  });

  it('a symlinked audio/ folder is refused and the file behind it never opened, even with the outside hash listed', async () => {
    // Mac A's reproduction: audio/ -> an outside folder holding a file whose hash the manifest lists.
    const rel = `audio/${sha(AUDIO)}.wav`;
    const decoy = path.join(root, 'decoy-audio');
    fs.renameSync(path.join(fx.pkg, 'audio'), decoy);
    fs.symlinkSync(decoy, path.join(fx.pkg, 'audio'));
    const { opened } = spyOpens();
    const v = await report();
    expect(v.ok).toBe(false);
    expect(v.refusedPaths).toEqual([rel]);
    expect(v.problems.find((p) => p.path === rel)?.detail).toMatch(/audio\/ is a symlink/u);
    expect(opened.filter((p) => p.includes(`${path.sep}audio${path.sep}`) || p.startsWith(decoy))).toEqual([]);
  });

  it('a symlinked .commit/ is refused: a named file and a log found only through it are never read', async () => {
    const decoy = path.join(root, 'decoy-commit');
    fs.mkdirSync(path.join(decoy, 'prev'), { recursive: true });
    fs.renameSync(path.join(fx.pkg, 'project.json'), path.join(decoy, 'prev', sha(PROJECT)));
    fs.renameSync(path.join(fx.pkg, 'intents.jsonl'), path.join(decoy, 'prev', `log-${sha(fx.logLine)}`));
    // Unreadable as well: an open through the link would fail differently (missing, not refused).
    for (const n of fs.readdirSync(path.join(decoy, 'prev'))) fs.chmodSync(path.join(decoy, 'prev', n), 0o000);
    fs.symlinkSync(decoy, path.join(fx.pkg, '.commit'));
    const { opened } = spyOpens();
    const v = await report();
    expect(v.ok).toBe(false);
    expect(v.structureOk).toBe(false);
    expect(v.refusedPaths.sort()).toEqual(['intents.jsonl', 'project.json']);
    expect(v.opensAt).toBe('recovery');
    expect(opened.filter((p) => p.includes(`${path.sep}.commit${path.sep}`) || p.startsWith(decoy))).toEqual([]);
  });

  it('a symlinked folder deeper in the package is refused, never read', async () => {
    const deep = Buffer.from('deep-data-blob');
    const rel = `data/sub/${sha(deep)}.json`;
    const decoy = path.join(root, 'decoy-sub');
    fs.mkdirSync(decoy);
    fs.writeFileSync(path.join(decoy, `${sha(deep)}.json`), deep);
    fs.symlinkSync(decoy, path.join(fx.pkg, 'data', 'sub'));
    writeManifest(fx.pkg, 'manifest.json', { ...fx.files, [rel]: deep }, { 'intents.jsonl': { bytes: fx.logLine } });
    const { opened } = spyOpens();
    const v = await report();
    expect(v.ok).toBe(false);
    expect(v.refusedPaths).toEqual([rel]);
    expect(opened.filter((p) => p.includes(`${path.sep}sub${path.sep}`) || p.startsWith(decoy))).toEqual([]);
  });

  it('audio/ swapped for a symlink after the folder walk is refused by the realpath check, the outside file never opened', async () => {
    const rel = `audio/${sha(AUDIO)}.wav`;
    const dir = path.join(fx.pkg, 'audio');
    const decoy = path.join(root, 'decoy-race');
    const realLstat = fs.promises.lstat.bind(fs.promises);
    jest.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike) => {
      const st = await realLstat(p);
      if (String(p) === dir && !fs.existsSync(decoy)) {
        fs.renameSync(dir, decoy);
        fs.symlinkSync(decoy, dir);
      }
      return st;
    }) as typeof fs.promises.lstat);
    const { opened } = spyOpens();
    const v = await report();
    expect(v.ok).toBe(false);
    expect(v.refusedPaths).toEqual([rel]);
    expect(v.problems.find((p) => p.path === rel)?.detail).toMatch(/resolves outside the package/u);
    expect(opened.filter((p) => p.includes(`${path.sep}audio${path.sep}`) || p.startsWith(decoy))).toEqual([]);
  });

  it('a file swapped for a symlink after its lstat is refused by O_NOFOLLOW (the outside file is not opened)', async () => {
    const rel = `audio/${sha(AUDIO)}.wav`;
    const target = path.join(fx.pkg, rel);
    const decoy = path.join(root, 'decoy.wav');
    fs.writeFileSync(decoy, AUDIO);
    fs.chmodSync(decoy, 0o000); // followed, the open would fail EACCES (missing), not ELOOP (refused)
    const realLstat = fs.promises.lstat.bind(fs.promises);
    jest.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike) => {
      const st = await realLstat(p);
      if (String(p) === target) {
        fs.unlinkSync(target);
        fs.symlinkSync(decoy, target);
      }
      return st;
    }) as typeof fs.promises.lstat);
    const v = await report();
    expect(v.ok).toBe(false);
    expect(v.refusedPaths).toEqual([rel]);
    expect(v.missingFiles).toEqual([]);
  });

  it('a file replaced by another between its lstat and its open is refused (device + inode), never hashed', async () => {
    const rel = `audio/${sha(AUDIO)}.wav`;
    const target = path.join(fx.pkg, rel);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    jest.spyOn(fs.promises, 'lstat').mockImplementation((async (p: fs.PathLike) => {
      const st = await realLstat(p);
      if (String(p) === target) {
        fs.writeFileSync(`${target}.new`, AUDIO);
        fs.renameSync(`${target}.new`, target);
      }
      return st;
    }) as typeof fs.promises.lstat);
    const v = await report();
    expect(v.ok).toBe(false);
    expect(v.problems.find((p) => p.path === rel)).toMatchObject({ kind: 'refused', detail: expect.stringMatching(/changed while/u) });
  });

  it('a listed .lock is refused and never opened', async () => {
    expect(PACKAGE_LOCK).toBe('.lock');
    writeManifest(fx.pkg, 'manifest.json', { ...fx.files, '.lock': Buffer.alloc(0) }, { 'intents.jsonl': { bytes: fx.logLine } });
    writeManifest(fx.pkg, 'manifest.prev.json', fx.files, {}, { generation: 3, logs: { '.lock': { firstSeq: 1, lastSeq: 1, size: 0, sha256: sha('') } } });
    const { opened } = spyOpens();
    const v = await report();
    expect(v.ok).toBe(false);
    expect(v.refusedPaths).toEqual(['.lock']);
    expect(opened.some((p) => path.basename(p) === '.lock')).toBe(false);
    // The previous save lists .lock as a log: refused too, so it does not verify either.
    expect(v.opensAt).toBe('recovery');
  });

  it('packageMember keeps only plain relative paths inside the package', () => {
    const pkg = path.resolve('/x/P.sasproject');
    expect(packageMember(pkg, 'audio/a.wav')).toBe(path.join(pkg, 'audio', 'a.wav'));
    for (const bad of ['', '../a', 'a/../../b', '/etc/passwd', 'a//b', './a', 'a\\b', 'a\0b', 'C:\\x']) expect(packageMember(pkg, bad)).toBeNull();
  });
});

describe('strictly read-only', () => {
  it('a verify changes nothing in the package (tree snapshot), opens files only O_RDONLY | O_NOFOLLOW, and never opens .lock', async () => {
    const flags: Array<string | number | undefined> = [];
    const opened: string[] = [];
    const realOpen = fs.promises.open.bind(fs.promises);
    jest.spyOn(fs.promises, 'open').mockImplementation(((p: fs.PathLike, f?: string | number, mode?: fs.Mode) => {
      flags.push(f);
      opened.push(String(p));
      return realOpen(p, f, mode);
    }) as typeof fs.promises.open);
    const before = snapshotTree(fx.pkg);
    // A damaged blob too, so the failure paths run as well.
    const rel = `audio/${sha(AUDIO)}.wav`;
    fs.writeFileSync(path.join(fx.pkg, rel), Buffer.from('x'.repeat(AUDIO.length)));
    const mid = snapshotTree(fx.pkg);
    await report();
    expect(snapshotTree(fx.pkg)).toEqual(mid);
    expect(before.length).toBe(mid.length);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags.every((f) => f === NOFOLLOW_RO)).toBe(true);
    expect(PACKAGE_OPEN_FLAGS).toBe(NOFOLLOW_RO);
    expect(opened.some((p) => path.basename(p) === '.lock')).toBe(false);
  });

  it('verifies a package it cannot write to (every file 0444, every folder 0555)', async () => {
    const lock = (d: string): void => {
      for (const n of fs.readdirSync(d)) {
        const p = path.join(d, n);
        if (fs.lstatSync(p).isDirectory()) lock(p);
        else fs.chmodSync(p, 0o444);
      }
      fs.chmodSync(d, 0o555);
    };
    lock(fx.pkg);
    const before = snapshotTree(fx.pkg);
    expect((await report()).ok).toBe(true);
    expect(snapshotTree(fx.pkg)).toEqual(before);
  });

  describe('fallback snapshots across manifest rotation', () => {
    const current = 'manifest.json';
    const previous = 'manifest.prev.json';
    const missing = Buffer.from('a missing generated recording');
    const missingPath = `audio/${sha(missing)}.wav`;

    function publish(name: string, generation: number, healthy: boolean) {
      const table = healthy ? fx.files : { ...fx.files, [missingPath]: missing };
      const candidate = name + '.rotation';
      writeManifest(fx.pkg, candidate, table, { 'intents.jsonl': { bytes: fx.logLine } }, { generation });
      fs.renameSync(path.join(fx.pkg, candidate), path.join(fx.pkg, name));
    }

    function atPreviousRead(action: (count: number) => void, timing: 'before' | 'after' = 'before') {
      const realRead = fs.promises.readFile.bind(fs.promises);
      let count = 0;
      jest.spyOn(fs.promises, 'readFile').mockImplementation((async (p: fs.PathLike, options?: unknown) => {
        const isPrevious = String(p) === path.join(fx.pkg, previous);
        if (isPrevious) count++;
        if (isPrevious && timing === 'before') action(count);
        const bytes = await realRead(p, options as { flag?: string });
        if (isPrevious && timing === 'after') action(count);
        return bytes;
      }) as typeof fs.promises.readFile);
    }

    beforeEach(() => {
      publish(previous, 1, true);
      publish(current, 2, false);
    });

    it('returns a stable older fallback', async () => {
      expect(await report()).toMatchObject({
        generation: 2, opensAt: 'previous', openCandidateGeneration: 1, changedDuringVerify: false, ok: false,
      });
    });

    it.each(['readable', 'damaged', 'missing'])('retries one rotation with a %s initial current manifest', async kind => {
      if (kind === 'damaged') fs.writeFileSync(path.join(fx.pkg, current), '{bad');
      if (kind === 'missing') fs.unlinkSync(path.join(fx.pkg, current));
      atPreviousRead(count => {
        if (count !== 1) return;
        // Match the writer: publish the former current as previous, then publish current last.
        publish(previous, 2, false);
        publish(current, 3, true);
      });
      expect(await report()).toMatchObject({
        generation: 3, opensAt: 'current', openCandidateGeneration: 3, changedDuringVerify: false, ok: true,
      });
    });

    it('reports persistent change after exactly two attempts', async () => {
      const previousReads: number[] = [];
      atPreviousRead(count => {
        previousReads.push(count);
        if (count === 1 || count === 3) {
          const observed = count === 1 ? 2 : 3;
          publish(previous, observed, false);
          publish(current, observed + 1, false);
        }
      });
      expect(await report()).toMatchObject({
        generation: 3, opensAt: 'recovery', openCandidateGeneration: null, changedDuringVerify: true, ok: false,
      });
      expect(previousReads).toEqual([1, 2, 3, 4]);
    });

    it('asks for a retry if changing unreadable manifest bytes prevent any report', async () => {
      fs.writeFileSync(path.join(fx.pkg, current), '{invalid current');
      fs.writeFileSync(path.join(fx.pkg, previous), '{invalid previous');
      atPreviousRead(count => {
        fs.writeFileSync(path.join(fx.pkg, current), `{invalid current ${count}`);
      });
      expect(await verifySasprojectPackage(fx.pkg)).toMatchObject({
        ok: false, error: 'not_a_package', message: expect.stringMatching(/changed.*verify again/i),
      });
    });

    it('retries when the checked fallback changes but the current manifest stays still', async () => {
      atPreviousRead(count => {
        if (count === 1) publish(previous, 1, false);
      }, 'after');
      expect(await report()).toMatchObject({
        generation: 2, opensAt: 'recovery', openCandidateGeneration: null, changedDuringVerify: false, ok: false,
      });
    });
  });

  it('a save during the walk is reported (changedDuringVerify), never a false verdict of intact', async () => {
    const realRead = fs.promises.readFile.bind(fs.promises);
    let n = 0;
    jest.spyOn(fs.promises, 'readFile').mockImplementation((async (p: fs.PathLike | fs.promises.FileHandle, o?: unknown) => {
      const b = (await realRead(p as fs.PathLike, o as { flag?: string })) as Buffer;
      if (String(p).endsWith(`${path.sep}manifest.json`)) {
        n++;
        return Buffer.concat([b, Buffer.from(' '.repeat(n))]);
      }
      return b;
    }) as unknown as typeof fs.promises.readFile);
    const v = await report();
    expect(v.changedDuringVerify).toBe(true);
    expect(v.ok).toBe(false);
  });
});
