/**
 * @jest-environment node
 *
 * S-704: edit mode (trial guard 3) at the engine client's request writer. The writer passes the OPEN core document's
 * strips (core-document-runtime, read only while edit mode is on) to the gate, so a mix write on a strip of the open
 * document reaches the socket and one on any other uuid is refused before it is written; undo and redo stay refused;
 * the reply of an accepted mix write records its seq, and the edit package's open reply arms its save. Unset or
 * packaged: as before, and the document is never read. No socket: a fake one records writes.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

const mockPackaged = { value: false };
jest.mock('electron', () => ({
  app: {
    get isPackaged(): boolean {
      return mockPackaged.value;
    },
  },
}));

const TRACK = '0b7d4c1e-5a8f-4f61-9d0e-3c2b1a0f9e8d';
const BUS = '1c8e5d2f-6b9a-4a72-8e1f-4d3c2b1a0f9e';
const SCENE = '2d9f6e3a-7cab-4b83-9f2a-5e4d3c2b1a0f';
const STRANGER = '9f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';

const mockDocReads = { count: 0, open: true };
jest.mock('../../main/services/core-document-runtime', () => ({
  activeCoreDocument: (): unknown => {
    mockDocReads.count += 1;
    if (!mockDocReads.open) return null;
    return {
      doc: {
        project: {
          decks: [{ id: 'loop-a', scenes: [{ id: SCENE, buses: [{ id: BUS }], tracks: [{ id: TRACK }] }] }],
        },
      },
    };
  },
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EngineClient } from '../engine-client';
import { noteEnginePeerKind, __resetEnginePeerKindsForTesting } from '../engine-peer-kind';
import {
  TRIAL_CORE_EDIT_ALLOW_ENV,
  TRIAL_CORE_EDIT_PACKAGE_ENV,
  TRIAL_CORE_METHOD_ALLOW_ENV,
  TRIAL_METHOD_REFUSED,
  trialEditAcceptedMixSeqs,
  trialEditOpenPath,
  _resetTrialCoreGuardsForTests,
} from '../../main/services/trial-core-guards';

// Edit mode is refused on Windows (trial-core-guards.windows.test.ts): its own rules run here as on macOS.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' }));
afterAll(() => Object.defineProperty(process, 'platform', realPlatform));

const ENVS = [TRIAL_CORE_METHOD_ALLOW_ENV, TRIAL_CORE_EDIT_ALLOW_ENV, TRIAL_CORE_EDIT_PACKAGE_ENV];
type Reply = { result?: unknown; error?: { data?: { errorCode?: string } } };
type Pending = Map<number, { resolve(r: unknown): void; timeout: ReturnType<typeof setTimeout> }>;
interface Wire {
  sendRequestUnmarked(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Reply>;
  pendingRequests: Pending;
}

/** A writer on `port` with a fake socket that records each written request. */
function connected(port: number): { w: Wire; writes: Array<{ id: number; method: string }> } {
  const writes: Array<{ id: number; method: string }> = [];
  const e = new EngineClient({ enginePort: port });
  Object.assign(e as unknown as Record<string, unknown>, {
    socket: {
      write: (d: string): boolean => {
        const r = JSON.parse(d) as { id: number; method: string };
        writes.push({ id: r.id, method: r.method });
        return true;
      },
      once: (): void => undefined,
    },
    connected: true,
  });
  return { w: e as unknown as Wire, writes };
}

/** Answer the written request `id` as the core would. */
function answer(w: Wire, id: number, reply: Record<string, unknown>): void {
  const p = w.pendingRequests.get(id);
  if (!p) throw new Error(`no pending request ${id}`);
  clearTimeout(p.timeout);
  w.pendingRequests.delete(id);
  p.resolve({ jsonrpc: '2.0', id, ...reply });
}

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

/** A real (temporary) package: the open rule resolves it at send time. */
let DIR = '';
let PKG = '';

beforeEach(() => {
  DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's704-wire-')));
  PKG = path.join(DIR, 'Jazz Funk.sasproject');
  fs.mkdirSync(PKG);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockPackaged.value = false;
  mockDocReads.count = 0;
  mockDocReads.open = true;
  for (const e of ENVS) delete process.env[e];
  _resetTrialCoreGuardsForTests();
  __resetEnginePeerKindsForTesting();
});

afterEach(() => {
  fs.rmSync(DIR, { recursive: true, force: true });
  for (const e of ENVS) delete process.env[e];
  __resetEnginePeerKindsForTesting();
  jest.restoreAllMocks();
});

const setEdit = (): void => {
  process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
  process.env[TRIAL_CORE_EDIT_ALLOW_ENV] = 'mix';
  process.env[TRIAL_CORE_EDIT_PACKAGE_ENV] = PKG;
};

describe('edit mode at the request writer', () => {
  it('a mix write on a strip of the open document is written; its reply records the seq', async () => {
    setEdit();
    noteEnginePeerKind(41001, 'core');
    const { w, writes } = connected(41001);
    const pending = w.sendRequestUnmarked('intent.submit', { command: 'mix.setLevel', params: { strip: TRACK, levelDb: -6 }, actor: 'user' }, 1000);
    await flush();
    expect(writes.map((x) => x.method)).toEqual(['intent.submit']);
    expect(mockDocReads.count).toBeGreaterThan(0);
    answer(w, writes[0]!.id, { result: { seq: 320, changed: true, scope: [], result: {} } });
    await expect(pending).resolves.toMatchObject({ result: { seq: 320 } });
    expect(trialEditAcceptedMixSeqs()).toEqual([{ method: 'mix.setLevel', seq: 320 }]);
  });

  it('a bus strip write on an existing bus is written; on a track id or with no document open it is refused, unwritten', async () => {
    setEdit();
    noteEnginePeerKind(41002, 'core');
    const { w, writes } = connected(41002);
    void w.sendRequestUnmarked('panelBus.setVolume', { panelBusId: BUS, volumeDb: -6, actor: 'user' }, 50).catch(() => undefined);
    await flush();
    expect(writes).toHaveLength(1);
    const notBus = await w.sendRequestUnmarked('panelBus.setVolume', { panelBusId: TRACK, volumeDb: -6, actor: 'user' }, 50);
    expect(notBus.error?.data?.errorCode).toBe(TRIAL_METHOD_REFUSED);
    mockDocReads.open = false;
    const closed = await w.sendRequestUnmarked('intent.submit', { command: 'mix.setMute', params: { strip: TRACK, muted: true }, actor: 'user' }, 50);
    expect(closed.error?.data?.errorCode).toBe(TRIAL_METHOD_REFUSED);
    expect(writes).toHaveLength(1);
  });

  it('a uuid outside the document, pan on a scene, setVolumeAutomation, undo, redo: refused before the socket', async () => {
    setEdit();
    noteEnginePeerKind(41003, 'core');
    const { w, writes } = connected(41003);
    for (const [m, p] of [
      ['intent.submit', { command: 'mix.setLevel', params: { strip: STRANGER, levelDb: -6 }, actor: 'user' }],
      ['intent.submit', { command: 'mix.setPan', params: { strip: SCENE, pan: 0 }, actor: 'user' }],
      ['intent.submit', { command: 'mix.setVolumeAutomation', params: { strip: TRACK, points: [] }, actor: 'user' }],
      ['intent.undo', { actor: 'user' }],
      ['intent.redo', { actor: 'user' }],
      ['panelBus.create', { sceneId: SCENE, generatorType: 'drums', panelBusId: BUS }],
      ['project.saveAs', { path: PKG }],
    ] as Array<[string, Record<string, unknown>]>) {
      const r = await w.sendRequestUnmarked(m, p, 50);
      expect(r.error?.data?.errorCode).toBe(TRIAL_METHOD_REFUSED);
    }
    expect(writes).toHaveLength(0);
  });

  it('the package open answered arms save and close; the close answered disarms them', async () => {
    setEdit();
    noteEnginePeerKind(41004, 'core');
    const { w, writes } = connected(41004);
    expect((await w.sendRequestUnmarked('project.save', {}, 50)).error?.data?.errorCode).toBe(TRIAL_METHOD_REFUSED);
    expect((await w.sendRequestUnmarked('project.open', { path: '/private/tmp/elsewhere.sasproject' }, 50)).error?.data?.errorCode).toBe(TRIAL_METHOD_REFUSED);
    expect((await w.sendRequestUnmarked('project.open', { path: `${DIR}/./Jazz Funk.sasproject` }, 50)).error?.data?.errorCode).toBe(TRIAL_METHOD_REFUSED);
    const open = w.sendRequestUnmarked('project.open', { path: PKG }, 1000);
    await flush();
    answer(w, writes[0]!.id, { result: { seq: 309 } });
    await open;
    expect(trialEditOpenPath()).toBe(PKG);
    const save = w.sendRequestUnmarked('project.save', {}, 1000);
    await flush();
    expect(writes.map((x) => x.method)).toEqual(['project.open', 'project.save']);
    answer(w, writes[1]!.id, { result: { success: true } });
    await save;
    const close = w.sendRequestUnmarked('project.close', {}, 1000);
    await flush();
    answer(w, writes[2]!.id, { result: { success: true } });
    await close;
    expect(trialEditOpenPath()).toBeNull();
    expect((await w.sendRequestUnmarked('project.save', {}, 50)).error?.data?.errorCode).toBe(TRIAL_METHOD_REFUSED);
  });

  it('unset, or packaged: everything goes to the socket and the document is never read', async () => {
    noteEnginePeerKind(41005, 'core');
    const a = connected(41005);
    void a.w.sendRequestUnmarked('intent.undo', { actor: 'user' }, 20).catch(() => undefined);
    await flush();
    expect(a.writes).toHaveLength(1);
    setEdit();
    mockPackaged.value = true;
    _resetTrialCoreGuardsForTests();
    const b = connected(41005);
    void b.w.sendRequestUnmarked('intent.submit', { command: 'mix.setLevel', params: { strip: STRANGER, levelDb: -6 }, actor: 'user' }, 20).catch(() => undefined);
    await flush();
    expect(b.writes).toHaveLength(1);
    expect(mockDocReads.count).toBe(0);
  });

  it('the allowlist on, edit mode off: a mix write is refused as at 46263d3b, the document never read', async () => {
    process.env[TRIAL_CORE_METHOD_ALLOW_ENV] = '1';
    noteEnginePeerKind(41006, 'core');
    const { w, writes } = connected(41006);
    const r = await w.sendRequestUnmarked('intent.submit', { command: 'mix.setLevel', params: { strip: TRACK, levelDb: -6 }, actor: 'user' }, 50);
    expect(r.error?.data?.errorCode).toBe(TRIAL_METHOD_REFUSED);
    expect(writes).toHaveLength(0);
    expect(mockDocReads.count).toBe(0);
  });
});
