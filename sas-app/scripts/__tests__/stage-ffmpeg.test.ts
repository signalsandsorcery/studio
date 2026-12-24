/**
 * D-868: scripts/stage-ffmpeg.js stages the pinned ffmpeg and refuses any archive or binary whose SHA-256 is not the
 * pin. No network: each test builds a small tar archive locally and pins its hashes; the real pins file is checked for
 * shape only.
 */
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { notOnWindows } from '../../src/test/helpers/not-on-windows';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { itWith } = require('../../src/test/jest/left-out') as { itWith(files: string[], name: string, run: () => void): void };

interface Pin { archDir: string; binary: string; url: string; archiveSha256: string; member: string; binarySha256: string; license: string; source: string }
interface Pins { schema: string; version: string; mirror?: { repo: string; tag: string }; platforms: Record<string, Pin & { mirrorAsset?: string }> }
interface Source { name: string; get: () => Promise<Buffer> }
type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; statusText?: string; json: () => Promise<unknown>; arrayBuffer: () => Promise<ArrayBuffer> }>;
interface Plan { key: string; pin: Pin; dest: string }

// eslint-disable-next-line @typescript-eslint/no-var-requires
const stage = require('../stage-ffmpeg') as {
  loadPins: (file?: string) => Pins;
  planStage: (pins: Pins, key: string, o?: { projectDir?: string; out?: string }) => Plan;
  stageFromArchive: (plan: Plan, archive: Buffer) => string;
  TAR: string;
  extractMember: (archiveFile: string, member: string, run: (cmd: string, args: string[]) => Buffer) => Buffer;
  parseArgs: (args: string[]) => Record<string, unknown>;
  main: (args: string[], o: { pins: Pins; projectDir: string; host: { platform: string; arch: string }; sourceOpts?: Record<string, unknown> }) => Promise<string>;
  envToken: (env: NodeJS.ProcessEnv) => string | null;
  archiveSources: (pins: Pins, plan: Plan, o: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike; run?: unknown; hasGh?: () => boolean }) => Source[];
  acquireArchive: (plan: Plan, sources: Source[], log?: (m: string) => void) => Promise<{ archive: Buffer; source: string }>;
  mirrorViaApi: (mirror: { repo: string; tag: string }, asset: string, token: string, fetchImpl: FetchLike) => Promise<Buffer>;
};

const sha = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');
const itUnix = notOnWindows('it has no execute bit');

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-ffmpeg-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A tar holding pkg/bin/ffmpeg with `body`, and pins for it under `key`. */
function fixture(body: string, key = 'darwin-arm64'): { archive: Buffer; pins: Pins } {
  const src = path.join(tmp, 'src');
  fs.mkdirSync(path.join(src, 'pkg', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(src, 'pkg', 'bin', 'ffmpeg'), body);
  const tar = path.join(tmp, 'a.tar');
  execFileSync(stage.TAR, ['-cf', tar, '-C', src, 'pkg/bin/ffmpeg']);
  const archive = fs.readFileSync(tar);
  const pins: Pins = {
    schema: 'sas-ffmpeg-pins/1',
    version: 'test',
    platforms: {
      [key]: { archDir: 'arm64', binary: 'ffmpeg', url: 'https://example.invalid/a.tar', archiveSha256: sha(archive), member: 'pkg/bin/ffmpeg', binarySha256: sha(body), license: 'LGPL', source: 'test' },
    },
  };
  return { archive, pins };
}

describe('stage-ffmpeg: the real pins', () => {
  it('pin every shipped platform with https sources, both hashes, a licence and a source', () => {
    const pins = stage.loadPins();
    expect(Object.keys(pins.platforms).sort()).toEqual(['darwin-arm64', 'linux-x64', 'win32-x64']);
    for (const key of Object.keys(pins.platforms)) {
      const plan = stage.planStage(pins, key, { projectDir: '/app' });
      expect(plan.pin.license).toMatch(/GPL/);
      expect(plan.pin.source.length).toBeGreaterThan(10);
    }
    expect(stage.planStage(pins, 'darwin-arm64', { projectDir: '/app' }).dest).toBe(path.join('/app', 'resources', 'ffmpeg', 'arm64', 'ffmpeg'));
    expect(stage.planStage(pins, 'win32-x64', { projectDir: '/app' }).dest).toBe(path.join('/app', 'resources', 'ffmpeg', 'win32-x64', 'ffmpeg.exe'));
  });

  itWith(['scripts/linux-payload.json', 'scripts/windows-payload.json'], 'the Linux and Windows payloads pin the same binary bytes as ffmpeg-pins.json', () => {
    const pins = stage.loadPins();
    const linux = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'linux-payload.json'), 'utf8')) as { natives: { path: string; sha256: string }[] };
    const win = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'windows-payload.json'), 'utf8')) as { natives: { path: string; sha256: string }[] };
    expect(linux.natives.find((n) => n.path === 'ffmpeg/x86_64/ffmpeg')?.sha256).toBe(pins.platforms['linux-x64'].binarySha256);
    expect(win.natives.find((n) => n.path === 'ffmpeg/win32-x64/ffmpeg.exe')?.sha256).toBe(pins.platforms['win32-x64'].binarySha256);
  });

  it('refuses an unpinned platform and malformed pins', () => {
    const pins = stage.loadPins();
    expect(() => stage.planStage(pins, 'linux-arm64')).toThrow(/no pinned build for linux-arm64/);
    const bad = JSON.parse(JSON.stringify(pins)) as Pins;
    bad.platforms['darwin-arm64'].binarySha256 = 'abc';
    expect(() => stage.planStage(bad, 'darwin-arm64')).toThrow(/binarySha256/);
    bad.platforms['darwin-arm64'] = { ...pins.platforms['darwin-arm64'], url: 'http://insecure' };
    expect(() => stage.planStage(bad, 'darwin-arm64')).toThrow(/https/);
    bad.platforms['darwin-arm64'] = { ...pins.platforms['darwin-arm64'], member: '../etc/x' };
    expect(() => stage.planStage(bad, 'darwin-arm64')).toThrow(/member/);
  });
});

describe('stage-ffmpeg: verify then stage', () => {
  itUnix('stages the pinned member, executable, as a fresh inode', () => {
    const { archive, pins } = fixture('#!/bin/sh\necho ffmpeg\n');
    const plan = stage.planStage(pins, 'darwin-arm64', { projectDir: tmp });
    fs.mkdirSync(path.dirname(plan.dest), { recursive: true });
    fs.writeFileSync(plan.dest, 'old');
    const before = fs.statSync(plan.dest).ino;
    expect(stage.stageFromArchive(plan, archive)).toBe(plan.dest);
    expect(fs.readFileSync(plan.dest, 'utf8')).toBe('#!/bin/sh\necho ffmpeg\n');
    expect(fs.statSync(plan.dest).mode & 0o111).not.toBe(0);
    expect(fs.statSync(plan.dest).ino).not.toBe(before);
    expect(fs.readdirSync(path.dirname(plan.dest))).toEqual(['ffmpeg']);
  });

  it('refuses an archive that is not the pinned one, writing nothing', () => {
    const { archive, pins } = fixture('bin');
    const plan = stage.planStage(pins, 'darwin-arm64', { projectDir: tmp });
    expect(() => stage.stageFromArchive(plan, Buffer.concat([archive, Buffer.from('x')]))).toThrow(/archive SHA-256 mismatch/);
    expect(fs.existsSync(plan.dest)).toBe(false);
  });

  it('refuses a pinned archive whose binary is not the pinned one, writing nothing', () => {
    const { archive, pins } = fixture('bin');
    pins.platforms['darwin-arm64'].binarySha256 = sha('another build');
    const plan = stage.planStage(pins, 'darwin-arm64', { projectDir: tmp });
    expect(() => stage.stageFromArchive(plan, archive)).toThrow(/binary SHA-256 mismatch/);
    expect(fs.existsSync(path.dirname(plan.dest))).toBe(false);
  });

  it('main: --archive and --out stage another platform\'s binary into a payload folder', async () => {
    const { archive, pins } = fixture('linux-bin', 'linux-x64');
    const file = path.join(tmp, 'given.tar');
    fs.writeFileSync(file, archive);
    const out = path.join(tmp, 'payload');
    const dest = await stage.main(['--platform', 'linux-x64', '--archive', file, '--out', out], { pins, projectDir: tmp, host: { platform: 'darwin', arch: 'arm64' } });
    expect(dest).toBe(path.join(out, 'ffmpeg'));
    expect(fs.readFileSync(dest, 'utf8')).toBe('linux-bin');
  });

  it('rejects unknown options', () => {
    expect(() => stage.parseArgs(['--force'])).toThrow(/unknown option/);
    expect(() => stage.parseArgs(['--archive'])).toThrow(/needs a value/);
  });
});

// ------------------------------------------------------------------ sources: the private mirror first, upstream second

function response(body: Buffer | object, status = 200): Awaited<ReturnType<FetchLike>> {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    json: async (): Promise<unknown> => body,
    arrayBuffer: async (): Promise<ArrayBuffer> => {
      const b = body as Buffer;
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    },
  };
}

function mirrored(body: string): { archive: Buffer; pins: Pins; plan: Plan } {
  const { archive, pins } = fixture(body);
  pins.mirror = { repo: 'owner/private', tag: 'ffmpeg-mirror-test' };
  pins.platforms['darwin-arm64'].mirrorAsset = 'a.tar';
  return { archive, pins, plan: stage.planStage(pins, 'darwin-arm64', { projectDir: tmp }) };
}

describe('stage-ffmpeg: source order and fallback', () => {
  it('source checkout pins use upstream archives without a producer mirror', () => {
    const pins = stage.loadPins();
    expect(pins.mirror).toBeUndefined();
    for (const pin of Object.values(pins.platforms)) {
      expect(pin.mirrorAsset).toBeUndefined();
      expect(new URL(pin.url).protocol).toBe('https:');
    }
  });

  it('a token comes only from GH_TOKEN, then GITHUB_TOKEN; blank is none', () => {
    expect(stage.envToken({ GH_TOKEN: 'a', GITHUB_TOKEN: 'b' })).toBe('a');
    expect(stage.envToken({ GITHUB_TOKEN: ' b ' })).toBe('b');
    expect(stage.envToken({ GH_TOKEN: '  ' })).toBeNull();
    expect(stage.envToken({})).toBeNull();
  });

  it('order: mirror (token, else gh login) then upstream; no auth or no mirror pin means upstream only', () => {
    const { pins, plan } = mirrored('x');
    const names = (env: NodeJS.ProcessEnv, gh: boolean, p: Pins = pins): string[] => stage.archiveSources(p, plan, { env, hasGh: () => gh }).map((x) => x.name);
    expect(names({ GH_TOKEN: 't' }, false)).toEqual(['mirror owner/private@ffmpeg-mirror-test (API, token from env)', 'upstream https://example.invalid/a.tar']);
    expect(names({}, true)).toEqual(['mirror owner/private@ffmpeg-mirror-test (gh CLI)', 'upstream https://example.invalid/a.tar']);
    expect(names({}, false)).toEqual(['upstream https://example.invalid/a.tar']);
    const noMirror = { ...pins, mirror: undefined };
    expect(names({ GH_TOKEN: 't' }, true, noMirror)).toEqual(['upstream https://example.invalid/a.tar']);
  });

  it('the API path sends the token as a header to api.github.com only, and asks for the asset bytes', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url, headers: init?.headers ?? {} });
      return url.endsWith('/releases/tags/ffmpeg-mirror-test') ? response({ assets: [{ name: 'other', id: 1 }, { name: 'a.tar', id: 42 }] }) : response(Buffer.from('bytes'));
    };
    const got = await stage.mirrorViaApi({ repo: 'owner/private', tag: 'ffmpeg-mirror-test' }, 'a.tar', 'sekret', fetchImpl);
    expect(got.toString()).toBe('bytes');
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.github.com/repos/owner/private/releases/tags/ffmpeg-mirror-test',
      'https://api.github.com/repos/owner/private/releases/assets/42',
    ]);
    for (const c of calls) {
      expect(c.url).not.toContain('sekret');
      expect(c.headers.Authorization).toBe('Bearer sekret');
    }
    expect(calls[1].headers.Accept).toBe('application/octet-stream');
  });

  it('falls back to upstream when the mirror fails, and when the mirror\'s bytes are not the pin', async () => {
    const { archive, plan } = mirrored('bin');
    const upstream: Source = { name: 'upstream', get: async () => archive };
    const logs: string[] = [];
    const failing: Source = { name: 'mirror', get: async () => { throw new Error('404'); } };
    expect(await stage.acquireArchive(plan, [failing, upstream], (m) => logs.push(m))).toMatchObject({ source: 'upstream' });
    const tampered: Source = { name: 'mirror', get: async () => Buffer.concat([archive, Buffer.from('x')]) };
    expect(await stage.acquireArchive(plan, [tampered, upstream], (m) => logs.push(m))).toMatchObject({ source: 'upstream' });
    expect(logs).toEqual([expect.stringMatching(/mirror unavailable \(404\)/), expect.stringMatching(/mirror unavailable \(.*SHA-256 mismatch/)]);
    // The mirror wins when its bytes are the pin; upstream is never fetched.
    const upstreamSpy = jest.fn(async () => archive);
    expect(await stage.acquireArchive(plan, [{ name: 'mirror', get: async () => archive }, { name: 'upstream', get: upstreamSpy }], () => undefined)).toMatchObject({ source: 'mirror' });
    expect(upstreamSpy).not.toHaveBeenCalled();
  });

  it('refuses when no source delivers the pinned archive, naming every reason', async () => {
    const { archive, plan } = mirrored('bin');
    const bad = Buffer.concat([archive, Buffer.from('y')]);
    await expect(stage.acquireArchive(plan, [{ name: 'mirror', get: async () => { throw new Error('401'); } }, { name: 'upstream', get: async () => bad }], () => undefined)).rejects.toThrow(/no source delivered the pinned archive:\n {2}mirror: 401\n {2}upstream: .*SHA-256 mismatch/);
  });

  it('main: token in env, mirror 404, upstream serves the pinned archive -> staged from upstream', async () => {
    const { archive, pins } = mirrored('#!/bin/sh\n');
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      seen.push(url);
      return url.startsWith('https://api.github.com/') ? response({}, 404) : response(archive);
    };
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const dest = await stage.main([], { pins, projectDir: tmp, host: { platform: 'darwin', arch: 'arm64' }, sourceOpts: { env: { GH_TOKEN: 't' }, fetchImpl } });
      expect(fs.readFileSync(dest, 'utf8')).toBe('#!/bin/sh\n');
      expect(seen).toEqual(['https://api.github.com/repos/owner/private/releases/tags/ffmpeg-mirror-test', 'https://example.invalid/a.tar']);
      expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/from upstream https:\/\/example\.invalid\/a\.tar verified/);
    } finally {
      log.mockRestore();
    }
  });
});

describe('stage-ffmpeg: extraction', () => {
  it('a .zip goes through unzip -p (GNU tar on Linux reads no zip), falling back to tar; a .tar.xz goes to tar', () => {
    const calls: string[] = [];
    const ok = (cmd: string, args: string[]): Buffer => {
      calls.push(`${cmd} ${args.join(' ')}`);
      return Buffer.from(cmd);
    };
    expect(stage.extractMember('/a/x.zip', 'm', ok).toString()).toBe('unzip');
    expect(stage.extractMember('/a/x.tar.xz', 'm', ok).toString()).toBe(stage.TAR);
    const noUnzip = (cmd: string, args: string[]): Buffer => {
      if (cmd === 'unzip') throw new Error('ENOENT');
      return ok(cmd, args);
    };
    expect(stage.extractMember('/a/x.zip', 'm', noUnzip).toString()).toBe(stage.TAR);
    expect(calls).toEqual(['unzip -p /a/x.zip m', `${stage.TAR} -xOf /a/x.tar.xz m`, `${stage.TAR} -xOf /a/x.zip m`]);
  });
});

