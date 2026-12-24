/**
 * @jest-environment node
 */
/**
 * S-484 (D-421, D-422): the diagnostics bundle: the three folders' log files only (never the salt, never another
 * file), names and paths hashed by default, the per-bundle "Include names and paths" tick, the 100 MiB cap newest
 * first. Temp dirs only.
 */
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import yauzl from 'yauzl';
import { buildDiagBundle, redactLine } from '../diag-bundle';
import { hashName } from '../diag-common';

const SALT = '000102030405060708090a0b0c0d0e0f';
const LINKED_LOG = 'core/core-20261110T000000Z-4.log';
let root: string;
let home: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 's484-bundle-'));
  home = path.join(root, 'Users', 'steve');
  for (const d of ['core', 'host', 'app']) fs.mkdirSync(path.join(root, d));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function readZip(file: string): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      const out = new Map<string, string>();
      zip.on('entry', (entry: yauzl.Entry) => {
        zip.openReadStream(entry, (e2, stream) => {
          if (e2 || !stream) return reject(e2);
          const chunks: Buffer[] = [];
          stream.on('data', (c: Buffer) => chunks.push(c));
          stream.on('end', () => {
            out.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(out));
      zip.readEntry();
    });
  });
}

function folders(): Array<{ label: 'core' | 'host' | 'app'; dir: string }> {
  return [
    { label: 'core', dir: path.join(root, 'core') },
    { label: 'host', dir: path.join(root, 'host') },
    { label: 'app', dir: path.join(root, 'app') },
  ];
}

function seed(): void {
  const rec = (msg: string, fields: Record<string, unknown>): string => JSON.stringify({ msg, comp: 'core', fields }) + '\n';
  fs.writeFileSync(path.join(root, 'core', 'core-20261110T000000Z-1.log'), rec('open', { file: `${home}/Music/My Secret Song.sasproject` }) + '{"torn');
  fs.writeFileSync(path.join(root, 'host', 'host-20261110T000000Z-2.log.gz'), zlib.gzipSync(rec('plugin.stderr', { line: 'loading My Secret Song', n: 3 })));
  fs.writeFileSync(path.join(root, 'app', 'app-20261110T000000Z-3.log'), rec('rpc.call', { method: 'track.add', ms: 2 }));
  fs.writeFileSync(path.join(root, 'core', 'salt'), SALT); // the lab fallback salt: never bundled
  fs.writeFileSync(path.join(root, 'core', 'project.db'), 'sqlite');
  const link = path.join(root, LINKED_LOG);
  if (process.platform === 'win32') {
    const target = path.join(root, 'linked-directory');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, 'junction');
  } else {
    fs.symlinkSync('core-20261110T000000Z-1.log', link);
  }
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
}

describe('buildDiagBundle', () => {
  it('default: log files only, home paths and plugin stderr hashed, no salt, no names table', async () => {
    seed();
    const out = path.join(root, 'bundles', 'b.zip');
    const r = await buildDiagBundle({ folders: folders(), outPath: out, includeNames: false, salt: SALT, homeDir: home, manifest: { appVersion: '1.0.0' }, names: { 'My Secret Song': 'My Secret Song' } });
    const zip = await readZip(out);
    expect([...zip.keys()].sort()).toEqual(['app/app-20261110T000000Z-3.log', 'core/core-20261110T000000Z-1.log', 'host/host-20261110T000000Z-2.log', 'manifest.json']);
    const all = [...zip.values()].join('\n');
    expect(all).not.toContain('My Secret Song');
    expect(all).not.toContain(home);
    expect(all).not.toContain(SALT);
    expect(zip.get('core/core-20261110T000000Z-1.log')).toContain(hashName(SALT, `${home}/Music/My Secret Song.sasproject`));
    expect(zip.get('host/host-20261110T000000Z-2.log')).toContain(hashName(SALT, 'loading My Secret Song'));
    expect(zip.get('app/app-20261110T000000Z-3.log')).toContain('track.add');
    const manifest = JSON.parse(zip.get('manifest.json') ?? '{}') as Record<string, unknown>;
    expect(manifest).toMatchObject({ schema: 1, includeNames: false, appVersion: '1.0.0', omitted: [] });
    expect(manifest.homeDir).toBeUndefined();
    expect(r.files).toHaveLength(3);
    const output = fs.statSync(out);
    expect(output.isFile()).toBe(true);
    if (process.platform !== 'win32') expect(output.mode & 0o777).toBe(0o600);
  });

  it('with "Include names and paths": records as written, names.json, the home path', async () => {
    seed();
    const out = path.join(root, 'b2.zip');
    await buildDiagBundle({ folders: folders(), outPath: out, includeNames: true, salt: SALT, homeDir: home, manifest: {}, names: { 'My Secret Song': 'My Secret Song' } });
    const zip = await readZip(out);
    expect(zip.has('host/host-20261110T000000Z-2.log.gz')).toBe(true);
    expect(zip.get('core/core-20261110T000000Z-1.log')).toContain('My Secret Song');
    expect(JSON.parse(zip.get('names.json') ?? '{}')).toEqual({ [hashName(SALT, 'My Secret Song')]: 'My Secret Song' });
    expect(JSON.parse(zip.get('manifest.json') ?? '{}').homeDir).toBe(home);
    expect([...zip.keys()].some((k) => k.includes('salt') || k.endsWith('.db'))).toBe(false);
    expect(zip.has(LINKED_LOG)).toBe(false);
  });

  it('the cap keeps the newest files and lists the rest', async () => {
    const old = path.join(root, 'core', 'core-20261101T000000Z-1.log');
    fs.writeFileSync(old, 'a'.repeat(600));
    fs.utimesSync(old, new Date(Date.UTC(2026, 10, 1)), new Date(Date.UTC(2026, 10, 1)));
    fs.writeFileSync(path.join(root, 'app', 'app-20261110T000000Z-2.log'), 'b'.repeat(600));
    const out = path.join(root, 'b3.zip');
    const r = await buildDiagBundle({ folders: folders(), outPath: out, includeNames: true, salt: SALT, homeDir: home, manifest: {}, capBytes: 1000 });
    expect(r.files).toEqual(['app/app-20261110T000000Z-2.log']);
    expect(r.omitted).toEqual(['core/core-20261101T000000Z-1.log']);
  });

  it('hashes Windows paths in the default ZIP manifest and log but preserves the opt-in values', async () => {
    const windowsHome = 'C:\\SyntheticLab\\Demo';
    const fields = {
      home: `${windowsHome}\\Private Song.wav`,
      drive: 'D:\\Synthetic Media\\Private Song.wav',
      forwardSlashes: 'cwd=D:/Synthetic Media/Private Song.wav',
      unc: '\\\\synthetic-server\\scratch\\Private Song.wav',
      forwardUnc: '//synthetic-server/scratch/Private Song.wav',
      devicePath: '\\\\?\\D:\\Synthetic Media\\Private Song.wav',
      relative: 'D:Private Song.wav',
      url: 'https://example.invalid/docs',
    };
    const log = 'core/core-20261110T000000Z-1.log';
    const corrupt = 'host/host-20261110T000000Z-2.log.gz';
    fs.writeFileSync(path.join(root, log), JSON.stringify({ msg: 'open', fields }) + '\n');
    fs.writeFileSync(path.join(root, corrupt), 'not a gzip');
    const older = new Date(Date.UTC(2026, 10, 9));
    fs.utimesSync(path.join(root, corrupt), older, older);
    fs.writeFileSync(path.join(root, 'core', 'salt'), SALT);

    const options = { folders: folders(), salt: SALT, homeDir: windowsHome, manifest: { logInfo: { samples: [fields] } }, names: { 'Private Song': 'Private Song' } };
    const out = path.join(root, 'default.zip');
    await buildDiagBundle({ ...options, outPath: out, includeNames: false });
    const zip = await readZip(out);
    const hashed = {
      home: hashName(SALT, fields.home),
      drive: hashName(SALT, fields.drive),
      forwardSlashes: hashName(SALT, fields.forwardSlashes),
      unc: hashName(SALT, fields.unc),
      forwardUnc: hashName(SALT, fields.forwardUnc),
      devicePath: hashName(SALT, fields.devicePath),
      relative: fields.relative,
      url: fields.url,
    };
    expect([...zip.keys()].sort()).toEqual([log, 'manifest.json']);
    const manifest = JSON.parse(zip.get('manifest.json') ?? '{}');
    expect(manifest).toMatchObject({
      includeNames: false,
      files: [log],
      omitted: [`${corrupt} (unreadable: Z_DATA_ERROR)`],
      logInfo: { samples: [hashed] },
    });
    expect(manifest).not.toHaveProperty('homeDir');
    expect(JSON.parse(zip.get(log) ?? '{}')).toEqual({ msg: 'open', fields: hashed });

    const optIn = path.join(root, 'opt-in.zip');
    await buildDiagBundle({ ...options, outPath: optIn, includeNames: true });
    const optedZip = await readZip(optIn);
    expect(JSON.parse(optedZip.get('manifest.json') ?? '{}')).toMatchObject({
      includeNames: true,
      homeDir: windowsHome,
      files: [log, corrupt],
      omitted: [],
      logInfo: { samples: [fields] },
    });
    expect(JSON.parse(optedZip.get(log) ?? '{}')).toEqual({ msg: 'open', fields });
    expect(JSON.parse(optedZip.get('names.json') ?? '{}')).toEqual({ [hashName(SALT, 'Private Song')]: 'Private Song' });
  });

  it('redactLine hashes a non-JSON line whole', () => {
    expect(JSON.parse(redactLine('free text /Users/steve', home, SALT))).toEqual({ redactedLine: hashName(SALT, 'free text /Users/steve') });
    expect(redactLine('', home, SALT)).toBe('');
  });

  it('S3: an unreadable file is listed by name and code only; the manifest carries no path', async () => {
    const f = path.join(root, 'core', 'core-20261110T000000Z-9.log');
    fs.writeFileSync(f, '{}');
    const readFile = fs.readFileSync;
    const deniedRead = process.platform === 'win32'
      ? jest.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
        if (args[0] === f) throw Object.assign(new Error(`EACCES: ${f}`), { code: 'EACCES' });
        return readFile(...args);
      })
      : null;
    if (!deniedRead) fs.chmodSync(f, 0o000);
    const out = path.join(root, 'b4.zip');
    try {
      const r = await buildDiagBundle({ folders: folders(), outPath: out, includeNames: false, salt: SALT, homeDir: root, manifest: { where: `${root}/x` } });
      const omitted = ['core/core-20261110T000000Z-9.log (unreadable: EACCES)'];
      expect(r.omitted).toEqual(omitted);
      const zip = await readZip(out);
      expect([...zip.keys()]).toEqual(['manifest.json']);
      const manifest = zip.get('manifest.json') ?? '{}';
      expect(manifest).not.toContain(JSON.stringify(root).slice(1, -1));
      expect(JSON.parse(manifest)).toMatchObject({ omitted, where: hashName(SALT, `${root}/x`) });
    } finally {
      if (deniedRead) deniedRead.mockRestore();
      else fs.chmodSync(f, 0o600);
    }
  });

  it('NIT 4: absolute paths outside the home are hashed too', () => {
    const line = JSON.stringify({ msg: 'open', fields: { a: '/Volumes/Disk/Song.wav', b: 'cwd=/private/tmp/x', c: 'plain', n: 3 } });
    const out = JSON.parse(redactLine(line, home, SALT)) as { fields: Record<string, unknown> };
    expect(out.fields).toEqual({ a: hashName(SALT, '/Volumes/Disk/Song.wav'), b: hashName(SALT, 'cwd=/private/tmp/x'), c: 'plain', n: 3 });
  });

  it('hashes what a plug-in printed however deep it lies, and a file name that has no folder before it', () => {
    const song = 'My Secret Song';
    const print = JSON.parse(redactLine(JSON.stringify({ msg: 'plugin.stderr', fields: { line: song, more: [{ line: song, n: 3 }] } }), home, SALT));
    expect(print.fields).toEqual({ line: hashName(SALT, song), more: [{ line: hashName(SALT, song), n: 3 }] });
    const known = hashName(SALT, 'x');
    const fields = { path: `songs/${song}.wav`, paths: [[`${song}.wav`]], sourceFile: `${song}.wav`, file: known, profile: 'fast', method: 'track.add', docPath: 'https://example.invalid/docs' };
    const load = JSON.parse(redactLine(JSON.stringify({ msg: 'load', fields }), home, SALT));
    expect(load.fields).toEqual({ ...fields, path: hashName(SALT, fields.path), paths: [[hashName(SALT, fields.sourceFile)]], sourceFile: hashName(SALT, fields.sourceFile) });
  });

  it('a save that fails leaves nothing half written, and the file that was there', async () => {
    seed();
    const out = path.join(root, 'b5.zip');
    fs.writeFileSync(out, 'the earlier one');
    const rename = jest.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('no'); });
    try {
      await expect(buildDiagBundle({ folders: folders(), outPath: out, includeNames: false, salt: SALT, homeDir: home, manifest: {} })).rejects.toThrow('no');
    } finally { rename.mockRestore(); }
    expect(fs.readFileSync(out, 'utf8')).toBe('the earlier one');
    expect(fs.readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
