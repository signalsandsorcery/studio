/**
 * @jest-environment node
 *
 * The Windows x64 payload: the core/host planner (plan-windows-core-stage.js) and the stager that copies it into
 * resources/sas-core/win32-x64 and verifies a stage (stage-windows-payload.js). The PE inputs are synthetic headers
 * (the planner reads headers, markers and hashes only; nothing is executed).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { checkRustReleaseContract } from '../verify-resources';

interface Pe { sha256: string; installedPath: string }
interface Selection {
  target: string;
  studioCommit: string;
  layout: Record<string, unknown>;
  core: { commit: string; profile: string; buildId: string; buildIdSha256: string; buildIdPath: string; pe: Pe };
  hostChild: { commit: string; summonerCommit: string; profile: string; cargoFeatures: string[]; pe: Pe };
  launcher: { commit: string; pe: Pe };
}
interface Payload { schema: string; selection: Selection; inputs: Record<string, string>; natives: { path: string; sha256: string; input: string }[] }
interface Plan { files: { path: string; sha256: string }[] }
interface PlanModule {
  planWindowsCoreStage: (opts: { target: string; studioCommit: string; selections: Record<string, Selection>; inputs: Record<string, string> }) => Plan;
  isPeX64Executable: (bytes: Buffer) => boolean;
}
interface StageModule {
  stageWindowsPayload: (opts: { from: string; appRoot: string; payload: Payload; checkBase: (root: string, commit: string) => void; platform: string }) => { files: Record<string, string> };
  assertWindowsStage: (opts: { appRoot?: string; resources?: string; payload: Payload }) => string[];
  RECORD: string;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const plan = require('../plan-windows-core-stage') as PlanModule;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const stage = require('../stage-windows-payload') as StageModule;

const sha = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');
const CORE_COMMIT = 'a'.repeat(40);
const STUDIO = 'b'.repeat(40);
const BUILD_ID = `${CORE_COMMIT.slice(0, 12)}-20261203T145810Z`;

/** A synthetic PE32+ image header: machine, characteristics, magic; then `tail` (markers) after it. */
function pe(tail: string, { machine = 0x8664, characteristics = 0x0022, magic = 0x020b } = {}): Buffer {
  const head = Buffer.alloc(0x100);
  head.write('MZ', 0, 'latin1');
  head.writeUInt32LE(0x80, 0x3c);
  head.writeUInt32LE(0x00004550, 0x80);
  head.writeUInt16LE(machine, 0x84);
  head.writeUInt16LE(characteristics, 0x80 + 22);
  head.writeUInt16LE(magic, 0x80 + 24);
  return Buffer.concat([head, Buffer.from(tail, 'latin1')]);
}

let tmp: string;
let from: string;
let appRoot: string;

function write(name: string, bytes: Buffer | string): string {
  const file = path.join(from, name);
  fs.writeFileSync(file, bytes);
  return file;
}

function payload(core: Buffer, host: Buffer, sidecar = `${BUILD_ID}\n`, launcher: Buffer = pe('sas-core-launch')): Payload {
  write('sas-core-launch.exe', launcher);
  write('sas-core.exe', core);
  write('sas-core.exe.build-id', sidecar);
  write('summoner-host.exe', host);
  return {
    schema: 'sas-windows-payload/1',
    selection: {
      target: 'x86_64-pc-windows-msvc',
      studioCommit: STUDIO,
      layout: { wireRevision: '4.0', childPageBytes: 16384, frameHeaderBytes: 24 },
      core: {
        commit: CORE_COMMIT, profile: 'production', buildId: BUILD_ID, buildIdSha256: sha(sidecar),
        buildIdPath: 'sas-core/win32-x64/sas-core.exe.build-id',
        pe: { sha256: sha(core), installedPath: 'sas-core/win32-x64/sas-core.exe' },
      },
      hostChild: {
        commit: 'c'.repeat(40), summonerCommit: 'd'.repeat(40), profile: 'release', cargoFeatures: ['release-loading'],
        pe: { sha256: sha(host), installedPath: 'sas-core/win32-x64/sas-host-child.exe' },
      },
      launcher: { commit: CORE_COMMIT, pe: { sha256: sha(launcher), installedPath: 'sas-core/win32-x64/sas-core-launch.exe' } },
    },
    inputs: { coreBin: 'sas-core.exe', coreBuildId: 'sas-core.exe.build-id', hostBin: 'summoner-host.exe', launcherBin: 'sas-core-launch.exe' },
    natives: [],
  };
}

const goodCore = (): Buffer => pe(`sas-guard build: production ${BUILD_ID}`);
const goodHost = (): Buffer => pe('summoner-host');
const run = (p: Payload): { files: Record<string, string> } =>
  stage.stageWindowsPayload({ from, appRoot, payload: p, checkBase: () => undefined, platform: 'win32' });

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'win-payload-'));
  from = path.join(tmp, 'in');
  appRoot = path.join(tmp, 'app');
  fs.mkdirSync(from);
  fs.mkdirSync(path.join(appRoot, 'resources'), { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('the Windows PE check', () => {
  it('accepts an x86-64 executable image; refuses a DLL, another machine, PE32, an ELF', () => {
    expect(plan.isPeX64Executable(pe(''))).toBe(true);
    expect(plan.isPeX64Executable(pe('', { characteristics: 0x2022 }))).toBe(false);
    expect(plan.isPeX64Executable(pe('', { machine: 0xaa64 }))).toBe(false);
    expect(plan.isPeX64Executable(pe('', { magic: 0x010b }))).toBe(false);
    expect(plan.isPeX64Executable(Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(200)]))).toBe(false);
  });
});

describe('the Windows payload stage', () => {
  it('stages the four files into resources/sas-core/win32-x64 and verifies them', () => {
    const p = payload(goodCore(), goodHost());
    const record = run(p);
    expect(Object.keys(record.files).sort()).toEqual([
      'sas-core/win32-x64/sas-core-launch.exe', 'sas-core/win32-x64/sas-core.exe', 'sas-core/win32-x64/sas-core.exe.build-id',
      'sas-core/win32-x64/sas-host-child.exe',
    ]);
    expect(stage.assertWindowsStage({ appRoot, payload: p })).toHaveLength(4);
  });

  it('refuses a launcher from another commit, one with a guard marker, a non-PE launcher', () => {
    const p = payload(goodCore(), goodHost());
    p.selection.launcher.commit = 'e'.repeat(40);
    expect(() => run(p)).toThrow(/launcher must come from the core commit/);
    expect(() => run(payload(goodCore(), goodHost(), undefined, pe('sas-guard build: production')))).toThrow(/guard build marker/);
    expect(() => run(payload(goodCore(), goodHost(), undefined, Buffer.from('MZ')))).toThrow(/x86-64 Windows executable/);
  });

  it('leaves the other arch folders alone', () => {
    const other = path.join(appRoot, 'resources', 'sas-core', 'arm64', 'sas-core');
    fs.mkdirSync(path.dirname(other), { recursive: true });
    fs.writeFileSync(other, 'mac');
    run(payload(goodCore(), goodHost()));
    expect(fs.readFileSync(other, 'utf8')).toBe('mac');
  });

  it('stages on Windows only', () => {
    const p = payload(goodCore(), goodHost());
    expect(() => stage.stageWindowsPayload({ from, appRoot, payload: p, checkBase: () => undefined, platform: 'darwin' }))
      .toThrow(/Windows only/);
  });

  it('refuses a lab core, a core without its build id, a mismatched sidecar', () => {
    expect(() => run(payload(pe(`sas-guard build: lab ${BUILD_ID}`), goodHost()))).toThrow(/production marker/);
    expect(() => run(payload(pe('sas-guard build: production'), goodHost()))).toThrow(/build-ID/);
    expect(() => run(payload(goodCore(), goodHost(), `${CORE_COMMIT.slice(0, 12)}-20261203T000000Z\n`))).toThrow(/build-ID/);
  });

  it('refuses a host with a lab guard, and a non-PE host', () => {
    expect(() => run(payload(goodCore(), pe('sas-guard build: lab')))).toThrow(/lab guard/);
    expect(() => run(payload(goodCore(), Buffer.from('#!/bin/sh\n')))).toThrow(/x86-64 Windows executable/);
  });

  it('refuses input bytes that differ from the pin', () => {
    const p = payload(goodCore(), goodHost());
    write('summoner-host.exe', pe('another host'));
    expect(() => run(p)).toThrow(/differ from the selection/);
  });

  it('refuses a host that is not the release-loading build', () => {
    const p = payload(goodCore(), goodHost());
    p.selection.hostChild.cargoFeatures = ['release-loading', 'dev-plugin-roots'];
    expect(() => run(p)).toThrow(/release-loading/);
  });

  it('the stage check refuses an extra file, a changed file, a missing file', () => {
    const p = payload(goodCore(), goodHost());
    run(p);
    const dir = path.join(appRoot, 'resources', 'sas-core', 'win32-x64');
    fs.writeFileSync(path.join(dir, 'extra.dll'), 'x');
    expect(() => stage.assertWindowsStage({ appRoot, payload: p })).toThrow(/Unexpected file/);
    fs.rmSync(path.join(dir, 'extra.dll'));
    fs.writeFileSync(path.join(dir, 'sas-host-child.exe'), pe('swapped'));
    expect(() => stage.assertWindowsStage({ appRoot, payload: p })).toThrow(/differs from the selection/);
    fs.rmSync(path.join(dir, 'sas-host-child.exe'));
    expect(() => stage.assertWindowsStage({ appRoot, payload: p })).toThrow(/missing/);
  });

  it('Windows preflight checks the actual stage with no arm64 resources', () => {
    const p = payload(goodCore(), goodHost());
    run(p);
    const verifyStage = stage.assertWindowsStage;
    const verify = jest.spyOn(stage, 'assertWindowsStage').mockImplementation(() => verifyStage({ appRoot, payload: p }));
    try {
      expect(checkRustReleaseContract('win32', 'x64')).toEqual([
        { status: 'PASS', message: 'Required Windows payload verified' },
      ]);
      const host = path.join(appRoot, 'resources', 'sas-core', 'win32-x64', 'sas-host-child.exe');
      fs.writeFileSync(host, pe('wrong host'));
      expect(checkRustReleaseContract('win32', 'x64')).toEqual([
        { status: 'FAIL', message: expect.stringContaining('differs from the selection') },
      ]);
      fs.rmSync(host);
      expect(checkRustReleaseContract('win32', 'x64')).toEqual([
        { status: 'FAIL', message: expect.stringContaining('missing') },
      ]);
      verify.mockClear();
      expect(checkRustReleaseContract('win32', 'arm64')).toEqual([
        { status: 'FAIL', message: 'The Windows package is x64 only' },
      ]);
      expect(verify).not.toHaveBeenCalled();
    } finally {
      verify.mockRestore();
    }
  });

  it('stages the stem splitter weights in the shared models folder; any other non-arch folder is refused', () => {
    const p = payload(goodCore(), goodHost());
    write('w.bin', 'weights');
    p.natives.push({ path: 'stem-splitter/models/htdemucs_ft/w.bin', sha256: sha('weights'), input: 'w.bin' });
    const record = run(p);
    expect(record.files['stem-splitter/models/htdemucs_ft/w.bin']).toBe(sha('weights'));
    expect(fs.readFileSync(path.join(appRoot, 'resources', 'stem-splitter', 'models', 'htdemucs_ft', 'w.bin'), 'utf8')).toBe('weights');
    const q = payload(goodCore(), goodHost());
    q.natives.push({ path: 'stem-splitter/other/w.bin', sha256: sha('weights'), input: 'w.bin' });
    expect(() => run(q)).toThrow(/outside a win32-x64 folder/);
  });

  it('refuses a native outside a win32-x64 folder', () => {
    const p = payload(goodCore(), goodHost());
    write('tool.exe', 'tool');
    p.natives.push({ path: 'audio-tool/arm64/tool', sha256: sha('tool'), input: 'tool.exe' });
    expect(() => run(p)).toThrow(/outside a win32-x64 folder/);
  });
});
