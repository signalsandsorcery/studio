/** @jest-environment node */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => { throw new Error('real engine forbidden'); }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { LibraryIndex } from '../../library/library-index';
import { makeCoreProjectClient, type CoreProjectClient, type CoreProjectEngine } from '../core-project-client';
import { coreDocumentHooksFor, coreDocumentStoreFor, _resetCoreDocumentRuntimeForTests } from '../core-document-runtime';
import { _resetCoreProjectSessionForTests, coreProjectStatus, openCoreProject, setCoreProjectSessionDeps, type CoreSessionToast } from '../core-project-session';
import { getCurrentCoreProject } from '../core-project-state';
import { IDS, snapshot, songProject } from './fixtures/core-s3-transcripts';

type Json = Record<string, unknown>;
const item = { slotId: IDS.slotBassSynth, trackId: IDS.bass, count: 1, reason: 'instrument takes no input' };
const ok = (data: unknown): BridgeResult<unknown> => ({ ok: true, data });
let scratch: string;
let library: LibraryIndex;
let client: CoreProjectClient;
let raw: Json;
let currentPath: string;
let listeners: Array<(e: { eventName: string; params: Json }) => void>;
let links: Array<() => void>;
let toasts: CoreSessionToast[];
let failNextOpen: boolean;

function emit(params: Json): void { listeners.forEach((l) => l({ eventName: 'projectNotice', params })); }
function playback(): unknown { const cur = getCurrentCoreProject(); if (!cur) throw new Error('no project'); return coreProjectStatus(cur).playback; }
function makePackage(name: string): string {
  const dir = path.join(scratch, `${name}.sasproject`);
  fs.mkdirSync(dir);
  const data = Buffer.from(JSON.stringify(raw.project));
  fs.writeFileSync(path.join(dir, 'project.json'), data);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ schema: 'sas-project/1', formatVersion: 6, generation: 3, savedAt: '2026-11-23T00:00:00Z', appVersion: '', coreVersion: 'test', files: { 'project.json': { sha256: createHash('sha256').update(data).digest('hex'), size: data.length } }, logs: {}, audio: {} }));
  return dir;
}
function install(document: boolean): void {
  setCoreProjectSessionDeps({
    client, ...(document ? { document: coreDocumentHooksFor(client) } : {}),
    library: () => library,
    cleanupForSwitch: async () => undefined, applyBinding: () => undefined, emitSwitched: () => undefined, emitProjectLoaded: () => undefined,
    toast: (t) => { toasts.push(t); }, defaultProjectsFolder: () => scratch, homeDir: () => scratch,
    now: () => new Date('2026-11-23T00:00:00Z'), log: () => undefined, warn: () => undefined,
  });
}
async function open(): Promise<void> { expect(await openCoreProject({ kind: 'core', path: currentPath })).toMatchObject({ success: true }); }
async function reconnect(): Promise<void> {
  links.forEach((l) => l());
  // Transport replies are promises; allow the async session/read-model continuation to settle.
  await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  _resetCoreProjectSessionForTests(); _resetCoreDocumentRuntimeForTests(() => undefined);
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sas-notices-s823-')));
  library = new LibraryIndex(path.join(scratch, 'library.db'));
  raw = snapshot({ project: songProject(), seq: 4, generation: 3 }); raw.schedule = { clipsUnheard: [item] };
  currentPath = makePackage('First'); listeners = []; links = []; toasts = []; failNextOpen = false;
  const engine: CoreProjectEngine = {
    transportStop: async () => ok({ success: true }),
    coreProjectOpen: async (packagePath) => {
      if (failNextOpen) { failNextOpen = false; return { ok: false, errorCode: 'UNSUPPORTED', error: 'legacy project rejected' }; }
      return ok({ success: true, path: packagePath, seq: 4, committed: { generation: 3, lastSeq: 4 }, replayed: 0, mode: 'readWrite', notices: [] });
    },
    coreProjectNew: async () => { throw new Error('unused'); }, coreProjectSave: async () => ok({ success: true }),
    coreProjectSaveAs: async () => { throw new Error('unused'); }, coreProjectClose: async () => ok({ success: true, saved: true }),
    coreProjectSnapshot: async () => ok(raw),
  };
  client = { ...makeCoreProjectClient(async () => engine, (l) => { listeners.push(l); return () => { listeners = listeners.filter((x) => x !== l); }; }),
    onLinkRestored: (l) => { links.push(l); return () => { links = links.filter((x) => x !== l); }; } };
});
afterEach(() => { _resetCoreProjectSessionForTests(); _resetCoreDocumentRuntimeForTests(() => undefined); library.close(); fs.rmSync(scratch, { recursive: true, force: true }); });

describe('S823 snapshot client parser', () => {
  it('preserves presence, empty support, and absence through both real client methods', async () => {
    expect(await client.snapshotHead()).toMatchObject({ ok: true, data: { clipsUnheard: [item] } });
    raw.schedule = { clipsUnheard: [] };
    expect(await client.snapshot!()).toMatchObject({ ok: true, data: { head: { clipsUnheard: [] } } });
    raw.schedule = {};
    const old = await client.snapshotHead(); expect(old.ok).toBe(true);
    if (old.ok) expect(old.data).not.toHaveProperty('clipsUnheard');
    raw.schedule = { clipsUnheard: null }; expect(await client.snapshotHead()).toMatchObject({ ok: false, errorCode: 'REPLY_SHAPE' });
  });
});

describe('S823 actual session snapshot integration', () => {
  it.each([false, true])('adopts snapshot warnings headlessly and clears after reconnect (document=%s)', async (document) => {
    install(document); await open();
    expect(playback()).toMatchObject({ issues: [{ kind: 'clipsUnheard', slotIds: [item.slotId] }] });
    raw = { ...raw, schedule: { clipsUnheard: [] } }; await reconnect();
    expect(playback()).toMatchObject({ issues: [] });
  });
  it('manual document resync replaces the whole set even without a reconnect', async () => {
    install(true); await open();
    raw = { ...raw, schedule: { clipsUnheard: [{ ...item, slotId: IDS.slotLeadSynth, trackId: IDS.lead }] } };
    await coreDocumentStoreFor(client).resync();
    expect(playback()).toMatchObject({ issues: [{ kind: 'clipsUnheard', slotIds: [IDS.slotLeadSynth] }] });
    raw = { ...raw, schedule: { clipsUnheard: [] } }; await coreDocumentStoreFor(client).resync();
    expect(playback()).toMatchObject({ issues: [] });
  });
  it('ignores foreign-document and stale-generation snapshot heads', async () => {
    install(true); await open();
    const original = raw;
    raw = { ...original, project: { ...songProject(), id: '0f0e0d0c-0b0a-4909-8807-060504030202' }, schedule: { clipsUnheard: [] } };
    await coreDocumentStoreFor(client).resync();
    expect(playback()).toMatchObject({ issues: [{ kind: 'clipsUnheard' }] });
    raw = { ...original, committed: { generation: 2, lastSeq: 3 }, schedule: { clipsUnheard: [] } };
    await coreDocumentStoreFor(client).resync();
    expect(playback()).toMatchObject({ issues: [{ kind: 'clipsUnheard' }] });
  });
  it('empty snapshot suppresses old dual delivery while keeping unrelated notices', async () => {
    raw.schedule = { clipsUnheard: [] }; install(true); await open();
    const count = toasts.length;
    emit({ kind: 'notCompiled', items: [{ ...item, what: 'clipsDropped' }] });
    expect(toasts).toHaveLength(count); expect(playback()).toMatchObject({ issues: [] });
    emit({ kind: 'pluginNotice', slotId: item.slotId, code: 'inputsRefused' });
    emit({ kind: 'clipsUnheard', items: [item] }); emit({ kind: 'clipsUnheard', items: [] });
    expect(playback()).toMatchObject({ issues: [{ kind: 'pluginNotice' }] });
  });
  it('failed load restores the prior project and its snapshot warnings; it is not an empty-set event', async () => {
    install(false); await open();
    const prior = playback();
    const priorId = getCurrentCoreProject()?.id;
    failNextOpen = true;
    const refused = await openCoreProject({ kind: 'core', path: makePackage('Rejected') });
    expect(refused).toMatchObject({ success: false, restored: true });
    expect(getCurrentCoreProject()?.id).toBe(priorId);
    expect(playback()).toEqual(prior);
    // A later accepted compile's explicit [] still clears. Do not mask the core's rejected-load bug here.
    emit({ kind: 'clipsUnheard', items: [] });
    expect(playback()).toMatchObject({ issues: [] });
  });
  it('switches projects without leaking support or live advisories to a legacy peer', async () => {
    install(false); await open(); emit({ kind: 'pluginNotice', slotId: item.slotId, code: 'inputsRefused' });
    raw = snapshot({ project: { ...songProject(), id: '0f0e0d0c-0b0a-4909-8807-060504030202' }, seq: 4, generation: 3 });
    currentPath = makePackage('Second'); await open();
    expect(playback()).toMatchObject({ issues: [] });
    emit({ kind: 'notCompiled', items: [{ ...item, what: 'clipsDropped' }] });
    expect(playback()).toMatchObject({ issues: [{ kind: 'clipsDropped' }] });
  });
});
