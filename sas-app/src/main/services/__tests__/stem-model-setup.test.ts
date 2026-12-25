import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { contextBridge } from 'electron';
import { registerSetupSystemHandlers } from '../../handlers/setup-system';
import { StemSplitterInstallerService } from '../stem-splitter-installer';
import { runStemModelCommand, stemModelCommand } from '../../stem-model-command';
import { StemSplitterCapability, type StemModelDescriptor } from '../stem-splitter-capability';

const mockHandlers = new Map<string, () => unknown>();
jest.mock('electron', () => ({
  app: { isPackaged: true },
  ipcMain: { handle: (channel: string, handler: () => unknown): void => { mockHandlers.set(channel, handler); } },
  ipcRenderer: { on: jest.fn(),
    send: jest.fn(),
    invoke: (channel: string): Promise<unknown> => Promise.resolve(mockHandlers.get(channel)?.()),
  },
  contextBridge: { exposeInMainWorld: jest.fn() },
}));
jest.mock('../../surge-manager', () => ({ surgeManager: {} }));
jest.mock('../analytics', () => ({}));
jest.mock('electron-store', () => jest.fn());

const filename = 'ggml-model-htdemucs-4s-f16.bin';
const payload = Buffer.from('synthetic weight fixture');

describe('verified stem model setup', () => {
  let scratch: string;
  let userData: string;
  let bundled: string;
  let descriptor: StemModelDescriptor & { source: string };

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stem-model-setup-'));
    userData = path.join(scratch, 'userdata');
    bundled = path.join(scratch, 'bundled', 'htdemucs');
    descriptor = {
      filename,
      bytes: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
      source: path.join(scratch, 'fixture.bin'),
    };
    fs.writeFileSync(descriptor.source, payload);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  function finalDir(): string {
    return path.join(userData, 'stem-models', descriptor.sha256);
  }

  it('installs exactly once for overlapping callers and resolves the installed model in a fresh instance', async () => {
    const capability = new StemSplitterCapability(userData, bundled, descriptor);
    expect(await capability.status()).toEqual({ state: 'missing', installable: true });
    const installing = capability.install();
    expect(capability.install()).toBe(installing);
    expect(await capability.status()).toEqual({ state: 'missing', installable: true });
    await expect(installing).resolves.toEqual({ state: 'ready', source: 'installed' });
    expect(fs.readdirSync(finalDir())).toEqual([filename]);
    expect(fs.readFileSync(path.join(finalDir(), filename))).toEqual(payload);
    const fresh = new StemSplitterCapability(userData, bundled, descriptor);
    expect(await fresh.modelPath()).toBe(finalDir());
    fs.unlinkSync(descriptor.source);
    await expect(fresh.install()).resolves.toEqual({ state: 'ready', source: 'installed' });
  });

  it('coalesces and cancels install during the installed model check, then retries', async () => {
    const capability = new StemSplitterCapability(userData, bundled, descriptor);
    await expect(capability.install()).resolves.toEqual({ state: 'ready', source: 'installed' });
    const { promises } = jest.requireActual<typeof fs>('fs');
    const open = promises.open;
    let reportOpen!: (handle: Awaited<ReturnType<typeof open>>) => void;
    let releaseOpen!: () => void;
    const opened = new Promise<Awaited<ReturnType<typeof open>>>(resolve => { reportOpen = resolve; });
    const release = new Promise<void>(resolve => { releaseOpen = resolve; });
    jest.spyOn(promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      reportOpen(handle);
      await release;
      return handle;
    });

    const installing = capability.install();
    try {
      const handle = await Promise.race([opened, installing]);
      expect(handle).toHaveProperty('close');
      if (!('close' in handle)) throw new Error('Install finished before the file check');
      const close = jest.spyOn(handle, 'close');
      expect(capability.install()).toBe(installing);
      expect(capability.cancel()).toBe(true);
      expect(capability.cancel()).toBe(false);
      releaseOpen();
      await expect(installing).resolves.toEqual({ state: 'cancelled' });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      releaseOpen();
      await installing;
    }
    expect(fs.readdirSync(finalDir())).toEqual([filename]);
    fs.unlinkSync(descriptor.source);
    await expect(capability.install()).resolves.toEqual({ state: 'ready', source: 'installed' });
  });

  it('rejects same-size corruption on warm lookup and after restart, then reinstalls', async () => {
    const capability = new StemSplitterCapability(userData, bundled, descriptor);
    await expect(capability.install()).resolves.toEqual({ state: 'ready', source: 'installed' });
    expect(await capability.status()).toEqual({ state: 'ready', source: 'installed' });
    const installed = path.join(finalDir(), filename);
    const splitSelection = new StemSplitterCapability(userData, bundled, descriptor);
    expect(await splitSelection.modelPath()).toBe(finalDir());

    const filesystem = jest.requireActual<typeof fs>('fs');
    const { promises } = filesystem;
    const { lstat, open } = promises;
    const original = await lstat(installed, { bigint: true });
    fs.writeFileSync(installed, Buffer.alloc(payload.length, 1));

    // A same-tick rewrite can expose the original stat tuple on a real filesystem.
    const pathStat = jest.spyOn(promises, 'lstat').mockImplementation(async (file, options) =>
      file === installed && options?.bigint ? original : lstat(file, options));
    const descriptorOpen = jest.spyOn(promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === installed) jest.spyOn(handle, 'stat').mockResolvedValue(original);
      return handle;
    });
    const restarted = new StemSplitterCapability(userData, bundled, descriptor);
    try {
      expect([await capability.status(), await splitSelection.modelPath()]).toEqual([
        { state: 'missing', installable: true }, bundled,
      ]);
      expect(await restarted.status()).toEqual({ state: 'missing', installable: true });
      expect(await restarted.modelPath()).toBe(bundled);
    } finally {
      descriptorOpen.mockRestore();
      pathStat.mockRestore();
    }
    await expect(restarted.install()).resolves.toEqual({ state: 'ready', source: 'installed' });
    expect(fs.readFileSync(installed)).toEqual(payload);
    expect(await restarted.modelPath()).toBe(finalDir());
  });

  it('uses the bundled fallback when a cold installed model has a bad digest', async () => {
    const capability = new StemSplitterCapability(userData, bundled, descriptor);
    await capability.install();
    const installed = path.join(finalDir(), filename);
    fs.writeFileSync(installed, Buffer.alloc(payload.length, 1));
    fs.mkdirSync(bundled, { recursive: true });
    fs.writeFileSync(path.join(bundled, filename), payload);
    const restarted = new StemSplitterCapability(userData, bundled, descriptor);
    expect(await restarted.status()).toEqual({ state: 'ready', source: 'bundled' });
    expect(await restarted.modelPath()).toBe(bundled);
  });

  it('retains a legacy packaged model when no approved descriptor is configured', async () => {
    const capability = new StemSplitterCapability(userData, bundled);
    expect(await capability.status()).toEqual({ state: 'missing', installable: false });
    await expect(capability.install()).resolves.toEqual({ state: 'unavailable' });
    fs.mkdirSync(bundled, { recursive: true });
    fs.writeFileSync(path.join(bundled, filename), payload);
    expect(await capability.modelPath()).toBe(bundled);
    expect(await capability.status()).toEqual({ state: 'ready', source: 'bundled' });
    await expect(capability.install()).resolves.toEqual({ state: 'ready', source: 'bundled' });
    expect(fs.existsSync(userData)).toBe(false);
  });

  it('refuses unsupported platforms and unapproved descriptor fields without touching the destination', async () => {
    const unsupported = new StemSplitterCapability(userData, bundled, descriptor, false);
    expect(await unsupported.status()).toEqual({ state: 'unsupported' });
    await expect(unsupported.install()).resolves.toEqual({ state: 'unavailable' });
    for (const invalid of [
      { ...descriptor, filename: '../escape.bin' },
      { ...descriptor, sha256: '../escape' },
      { ...descriptor, bytes: -1 },
      { ...descriptor, source: 'relative.bin' },
    ]) {
      await expect(new StemSplitterCapability(userData, bundled, invalid).install())
        .resolves.toEqual({ state: 'unavailable' });
    }
    expect(fs.existsSync(userData)).toBe(false);
  });

  it('only offers a descriptor with credential-free HTTPS and exact same-origin redirect pins', async () => {
    const url = 'https://127.0.0.1:12631/model';
    const pinned = new StemSplitterCapability(userData, bundled, {
      ...descriptor,
      source: { url, redirects: ['https://127.0.0.1:12631/blob'] },
    });
    expect(await pinned.status()).toEqual({ state: 'missing', installable: true });

    for (const source of [
      { url: 'http://127.0.0.1:12631/model' },
      { url: 'https://user:pass@127.0.0.1:12631/model' },
      { url: url + '#fragment' },
      { url, redirects: ['https://127.0.0.1:12632/blob'] },
      { url, redirects: ['http://127.0.0.1:12631/blob'] },
      { url, redirects: [1, 2, 3, 4].map(id => `${url}/${id}`) },
    ]) {
      const capability = new StemSplitterCapability(userData, bundled, { ...descriptor, source });
      expect(await capability.status()).toEqual({ state: 'missing', installable: false });
      await expect(capability.install()).resolves.toEqual({ state: 'unavailable' });
    }
    expect(fs.existsSync(userData)).toBe(false);
  });

  it('refuses wrong size and same-length corrupt bytes, then retries the exact same pin', async () => {
    const capability = new StemSplitterCapability(userData, bundled, descriptor);
    fs.writeFileSync(descriptor.source, Buffer.alloc(payload.length + 1, 1));
    await expect(capability.install()).resolves.toEqual({
      state: 'failed', error: 'The stem model has the wrong file size.',
    });
    expect(fs.existsSync(userData)).toBe(false);
    fs.writeFileSync(descriptor.source, Buffer.alloc(payload.length, 1));
    await expect(capability.install()).resolves.toEqual({
      state: 'failed', error: 'The stem model could not be verified.',
    });
    expect(fs.readdirSync(finalDir())).toEqual([]);
    expect(await capability.status()).toEqual({ state: 'missing', installable: true });
    fs.writeFileSync(descriptor.source, payload);
    await expect(capability.install()).resolves.toEqual({ state: 'ready', source: 'installed' });
  });

  it('refuses a symlinked app data root before creating any model paths', async () => {
    const outside = path.join(scratch, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, userData, 'junction');
    const capability = new StemSplitterCapability(userData, bundled, descriptor);
    await expect(capability.install()).resolves.toEqual({
      state: 'failed', error: 'The app data directory is unavailable.',
    });
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('never stages through an existing symlink inside the install root', async () => {
    fs.mkdirSync(userData);
    const outside = path.join(scratch, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(userData, 'stem-models'), 'junction');
    const capability = new StemSplitterCapability(userData, bundled, descriptor);
    await expect(capability.install()).resolves.toEqual({
      state: 'failed', error: 'The stem model directory is unavailable.',
    });
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.unlinkSync(path.join(userData, 'stem-models'));
    fs.mkdirSync(path.dirname(finalDir()));
    fs.symlinkSync(outside, finalDir(), 'junction');
    await expect(capability.install()).resolves.toEqual({
      state: 'failed', error: 'The stem model version directory is unavailable.',
    });
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  async function exposedModelSetup() {
    const { log, info, warn, error } = console;
    try {
      await import('../../../preload/index');
    } finally {
      Object.assign(console, { log, info, warn, error });
    }
    const api: unknown = jest.mocked(contextBridge.exposeInMainWorld).mock.calls
      .find(([name]) => name === 'electronAPI')?.[1];
    if (!api || typeof api !== 'object' || !('setup' in api)
      || !api.setup || typeof api.setup !== 'object') throw new Error('Setup API was not exposed');
    const setup = api.setup;
    if (!('checkStemModel' in setup) || typeof setup.checkStemModel !== 'function'
      || !('installStemModel' in setup) || typeof setup.installStemModel !== 'function'
      || !('cancelStemModelInstall' in setup) || typeof setup.cancelStemModelInstall !== 'function') {
      throw new Error('Stem model methods were not exposed');
    }
    return {
      checkStemModel: setup.checkStemModel,
      installStemModel: setup.installStemModel,
      cancelStemModelInstall: setup.cancelStemModelInstall,
    };
  }

  it('routes the actual preload and main setup handlers through cancel and retry', async () => {
    const capability = new StemSplitterCapability(userData, bundled, descriptor);
    jest.spyOn(StemSplitterInstallerService, 'checkModel').mockImplementation(() => capability.status());
    jest.spyOn(StemSplitterInstallerService, 'installModel').mockImplementation(() => capability.install());
    jest.spyOn(StemSplitterInstallerService, 'cancelModelInstall').mockImplementation(() => capability.cancel());
    registerSetupSystemHandlers();

    const setup = await exposedModelSetup();
    await expect(setup.checkStemModel()).resolves.toEqual({ state: 'missing', installable: true });
    const installing = setup.installStemModel();
    await expect(setup.cancelStemModelInstall()).resolves.toBe(true);
    await expect(installing).resolves.toEqual({ state: 'cancelled' });
    expect(fs.existsSync(path.join(finalDir(), filename))).toBe(false);
    await expect(setup.installStemModel()).resolves.toEqual({ state: 'ready', source: 'installed' });
  });

  it.each([false, true])('agrees across preload IPC and headless commands with descriptor enabled %s', async (enabled) => {
    const capability = new StemSplitterCapability(userData, bundled, enabled ? descriptor : undefined);
    jest.spyOn(StemSplitterInstallerService, 'checkModel').mockImplementation(() => capability.status());
    jest.spyOn(StemSplitterInstallerService, 'installModel').mockImplementation(() => capability.install());
    jest.spyOn(StemSplitterInstallerService, 'cancelModelInstall').mockImplementation(() => capability.cancel());
    registerSetupSystemHandlers();
    const setup = await exposedModelSetup();
    const signals = new EventEmitter();
    const headless = StemSplitterInstallerService;
    const filesystem = jest.requireActual<typeof fs>('fs');
    const transfers = jest.spyOn(filesystem, 'createReadStream');
    const missing = { state: 'missing', installable: enabled };

    await expect(setup.checkStemModel()).resolves.toEqual(missing);
    await expect(runStemModelCommand('status', headless, signals)).resolves.toEqual({ result: missing, exitCode: 0 });
    expect(fs.existsSync(userData)).toBe(false);
    expect(transfers).not.toHaveBeenCalled();

    if (!enabled) {
      const unavailable = { state: 'unavailable' };
      await expect(setup.installStemModel()).resolves.toEqual(unavailable);
      await expect(runStemModelCommand('install', headless, signals)).resolves.toEqual({ result: unavailable, exitCode: 1 });
      expect(fs.existsSync(userData)).toBe(false);
      expect(transfers).not.toHaveBeenCalled();
      return;
    }

    const ready = { state: 'ready', source: 'installed' };
    await expect(setup.installStemModel()).resolves.toEqual(ready);
    expect(fs.readFileSync(path.join(finalDir(), filename))).toEqual(payload);
    expect(transfers.mock.calls.filter(([input]) => input === descriptor.source)).toHaveLength(1);
    fs.unlinkSync(descriptor.source);
    await expect(runStemModelCommand('status', headless, signals)).resolves.toEqual({ result: ready, exitCode: 0 });
    await expect(runStemModelCommand('install', headless, signals)).resolves.toEqual({ result: ready, exitCode: 0 });
    expect(transfers.mock.calls.filter(([input]) => input === descriptor.source)).toHaveLength(1);
  });

  it('removes the failed transfer and retries the exact pin from a fresh headless client', async () => {
    const client = (capability: StemSplitterCapability) => ({
      checkModel: () => capability.status(),
      installModel: () => capability.install(),
      cancelModelInstall: () => capability.cancel(),
    });
    const signals = new EventEmitter();
    const fileSystem = jest.requireActual<typeof fs>('fs');
    const open = jest.spyOn(fileSystem, 'createReadStream').mockImplementationOnce(() => {
      const stream = Readable.from((async function* () {
        yield payload.subarray(0, 1);
        throw new Error('Synthetic connection lost');
      })());
      return stream as unknown as fs.ReadStream;
    });
    const failed = client(new StemSplitterCapability(userData, bundled, descriptor));
    await expect(runStemModelCommand('install', failed, signals)).resolves.toEqual({
      result: { state: 'failed', error: 'Synthetic connection lost' }, exitCode: 1,
    });
    expect(open).toHaveBeenCalledWith(descriptor.source);
    expect(fs.readdirSync(finalDir())).toEqual([]);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    open.mockRestore();

    const retry = client(new StemSplitterCapability(userData, bundled, descriptor));
    await expect(runStemModelCommand('status', retry, signals)).resolves.toEqual({
      result: { state: 'missing', installable: true }, exitCode: 0,
    });
    await expect(runStemModelCommand('install', retry, signals)).resolves.toEqual({
      result: { state: 'ready', source: 'installed' }, exitCode: 0,
    });
    expect(fs.readdirSync(finalDir())).toEqual([filename]);
    expect(fs.readFileSync(path.join(finalDir(), filename))).toEqual(payload);
  });

  it('waits for a program that holds the new model on Windows, and retries the same headless model pin when it does not let go', async () => {
    const client = (capability: StemSplitterCapability) => ({
      checkModel: () => capability.status(),
      installModel: () => capability.install(),
      cancelModelInstall: () => capability.cancel(),
    });
    const signals = new EventEmitter();
    const fileSystem = jest.requireActual<typeof fs>('node:fs');
    const renameSync = fileSystem.renameSync;
    const destination = path.join(finalDir(), filename);
    const observed: Array<{ staged: Buffer; destinationExisted: boolean }> = [];
    const sharingViolation = Object.assign(new Error('Synthetic Windows rename refusal'), { code: 'EPERM' });
    const rename = jest.spyOn(fileSystem, 'renameSync').mockImplementation((from, to) => {
      if (typeof from === 'string' && to === destination
        && path.basename(from) === filename
        && path.dirname(path.dirname(from)) === finalDir()
        && path.basename(path.dirname(from)).startsWith('.install-')) {
        observed.push({ staged: fs.readFileSync(from), destinationExisted: fs.existsSync(destination) });
        throw sharingViolation;
      }
      return renameSync(from, to);
    });

    const first = new StemSplitterCapability(userData, bundled, descriptor);
    await expect(runStemModelCommand('install', client(first), signals)).resolves.toEqual({
      result: { state: 'failed', error: sharingViolation.message },
      exitCode: 1,
    });
    expect(observed).toEqual(Array(process.platform === 'win32' ? 6 : 1).fill({ staged: payload, destinationExisted: false }));
    expect(fs.readdirSync(finalDir())).toEqual([]);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    rename.mockRestore();

    const retry = new StemSplitterCapability(userData, bundled, descriptor);
    await expect(runStemModelCommand('status', client(retry), signals)).resolves.toEqual({
      result: { state: 'missing', installable: true },
      exitCode: 0,
    });
    await expect(runStemModelCommand('install', client(retry), signals)).resolves.toEqual({
      result: { state: 'ready', source: 'installed' },
      exitCode: 0,
    });
    expect(fs.readdirSync(finalDir())).toEqual([filename]);
    expect(createHash('sha256').update(fs.readFileSync(destination)).digest('hex')).toBe(descriptor.sha256);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);

    fs.unlinkSync(descriptor.source);
    const reopened = new StemSplitterCapability(userData, bundled, descriptor);
    await expect(runStemModelCommand('status', client(reopened), signals)).resolves.toEqual({
      result: { state: 'ready', source: 'installed' },
      exitCode: 0,
    });
  }, 15_000);

  it('supports headless status, interrupt, cleanup and retry through the same installer', async () => {
    expect(stemModelCommand(['studio', '--stem-model=status'])).toBe('status');
    expect(stemModelCommand(['studio', '--stem-model=install'])).toBe('install');
    expect(stemModelCommand(['studio', '--stem-model=install', '--stem-model=status'])).toBe('invalid');
    expect(stemModelCommand(['studio', '--stem-model=unknown'])).toBe('invalid');
    expect(stemModelCommand(['studio', '--server'])).toBeUndefined();
    const capability = new StemSplitterCapability(userData, bundled, descriptor);
    const setup = {
      checkModel: () => capability.status(),
      installModel: () => capability.install(),
      cancelModelInstall: () => capability.cancel(),
    };
    const signals = new EventEmitter();
    await expect(runStemModelCommand('status', setup, signals)).resolves.toEqual({
      result: { state: 'missing', installable: true }, exitCode: 0,
    });
    const fileSystem = jest.requireActual<typeof fs>('fs');
    const createWriteStream = fileSystem.createWriteStream;
    let reportTransfer!: () => void;
    const transferStarted = new Promise<void>(resolve => { reportTransfer = resolve; });
    jest.spyOn(fileSystem, 'createWriteStream').mockImplementationOnce((...args) => {
      const stream = createWriteStream(...args);
      reportTransfer();
      return stream;
    });
    const installing = runStemModelCommand('install', setup, signals);
    expect(await Promise.race([transferStarted.then(() => 'started'), installing])).toBe('started');
    signals.emit('SIGINT');
    await expect(installing).resolves.toEqual({ result: { state: 'cancelled' }, exitCode: 130 });
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
    expect(fs.readdirSync(finalDir())).toEqual([]);
    expect(capability.cancel()).toBe(false);
    await expect(runStemModelCommand('install', setup, signals)).resolves.toEqual({
      result: { state: 'ready', source: 'installed' }, exitCode: 0,
    });
  });
});
