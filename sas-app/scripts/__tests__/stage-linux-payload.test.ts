/**
 * @jest-environment node
 *
 * The Linux x64 payload: scripts/linux-payload.json, the stager that copies it into resources/ through the reviewed
 * core/host planner, the stage verification packaging runs, and the in-package check of the built .deb. The ELF
 * inputs are synthetic headers (the planner reads headers and hashes only; nothing is executed).
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { wholeAsar } from '../../src/test/helpers/whole-asar';
import { notOnWindows } from '../../src/test/helpers/not-on-windows';

interface Native { path: string; mode: string; sha256: string; input: string }
interface Payload {
  schema: string;
  selection: {
    studioCommit: string;
    core: { buildId: string; buildIdSha256: string; elf: { sha256: string; bytes: number; installedPath: string }; buildIdPath: string; inventorySha256: string };
    hostChild: { elf: { sha256: string; bytes: number; installedPath: string }; inventorySha256: string };
  };
  inputs: Record<string, string>;
  natives: Native[];
}
interface StageModule {
  loadPayload: (file?: string) => Payload;
  expectedFiles: (payload: Payload) => Map<string, { sha256: string; mode: number }>;
  stageLinuxPayload: (opts: { from: string; appRoot: string; payload: Payload; checkBase: (root: string, commit: string) => void; platform: string }) => { files: Record<string, string> };
  assertLinuxStage: (opts: { appRoot?: string; resources?: string; payload: Payload; modes?: boolean }) => string[];
  RECORD: string;
}
interface DebModule {
  assertDebContents: (opts: { root: string; control: string; listing: string; productName: string; displayName?: string; payload: Payload }) => string[];
  desktopEntry: (root: string) => { file: string; name: string | undefined; exec: string | undefined };
  LINUX_INSTALL_NAME: string;
  SERVER_FILES: Record<string, string>;
  LIMITS_FILE: string;
  DROPIN_FILE: string;
  assertMaintainerScripts: (postinst: string, postrm: string) => void;
  controlFields: (text: string) => Record<string, string>;
  debListing: (text: string) => Record<string, { mode: string; owner: string }>;
  glibcFloor: (outputs: string[]) => string;
  declaredLibcFloor: (pkg: unknown) => string;
  neededLibs: (outputs: string[]) => Set<string>;
  declaredDepends: (pkg: unknown) => string[];
  neededDependsProblem: (outputs: string[], declared: string[]) => string | null;
  REQUIRED_DEPENDS: string[];
  LIB_DEPENDS: Record<string, string>;
}
interface AppImageModule {
  assertAppImageContents: (opts: { root: string; displayName: string; payload: Payload }) => string[];
  APPIMAGE_TOOLSET: string;
}
interface InventoryModule {
  captureFromReceipt: (opts: { source: string; target: string; receipt: string; commit: string }) => {
    tree: string;
    args: { expected: Record<string, string>; cargoMessages: string; capture: { source: Record<string, unknown>; invocation: Record<string, unknown>; outputs: Record<string, string> } };
  };
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const stage = require('../stage-linux-payload') as StageModule;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const deb = require('../release-linux-deb') as DebModule;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const inventory = require('../linux-core-inventory') as InventoryModule;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const appimage = require('../release-linux-appimage') as AppImageModule;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const asar = require('@electron/asar') as { createPackage: (src: string, dest: string) => Promise<void> };

const posixIt = notOnWindows('the stage of the Linux package carries file modes');
/** The headless server's rows in a `dpkg-deb -c` listing (an entry in `over` replaces its row; '' drops it). */
const serverRows = (over: Record<string, string> = {}): string[] => Object.entries(deb.SERVER_FILES)
  .map(([name, mode]: [string, string]) => over[name] ?? `${mode} root/root 1 2026-12-04 00:00 ./${name}`).filter(Boolean);
const COMMIT = 'a'.repeat(40);
const sha = (bytes: Buffer | string): string => crypto.createHash('sha256').update(bytes).digest('hex');

/** A minimal little-endian x86-64 executable ELF header followed by `tail`. */
function elf(tail: string): Buffer {
  const header = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(header);
  header.writeUInt16LE(3, 16);
  header.writeUInt16LE(62, 18);
  return Buffer.concat([header, Buffer.from(tail)]);
}

interface Fixture { from: string; app: string; payload: Payload }

function fixture(dir: string): Fixture {
  const from = path.join(dir, 'inputs');
  const app = path.join(dir, 'app');
  fs.mkdirSync(path.join(from, 'models'), { recursive: true });
  fs.mkdirSync(path.join(app, 'resources'), { recursive: true });
  const buildId = `${COMMIT.slice(0, 12)}-20261201T000000Z`;
  const sourceId = '3'.repeat(64);
  const core = elf(`\nsas-guard build: production\n${buildId}\nchain.finalizeRender\n`);
  const host = elf(`\n${sourceId}\nchain.finalizeRender\n`);
  const sidecar = buildId + '\n';
  fs.writeFileSync(path.join(from, 'sas-core'), core, { mode: 0o755 });
  fs.writeFileSync(path.join(from, 'summoner-host'), host, { mode: 0o755 });
  fs.writeFileSync(path.join(from, 'sas-core.build-id'), sidecar);
  const target = 'x86_64-unknown-linux-gnu';
  const features = { 'summoner-host': ['release-loading'], summoner_sys: ['editor', 'release-loading', 'vst3'] };
  // #526: each inventory records its protocol table (the host's covers the core's)
  const kinds = [['hello', 1], ['chain.finalizeRender', 36]];
  const protocol = (commit: string): { source: string; commit: string; sourceSha256: string; kinds: Array<[string, number]> } =>
    ({ source: 'crates/summoner-proto/src/codec.rs', commit, sourceSha256: '6'.repeat(64), kinds: kinds.map(([n, c]) => [n, c] as [string, number]) });
  const coreInventory = { target, commit: COMMIT, lockSha256: '4'.repeat(64), profile: 'production', buildId, buildIdSha256: sha(sidecar), elf: { machine: 62, sha256: sha(core), bytes: core.length }, protocol: protocol(COMMIT) };
  const hostInventory = { kind: 'summoner-linux-build-inventory', target, profile: 'release', checkoutHead: '2'.repeat(40), sourceTree: '9'.repeat(40), lockSha256: '5'.repeat(64), cargoFeatures: features, elf: { machine: 62, sha256: sha(host), bytes: host.length, sourceId, relativePath: 'summoner-host' }, protocol: protocol('7'.repeat(40)) };
  const coreJson = JSON.stringify(coreInventory) + '\n';
  const hostJson = JSON.stringify(hostInventory) + '\n';
  fs.writeFileSync(path.join(from, 'core-inventory.json'), coreJson);
  fs.writeFileSync(path.join(from, 'host-inventory.json'), hostJson);
  const tool = elf('audio tool');
  const splitter = elf('stem splitter');
  const ffmpeg = elf('ffmpeg');
  const model = Buffer.from('synthetic model weights');
  fs.writeFileSync(path.join(from, 'sas-audio-tool'), tool, { mode: 0o755 });
  fs.writeFileSync(path.join(from, 'sas-stem-splitter'), splitter, { mode: 0o755 });
  fs.writeFileSync(path.join(from, 'ffmpeg'), ffmpeg, { mode: 0o755 });
  fs.writeFileSync(path.join(from, 'models', 'm.bin'), model);
  const payload = {
    schema: 'sas-linux-payload/1',
    selection: {
      target, studioCommit: COMMIT, layout: { wireRevision: '4.0', childPageBytes: 16384, frameHeaderBytes: 24 },
      core: { ...coreInventory, elf: { ...coreInventory.elf, installedPath: 'sas-core/x86_64/sas-core' }, buildIdPath: 'sas-core/x86_64/sas-core.build-id', inventorySha256: sha(coreJson) },
      hostChild: {
        commit: hostInventory.checkoutHead, profile: 'release', lockSha256: hostInventory.lockSha256, sourceTree: hostInventory.sourceTree, corePin: '7'.repeat(40),
        cargoFeatures: features, elf: { ...hostInventory.elf, installedPath: 'sas-core/x86_64/sas-host-child' }, inventorySha256: sha(hostJson),
      },
    },
    inputs: { coreBin: 'sas-core', coreBuildId: 'sas-core.build-id', coreInventory: 'core-inventory.json', hostBin: 'summoner-host', hostInventory: 'host-inventory.json' },
    natives: [
      { path: 'audio-tool/x86_64/sas-audio-tool', mode: '755', sha256: sha(tool), input: 'sas-audio-tool' },
      { path: 'ffmpeg/x86_64/ffmpeg', mode: '755', sha256: sha(ffmpeg), input: 'ffmpeg' },
      { path: 'stem-splitter/x86_64/sas-stem-splitter', mode: '755', sha256: sha(splitter), input: 'sas-stem-splitter' },
      { path: 'stem-splitter/models/htdemucs_ft/m.bin', mode: '644', sha256: sha(model), input: 'models/m.bin' },
    ],
  };
  return { from, app, payload: payload as unknown as Payload };
}

describe('the Linux x64 payload stage', () => {
  let dir = '';
  let f: Fixture;
  const ok = (): void => undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-payload-'));
    f = fixture(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  posixIt('stages every planned and native file with its pinned hash and mode, and records it', () => {
    const record = stage.stageLinuxPayload({ from: f.from, appRoot: f.app, payload: f.payload, checkBase: ok, platform: 'linux' });
    const files = stage.assertLinuxStage({ appRoot: f.app, payload: f.payload });
    expect(files).toEqual([
      'sas-core/x86_64/sas-core', 'sas-core/x86_64/sas-core.build-id', 'sas-core/x86_64/sas-host-child',
      'audio-tool/x86_64/sas-audio-tool', 'ffmpeg/x86_64/ffmpeg', 'stem-splitter/x86_64/sas-stem-splitter', 'stem-splitter/models/htdemucs_ft/m.bin',
    ]);
    expect(Object.keys(record.files)).toEqual(files);
    expect(fs.statSync(path.join(f.app, 'resources/sas-core/x86_64/sas-core')).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(f.app, 'resources/sas-core/x86_64/sas-core.build-id')).mode & 0o777).toBe(0o644);
    expect(fs.readdirSync(path.join(f.app, 'resources/sas-core/x86_64')).filter((n: string) => n.includes('staging'))).toEqual([]);
  });

  posixIt('checks that HEAD descends from the reviewed Studio base before anything is copied', () => {
    const seen: string[] = [];
    expect(() => stage.stageLinuxPayload({ from: f.from, appRoot: f.app, payload: f.payload, platform: 'linux', checkBase: (_root: string, commit: string): void => {
      seen.push(commit);
      throw new Error('not an ancestor');
    } })).toThrow('not an ancestor');
    expect(seen).toEqual([COMMIT]);
    expect(fs.readdirSync(path.join(f.app, 'resources'))).toEqual([]);
  });

  posixIt('refuses a native whose bytes differ from its pin, before staging', () => {
    fs.appendFileSync(path.join(f.from, 'sas-audio-tool'), 'x');
    expect(() => stage.stageLinuxPayload({ from: f.from, appRoot: f.app, payload: f.payload, checkBase: ok, platform: 'linux' })).toThrow('Input differs from the pinned SHA-256: sas-audio-tool');
    expect(fs.readdirSync(path.join(f.app, 'resources'))).toEqual([]);
  });

  posixIt('refuses a core input the planner rejects (its sidecar names another build)', () => {
    fs.writeFileSync(path.join(f.from, 'sas-core.build-id'), `${COMMIT.slice(0, 12)}-20261130T000000Z\n`);
    expect(() => stage.stageLinuxPayload({ from: f.from, appRoot: f.app, payload: f.payload, checkBase: ok, platform: 'linux' })).toThrow('build-ID sidecar');
  });

  posixIt('refuses a symlinked input', () => {
    fs.renameSync(path.join(f.from, 'sas-stem-splitter'), path.join(dir, 'real-splitter'));
    fs.symlinkSync(path.join(dir, 'real-splitter'), path.join(f.from, 'sas-stem-splitter'));
    expect(() => stage.stageLinuxPayload({ from: f.from, appRoot: f.app, payload: f.payload, checkBase: ok, platform: 'linux' })).toThrow();
  });

  posixIt('finds an extra file, a changed byte, a wrong mode and a changed record in a stage', () => {
    stage.stageLinuxPayload({ from: f.from, appRoot: f.app, payload: f.payload, checkBase: ok, platform: 'linux' });
    const res = (rel: string): string => path.join(f.app, 'resources', rel);
    const check = (): string[] => stage.assertLinuxStage({ appRoot: f.app, payload: f.payload });

    fs.writeFileSync(res('sas-core/x86_64/extra'), 'x');
    expect(check).toThrow('Unexpected file in the Linux payload: sas-core/x86_64/extra');
    fs.rmSync(res('sas-core/x86_64/extra'));

    fs.mkdirSync(res('sas-core/arm64'));
    fs.writeFileSync(res('sas-core/arm64/sas-core'), 'mac');
    expect(check).toThrow('Unexpected file in the Linux payload: sas-core/arm64/sas-core');
    fs.rmSync(res('sas-core/arm64'), { recursive: true });

    const tool = res('audio-tool/x86_64/sas-audio-tool');
    fs.chmodSync(tool, 0o644);
    expect(check).toThrow('mode 644, want 755');
    fs.chmodSync(tool, 0o755);

    const original = fs.readFileSync(tool);
    fs.appendFileSync(tool, 'x');
    expect(check).toThrow('differs from the selection: audio-tool/x86_64/sas-audio-tool');
    fs.writeFileSync(tool, original);

    const record = JSON.parse(fs.readFileSync(res(stage.RECORD), 'utf8')) as { studioCommit: string };
    fs.writeFileSync(res(stage.RECORD), JSON.stringify({ ...record, studioCommit: 'b'.repeat(40) }));
    expect(check).toThrow('The stage record differs from the payload');
  });

  posixIt('verifies the payload and control fields inside an extracted package', () => {
    stage.stageLinuxPayload({ from: f.from, appRoot: f.app, payload: f.payload, checkBase: ok, platform: 'linux' });
    const root = path.join(dir, 'pkg');
    fs.cpSync(path.join(f.app, 'resources'), path.join(root, 'opt', deb.LINUX_INSTALL_NAME, 'resources'), { recursive: true });
    const control = `Package: signals-and-sorcery\nArchitecture: amd64\nDepends: libgtk-3-0, ${deb.REQUIRED_DEPENDS.join(', ')}\n`;
    const row = (rel: string, mode: string, owner = 'root/root'): string => `${mode} ${owner}  1234 2026-12-01 19:23 ./opt/${deb.LINUX_INSTALL_NAME}/resources/${rel}`;
    const listingOf = (over: Record<string, string> = {}): string => [...[...stage.expectedFiles(f.payload)]
      .map(([rel, { mode }]: [string, { mode: number }]) => over[rel] ?? row(rel, mode === 0o755 ? '-rwxr-xr-x' : '-rw-r--r--')),
    ...serverRows(over)].join('\n');
    const listing = listingOf();
    const check = (text: string, list = listing): string[] => deb.assertDebContents({ root, control: text, listing: list, productName: deb.LINUX_INSTALL_NAME, payload: f.payload });

    expect(() => check(control, listingOf({ [`opt/${deb.LINUX_INSTALL_NAME}/sas-server`]: '' }))).toThrow(`does not contain opt/${deb.LINUX_INSTALL_NAME}/sas-server`);
    expect(() => check(control, listingOf({ 'usr/bin/sas': '' }))).toThrow('does not contain usr/bin/sas');
    expect(() => check(control, listingOf({ 'usr/lib/systemd/user/signals-and-sorcery.service': '' }))).toThrow('does not contain usr/lib/systemd/user/signals-and-sorcery.service');
    expect(() => check(control, listingOf({ [`opt/${deb.LINUX_INSTALL_NAME}/sas-server`]: `-rw-r--r-- root/root 1 2026-12-04 00:00 ./opt/${deb.LINUX_INSTALL_NAME}/sas-server` })))
      .toThrow('sas-server is -rw-r--r-- root/root in the package, want -rwxr-xr-x root/root');

    expect(check(control)).toHaveLength(7);
    expect(() => check(control, listingOf({ 'sas-core/x86_64/sas-core': row('sas-core/x86_64/sas-core', '-rwxrwxrwx') }))).toThrow('-rwxrwxrwx root/root in the package, want -rwxr-xr-x root/root');
    expect(() => check(control, listingOf({ 'sas-core/x86_64/sas-core.build-id': row('sas-core/x86_64/sas-core.build-id', '-rw-r--r--', 'fixture/fixture') }))).toThrow('fixture/fixture');
    expect(() => check(control, listingOf({ 'sas-core/x86_64/sas-core.build-id': row('sas-core/x86_64/sas-core.build-id', '-rw-r--r--', '1000/1000') }))).toThrow('1000/1000');
    // An archive that stores owners by number lists root as 0/0 (what electron-builder's fpm writes).
    expect(check(control, listingOf(Object.fromEntries([...stage.expectedFiles(f.payload)].map(([rel, { mode }]: [string, { mode: number }]) =>
      [rel, row(rel, mode === 0o755 ? '-rwxr-xr-x' : '-rw-r--r--', '0/0')]))))).toHaveLength(7);
    // Files only root can read (a tree made under umask 077): the app would not start for anybody else.
    const app = `opt/${deb.LINUX_INSTALL_NAME}/resources/app.asar.unpacked`;
    const extra = (mode: string, name: string): string => `${listing}\n${mode} root/root 1 2026-12-04 00:00 ./${app}/${name}`;
    expect(() => check(control, extra('-rw-------', 'index.js'))).toThrow(`cannot read 1 of the packaged files, such as ${app}/index.js (-rw-------)`);
    expect(() => check(control, extra('drwxr-x---', 'lib/'))).toThrow('cannot read 1 of the packaged files');
    expect(() => check(control, extra('drwxr--r--', 'lib/'))).toThrow('cannot read 1 of the packaged files');
    for (const [mode, name] of [['-rw-r--r--', 'index.js'], ['drwxr-xr-x', 'lib/'], ['-rwsr-xr-x', 'chrome-sandbox'], ['lrwxrwxrwx', 'a -> b']]) {
      expect(check(control, extra(mode, name)).length).toBeGreaterThan(0);
    }
    expect(() => check(control, listingOf({ 'audio-tool/x86_64/sas-audio-tool': '' }))).toThrow(`does not contain opt/${deb.LINUX_INSTALL_NAME}/resources/audio-tool/x86_64/sas-audio-tool`);
    expect(() => check(control.replace('amd64', 'arm64'))).toThrow('architecture is arm64');
    expect(() => check(control.replace('libgcc-s1 (>= 4.0), ', ''))).toThrow('does not depend on libgcc-s1 (>= 4.0)');
    fs.appendFileSync(path.join(root, 'opt', deb.LINUX_INSTALL_NAME, 'resources', 'sas-core', 'x86_64', 'sas-host-child'), 'x');
    expect(() => check(control)).toThrow('differs from the selection: sas-core/x86_64/sas-host-child');
  });

  posixIt('installs into a folder without spaces, its menu entry keeping the product name (E12)', () => {
    expect(deb.LINUX_INSTALL_NAME).toBe('signals-and-sorcery');
    expect(() => deb.assertDebContents({ root: dir, control: '', listing: '', productName: 'Signals & Sorcery', payload: f.payload }))
      .toThrow("has a space (Chromium's sandbox fallback cannot start it)");
    const root = path.join(dir, 'entry');
    const apps = path.join(root, 'usr', 'share', 'applications');
    fs.mkdirSync(apps, { recursive: true });
    fs.writeFileSync(path.join(apps, 'signals-and-sorcery.desktop'),
      '[Desktop Entry]\nName=Signals & Sorcery\nExec=/opt/signals-and-sorcery/signals-and-sorcery %U\nType=Application\n');
    expect(deb.desktopEntry(root)).toEqual({ file: 'signals-and-sorcery.desktop', name: 'Signals & Sorcery', exec: '/opt/signals-and-sorcery/signals-and-sorcery %U' });
    const control = `Package: signals-and-sorcery\nArchitecture: amd64\nDepends: ${deb.REQUIRED_DEPENDS.join(', ')}\n`;
    stage.stageLinuxPayload({ from: f.from, appRoot: f.app, payload: f.payload, checkBase: ok, platform: 'linux' });
    fs.cpSync(path.join(f.app, 'resources'), path.join(root, 'opt', deb.LINUX_INSTALL_NAME, 'resources'), { recursive: true });
    const listing = [...[...stage.expectedFiles(f.payload)].map(([rel, { mode }]: [string, { mode: number }]) =>
      `${mode === 0o755 ? '-rwxr-xr-x' : '-rw-r--r--'} root/root  1 2026-12-04 00:00 ./opt/${deb.LINUX_INSTALL_NAME}/resources/${rel}`), ...serverRows()].join('\n');
    const check = (displayName: string): string[] => deb.assertDebContents({ root, control, listing, productName: deb.LINUX_INSTALL_NAME, displayName, payload: f.payload });
    expect(check('Signals & Sorcery')).toHaveLength(7);
    expect(() => check('signals-and-sorcery')).toThrow('is named Signals & Sorcery, want signals-and-sorcery');
    fs.writeFileSync(path.join(apps, 'signals-and-sorcery.desktop'), '[Desktop Entry]\nName=Signals & Sorcery\nExec="/opt/Signals & Sorcery/signals-and-sorcery" %U\n');
    expect(() => check('Signals & Sorcery')).toThrow('not from /opt/signals-and-sorcery');
  });

  posixIt('verifies an extracted AppImage: payload, menu name, the sandbox guard packaged, nothing else turning the sandbox off', async () => {
    expect(appimage.APPIMAGE_TOOLSET).not.toBe('0.0.0'); // the legacy FUSE2 toolset forces --no-sandbox into the menu entry
    stage.stageLinuxPayload({ from: f.from, appRoot: f.app, payload: f.payload, checkBase: ok, platform: 'linux' });
    const root = path.join(dir, 'squashfs-root');
    fs.cpSync(path.join(f.app, 'resources'), path.join(root, 'resources'), { recursive: true });
    const packMain = async (text: string): Promise<void> => {
      const src = path.join(dir, `asar-src-${crypto.randomUUID()}`);
      fs.mkdirSync(path.join(src, 'dist', 'main'), { recursive: true });
      fs.writeFileSync(path.join(src, 'dist', 'main', 'main-entry.js'), text);
      await asar.createPackage(src, path.join(root, 'resources', 'app.asar'));
      await wholeAsar(path.join(root, 'resources', 'app.asar'));
    };
    const guarded = 'const refusal = (0, appimage_sandbox_guard_1.appImageSandboxRefusal)(process.platform, process.env, x);';
    await packMain(guarded);
    const desktop = (exec: string, name = 'Signals & Sorcery'): void =>
      fs.writeFileSync(path.join(root, 'signals-and-sorcery.desktop'), `[Desktop Entry]\nName=${name}\nExec=${exec}\n`);
    // electron-builder's AppRun: --no-sandbox only through its user-namespace probe.
    const probe = '#!/bin/bash\n# we prefer ... --no-sandbox ... rather than crash\nfor arg in "${args[@]}" ; do\n  if [ "$arg" = --no-sandbox ] ; then\n    HAVE_NO_SANDBOX=1\n  fi\ndone\n' +
      'if [ $HAVE_NO_SANDBOX -eq 0 ] && ! unshare -Ur true 2>/dev/null ; then\n  NO_SANDBOX=(--no-sandbox)\nfi\nexec "$BIN" "${NO_SANDBOX[@]}" "${args[@]}"\n';
    fs.writeFileSync(path.join(root, 'AppRun'), probe);
    desktop('AppRun %U');
    const check = (): string[] => appimage.assertAppImageContents({ root, displayName: 'Signals & Sorcery', payload: f.payload });
    expect(check()).toHaveLength(7);
    desktop('AppRun --no-sandbox %U');
    expect(check).toThrow("menu entry turns Chromium's sandbox off");
    desktop('AppRun %U', 'signals-and-sorcery');
    expect(check).toThrow('named signals-and-sorcery, want Signals & Sorcery');
    desktop('AppRun %U');
    fs.writeFileSync(path.join(root, 'AppRun'), probe.replace('exec "$BIN" "${NO_SANDBOX[@]}"', 'exec "$BIN" --no-sandbox'));
    expect(check).toThrow('AppRun turns Chromium\'s sandbox off (--no-sandbox): exec "$BIN" --no-sandbox');
    fs.writeFileSync(path.join(root, 'AppRun'), probe);
    await packMain('// a main without the guard\n');
    expect(check).toThrow('does not run the AppImage sandbox guard');
    await packMain(guarded);
    fs.chmodSync(path.join(root, 'resources', 'sas-core', 'x86_64', 'sas-core'), 0o777);
    expect(check).toThrow('has mode 777, want 755');
  });

  it('the maintainer scripts are electron-builder\'s own, verbatim, plus the memory-lock block (E12, D-861)', () => {
    const app = path.join(__dirname, '..', '..');
    for (const name of ['after-install.tpl', 'after-remove.tpl']) {
      const ours = fs.readFileSync(path.join(app, 'build', 'linux', name), 'utf8');
      const upstream = fs.readFileSync(path.join(app, 'node_modules', 'app-builder-lib', 'templates', 'linux', name), 'utf8');
      expect(ours.startsWith(upstream)).toBe(true);
      expect(ours.slice(upstream.length)).toContain('--- Signals & Sorcery (E12)');
      // Only electron-builder's own macros: the block's shell variables must not look like ${macro}.
      expect(ours.slice(upstream.length)).not.toMatch(/\$\{[a-zA-Z]+\}/);
    }
    const postinst = fs.readFileSync(path.join(app, 'build', 'linux', 'after-install.tpl'), 'utf8');
    const postrm = fs.readFileSync(path.join(app, 'build', 'linux', 'after-remove.tpl'), 'utf8');
    expect(() => deb.assertMaintainerScripts(postinst, postrm)).not.toThrow();
    expect(() => deb.assertMaintainerScripts(postinst.replace("'@audio - memlock unlimited'", "''"), postrm)).toThrow('memory-lock limit');
    expect(() => deb.assertMaintainerScripts(postinst, postrm.replace('rm -f /etc/security', 'true /etc/security'))).toThrow('postrm');
    expect(deb.LIMITS_FILE).toBe('/etc/security/limits.d/95-signals-and-sorcery.conf');
    expect(() => deb.assertMaintainerScripts(postinst.replace("'LimitMEMLOCK=4G'", "''"), postrm)).toThrow('user manager drop-in');
    expect(() => deb.assertMaintainerScripts(postinst, postrm.replace(`rm -f ${deb.DROPIN_FILE}`, 'true'))).toThrow('drop-in');
    expect(deb.DROPIN_FILE).toBe('/etc/systemd/system/user@.service.d/90-signals-and-sorcery.conf');
  });

  it('reads multi-line control fields', () => {
    expect(deb.controlFields('Package: x\nDescription: one\n two\nArchitecture: amd64\n')).toEqual({ Package: 'x', Description: 'one\ntwo', Architecture: 'amd64' });
  });
});

describe('the Linux payload guards', () => {
  posixIt('refuses to stage off Linux, before touching the existing stage', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-payload-mac-'));
    try {
      const g = fixture(dir);
      const macStage = path.join(g.app, 'resources', 'sas-core', 'arm64', 'sas-core');
      fs.mkdirSync(path.dirname(macStage), { recursive: true });
      fs.writeFileSync(macStage, 'the macOS stage');
      expect(() => stage.stageLinuxPayload({ from: g.from, appRoot: g.app, payload: g.payload, checkBase: (): void => undefined, platform: 'darwin' })).toThrow('stages on Linux only (this is darwin)');
      expect(fs.readFileSync(macStage, 'utf8')).toBe('the macOS stage');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the archive listing, paths with spaces included', () => {
    expect(deb.debListing('drwxr-xr-x root/root         0 2026-12-01 19:23 ./opt/Signals & Sorcery/\n-rwxr-xr-x root/root  20620056 2026-12-01 19:23 ./opt/Signals & Sorcery/resources/sas-core/x86_64/sas-core\n'))
      .toEqual({ 'opt/Signals & Sorcery/': { mode: 'drwxr-xr-x', owner: 'root/root' }, 'opt/Signals & Sorcery/resources/sas-core/x86_64/sas-core': { mode: '-rwxr-xr-x', owner: 'root/root' } });
  });

  it('derives the libc6 floor from the highest GLIBC version the ELFs require, and reads the declared one', () => {
    const a = '0000000000000000      DF *UND*  0000000000000000 (GLIBC_2.2.5) malloc\n0000 DF *UND* 0000 (GLIBC_2.34) __libc_start_main\n';
    const b = '0000 DF *UND* 0000 (GLIBC_2.17) clock_gettime\n0000 DF *UND* 0000 (GLIBC_2.32) pthread_attr_setsigmask_np\n';
    expect(deb.glibcFloor([a, b])).toBe('2.34');
    expect(deb.glibcFloor(['(GLIBC_2.9) a', '(GLIBC_2.10) b'])).toBe('2.10');
    expect(() => deb.glibcFloor(['no versions'])).toThrow('No GLIBC symbol versions');
    expect(deb.declaredLibcFloor({ build: { deb: { fpm: ['--depends=libblas3 | libblas.so.3', '--depends=libc6 (>= 2.34)'] } } })).toBe('2.34');
    expect(() => deb.declaredLibcFloor({ build: { deb: { fpm: [] } } })).toThrow('no libc6 floor');
  });

  it('reads the NEEDED libraries and the declared Debian dependencies', () => {
    const core = 'Dynamic Section:\n  NEEDED               libasound.so.2\n  NEEDED               libc.so.6\n  SONAME x\n';
    const split = '  NEEDED               libblas.so.3\n  NEEDED               libstdc++.so.6\n';
    expect([...deb.neededLibs([core, split])].sort()).toEqual(['libasound.so.2', 'libblas.so.3', 'libc.so.6', 'libstdc++.so.6']);
    expect(deb.declaredDepends({ build: { deb: { fpm: ['--depends=libasound2t64 | libasound2', '--other=x'] } } })).toEqual(['libasound2t64 | libasound2']);
  });

  it('every library a payload ELF needs is a base library or a declared dependency; an unmapped one fails', () => {
    const elf = (...needed: string[]): string => needed.map(n => `  NEEDED               ${n}`).join('\n');
    const core = elf('libasound.so.2', 'libgcc_s.so.1', 'libm.so.6', 'libc.so.6', 'ld-linux-x86-64.so.2');
    const split = elf('libstdc++.so.6', 'libc.so.6');
    const all = ['libasound2t64 | libasound2'];
    expect(deb.neededDependsProblem([core, split], all)).toBeNull();
    // #267: the Linux splitter links no BLAS (Eigen x86-64-v3); a payload ELF that links libblas.so.3 again is refused.
    expect(deb.neededDependsProblem([elf('libblas.so.3', 'libc.so.6')], all)).toContain('libblas.so.3, which maps to no Debian dependency');
    // D-868: the static ffmpeg links glibc's libmvec, which ships in libc6: a base library, no dependency to declare.
    const ffmpeg = '  NEEDED               libmvec.so.1\n  NEEDED               libm.so.6\n  NEEDED               libc.so.6\n';
    expect(deb.neededDependsProblem([ffmpeg], [])).toBeNull();
    expect(deb.neededDependsProblem([core], [])).toContain('libasound.so.2; package.json build.deb.fpm does not declare --depends=libasound2t64 | libasound2');
    expect(deb.neededDependsProblem([elf('libjack.so.0')], all)).toContain('libjack.so.0, which maps to no Debian dependency');
  });

  it('the release package declares every dependency LIB_DEPENDS maps (the core needs libasound.so.2)', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../../package.json') as unknown;
    const declared = deb.declaredDepends(pkg);
    for (const dep of Object.values(deb.LIB_DEPENDS)) expect(declared).toContain(dep);
    for (const dep of deb.REQUIRED_DEPENDS) expect(declared).toContain(dep);
    expect(deb.LIB_DEPENDS['libasound.so.2']).toBe('libasound2t64 | libasound2');
  });

  it('the declared libc6 floor in package.json is the one the release check enforces', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../../package.json') as unknown;
    expect(deb.declaredLibcFloor(pkg)).toBe('2.34');
  });

  it('builds the verifier arguments from a capture receipt', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-core-receipt-'));
    try {
      const w = (name: string, text: string | Buffer): void => fs.writeFileSync(path.join(dir, name), text);
      const commit = 'd'.repeat(40);
      w('source-before', `${commit}\n${'e'.repeat(40)}\n`);
      w('source-after', `${commit}\n${'e'.repeat(40)}\n`);
      const inputs = `${'1'.repeat(64)}  Cargo.lock\n${'2'.repeat(64)}  tools/build-production.sh\n`;
      w('inputs-before', inputs);
      w('inputs-after', inputs);
      w('outputs.sha256', `${'3'.repeat(64)}  sas-core\n${'4'.repeat(64)}  sas-core.build-id\n`);
      w('cargo.sha256', `${'5'.repeat(64)}  cargo.jsonl\n`);
      w('build-id', `${commit.slice(0, 12)}-20261201T000000Z\n`);
      w('argv.nul', Buffer.from(['cargo', 'build', '--release'].join('\0') + '\0'));
      const r = inventory.captureFromReceipt({ source: '/source/core', target: '/lab/target', receipt: dir, commit });
      expect(r.tree).toBe('e'.repeat(40));
      expect(r.args.expected).toEqual({ commit, lockSha256: '1'.repeat(64), recipeSha256: '2'.repeat(64) });
      expect(r.args.capture.source).toEqual({ root: '/source/core', commit, lockSha256: '1'.repeat(64), recipeSha256: '2'.repeat(64), cleanBefore: true, cleanAfter: true });
      expect(r.args.capture.invocation).toEqual({ targetDir: '/lab/target', rustcHost: 'x86_64-unknown-linux-gnu', buildId: `${commit.slice(0, 12)}-20261201T000000Z`, argv: ['cargo', 'build', '--release'] });
      expect(r.args.capture.outputs).toEqual({ cargoMessagesSha256: '5'.repeat(64), elfSha256: '3'.repeat(64), buildIdSha256: '4'.repeat(64) });
      w('inputs-after', inputs.replace('1'.repeat(64), '9'.repeat(64)));
      expect(inventory.captureFromReceipt({ source: '/s', target: '/t', receipt: dir, commit }).args.capture.source.cleanAfter).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The pins belong to the release that is built from them; a public copy of the source does not carry the file.
const pinned = fs.existsSync(path.resolve(__dirname, '../linux-payload.json'));
describe('the committed Linux x64 payload', () => {
  (pinned ? it : it.skip)('pins every file once, by SHA-256, at the Studio resource paths', () => {
    const payload = stage.loadPayload();
    const files = stage.expectedFiles(payload);
    expect([...files.keys()]).toEqual([
      'sas-core/x86_64/sas-core', 'sas-core/x86_64/sas-core.build-id', 'sas-core/x86_64/sas-host-child',
      'audio-tool/x86_64/sas-audio-tool', 'ffmpeg/x86_64/ffmpeg', 'stem-splitter/x86_64/sas-stem-splitter',
      // D-871: Linux runs htdemucs (one model); the four htdemucs_ft weights are macOS-only.
      'stem-splitter/models/htdemucs/ggml-model-htdemucs-4s-f16.bin',
    ]);
    for (const { sha256 } of files.values()) expect(sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(payload.selection.studioCommit).toMatch(/^[a-f0-9]{40}$/);
  });
});
