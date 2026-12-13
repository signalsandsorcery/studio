/**
 * @jest-environment node
 *
 * S-871 P3a live proof (sas-app-mgmt #133): the app's REAL sample-import path (import_samples / add_sample_track through
 * the ToolRegistry's core route, core-project-samples.ts, core-sample-tracks.ts, and the REAL S6 panel-data storage,
 * core-panel-data-storage.ts) against a REAL lab `sas-core`, over the wire, on a fresh scratch project of generated
 * sines (never album data):
 *   1. import_samples of three WAVs writes `sas-app/projectSamples` (the core's own value) through the storage's AWAITED
 *      `setAccepted` (answered only once the core accepted it), each reply id `core-sample:<sha>` of `audio/<sha>.wav`;
 *      a re-import is the same id, `duplicate: true`, no second write;
 *   2. add_sample_track places one: ONE track.insert + ONE audioClip.insert in one undo group; undo and redo leave the
 *      import record;
 *   3. close + reopen: the index still lists the samples, the clip still renders (its sine is heard);
 *   4./5. the GC on the real binary (it has no clock seam: the files' mtimes are moved back two days between the close
 *      and the reopen, so the post-open run, 60 s after the open, sees them past the 24 h grace): a sample named ONLY
 *      by the index stays; an entry removed from the index (two commits later) is trashed; an import whose index write
 *      FAILED (injected: the core refuses that one entity.putData) answers import_samples failure ("could not be kept")
 *      and its adopted blob, named by nothing, is trashed.
 *
 * Run ONLY with `npm run test:core -- --core-bin <path>` from a shell that sourced the core's `tools/lab-env.sh` (the lab
 * root is then inside ~/sas-lab/home; see core-export-bake.s740.test.ts for the lab rule this checks). Port 12571; the
 * only process started is the core (killed by its pid in afterAll; SAS_EXIT_WITH_PARENT=1 besides).
 */
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as net from 'net';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

jest.mock('../../../audio-engine/engine-client', () => {
  const actual = jest.requireActual('../../../audio-engine/engine-client') as Record<string, unknown>;
  return {
    ...actual,
    getSharedEngine: (): never => {
      throw new Error('the shared (legacy) engine was asked for');
    },
    onSharedEngineEvent: (): (() => void) => () => undefined,
  };
});
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: (): null => null, listScenesInCurrentProject: (): unknown[] => [] },
}));
jest.mock('../../../main/services/sample-ingestion-service', () => ({
  getSampleIngestionService: (): never => {
    throw new Error('the library ingestion ran on a core project');
  },
  // #139 (P3a harness): the fit's time-stretch hashes its scratch output with it (a pure file hash, as the service's)
  computeMD5: async (filePath: string): Promise<string> =>
    (await import('crypto')).createHash('md5').update(await (await import('fs/promises')).readFile(filePath)).digest('hex'),
}));
jest.mock('../../../main/services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: async (): Promise<undefined> => undefined,
    getInstrumentByName: async (): Promise<undefined> => undefined,
    getByClassId: async (): Promise<undefined> => undefined,
    getInstrumentPluginIdSet: async (): Promise<Set<string>> => new Set(),
    getFxPluginIdSet: async (): Promise<Set<string>> => new Set(),
    getFxByPluginId: async (): Promise<undefined> => undefined,
  },
}));
jest.mock('../../../main/services/core-first-scan', () => ({ coreFirstScanPhase: (): string => 'settled', coreFirstScanInFlight: (): null => null }));
const mockToasts: string[] = [];
jest.mock('../../../main/toast-helper', () => ({
  showToast: (t: { title?: string; message?: string }): void => {
    mockToasts.push(`${t.title ?? ''}: ${t.message ?? ''}`);
  },
}));
/** The tools reach the panels through the host door: the core host handlers (as the app's panel host routes them). */
jest.mock('../../../main/ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: string | null | undefined): Promise<unknown> => {
    const { dispatchCoreHostMethod } = jest.requireActual('../../../main/services/core-host-methods') as typeof import('../../../main/services/core-host-methods');
    const { getCurrentCoreProject } = jest.requireActual('../../../main/services/core-project-state') as typeof import('../../../main/services/core-project-state');
    const p = dispatchCoreHostMethod({ pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : null, projectRef: getCurrentCoreProject()?.id ?? '' }, method, args);
    if (p !== null) return p;
    throw new Error(`as-is host method ${method} is not served in this test`);
  },
}));

import { currentCoreLabRootViolation, isUnderHome } from '../../../test/helpers/isolated-engine-home';
import { EngineClient } from '../../../audio-engine/engine-client';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { parseCoreBuildMarker } from '../../../main/services/engine-launch-check';
import { parseOpenReply, makeCoreProjectClient } from '../../../main/services/core-project-client';
import { makeCoreIntentClient, parseSubmitReply, _setCoreIntentClientForTests } from '../../../main/services/core-intents';
import { coreDocumentStoreFor, activeCoreDocument, peekCoreDocumentStore, _resetCoreDocumentRuntimeForTests } from '../../../main/services/core-document-runtime';
import { setCurrentCoreProject, type CoreProjectState } from '../../../main/services/core-project-state';
import { coreAppDataBeforeClose, coreAppDataOnClose, makeCoreAppDataClient, _setCoreAppDataClientForTests } from '../../../main/services/core-app-data';
import { installCorePanelDataPort } from '../../../main/services/core-panel-data-storage';
import { corePanelDataPort, registerCorePanelDataPort } from '../../../main/services/core-panel-data-port';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../main/services/core-plugin-hosting';
import { _setCoreSampleLibraryForTests } from '../../../main/services/core-sample-tracks';
import { PROJECT_SAMPLES_NAME, PROJECT_SAMPLES_OWNER, _resetCoreProjectSamplesForTests, readCoreProjectSamples, projectSamplesToolCall } from '../../../main/services/core-project-samples';
import { coreScenes, findCoreTrack } from '../../../main/services/core-document';
import { IntentLog } from '../../../main/services/intent-log';
import { ToolRegistry } from '../../../main/services/tool-registry';
import { CORE_ROUTED_TOOLS } from '../../../main/tools/tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import { AudioToolInstallerService } from '../../../main/services/audio-tool-installer';
import { IntentInFlightStore, _setIntentInFlightStoreForTests } from '../../../main/services/core-intent-inflight';

// #139 (P3a harness): the audio tool the fit and the tempo analysis run, as the other suites pin it
// (audio-feature-service.test.ts): the app's staged arm64 binary, never an install under a home folder. The installer
// finds it through Electron's app.getPath, which jest has no app for.
const AUDIO_TOOL = process.env.SAS_AUDIO_TOOL_BIN ?? path.resolve(__dirname, '../../../../resources/audio-tool/arm64/sas-audio-tool');

const CORE_BIN = process.env.SAS_CORE_BIN ?? '';
const LAB_ROOT = process.env.SAS_CORE_TEST_LAB_ROOT ?? '';
const PORT = Number(process.env.SAS_CORE_TEST_PORT ?? '12571');
const LIVE_PORT = (p: number): boolean => (p >= 9998 && p <= 10010) || p === 7655 || p === 19100 || p === 17655;
const describeCore = CORE_BIN && LAB_ROOT ? describe : describe.skip;
const RATE = 48_000;
const INDEX_KEY = `${PROJECT_SAMPLES_OWNER}/${PROJECT_SAMPLES_NAME}`;
const HZ = { kick: 110, snare: 220, pad: 330, lost: 440 } as const;
/** Each sample's length: the scene's 4 bars at 120 bpm (4/4). */
const SAMPLE_SECONDS = 8;

async function portBusy(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  });
}

async function waitForPort(port: number, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!(await portBusy(port))) {
    if (Date.now() > until) throw new Error(`the core did not listen on ${port} within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** A 16-bit stereo sine WAV of `seconds` at `hz`, amplitude 0.25 (generated: never a real sample). */
function writeSine(file: string, hz: number, seconds: number): void {
  const n = Math.round(RATE * seconds);
  const data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const v = Math.round(0.25 * 32767 * Math.sin((2 * Math.PI * hz * i) / RATE));
    data.writeInt16LE(v, i * 4);
    data.writeInt16LE(v, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 4, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

/** The left channel of a PCM WAV (16/24/32-bit int or 32-bit float), as floats, and its rate. */
function readLeft(file: string): { rate: number; x: Float64Array } {
  const b = fs.readFileSync(file);
  let at = 12;
  let fmt: { ch: number; rate: number; bits: number; tag: number } | null = null;
  while (at + 8 <= b.length) {
    const id = b.toString('ascii', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === 'fmt ') fmt = { tag: b.readUInt16LE(at + 8), ch: b.readUInt16LE(at + 10), rate: b.readUInt32LE(at + 12), bits: b.readUInt16LE(at + 22) };
    if (id === 'data' && fmt) {
      const bytes = fmt.bits / 8;
      const frames = Math.floor(size / (bytes * fmt.ch));
      const x = new Float64Array(frames);
      for (let i = 0; i < frames; i++) {
        const o = at + 8 + i * bytes * fmt.ch;
        if (fmt.tag === 3) x[i] = b.readFloatLE(o);
        else if (bytes === 2) x[i] = b.readInt16LE(o) / 32768;
        else if (bytes === 3) x[i] = b.readIntLE(o, 3) / 8388608;
        else x[i] = b.readInt32LE(o) / 2147483648;
      }
      return { rate: fmt.rate, x };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error(`no PCM data in ${file}`);
}

/** The amplitude of `hz` over `x[from..to)` (Goertzel, normalised so a full-scale sine reads 1). */
function amplitude(x: Float64Array, rate: number, hz: number, from: number, to: number): number {
  const w = (2 * Math.PI * hz) / rate;
  const c = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = from; i < to; i++) {
    const s = x[i] + c * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return (2 * Math.sqrt(Math.max(s1 * s1 + s2 * s2 - c * s1 * s2, 0))) / (to - from);
}

/** Every file name under `dir`, recursively (trash/ keeps its own layout). */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else out.push(path.relative(dir, p));
  }
  return out;
}

const shaOf = (id: string): string => id.replace(/^core-sample:/, '');

describeCore('S-871 P3a: sample import on a lab sas-core (import, place, reopen, GC, a failed index write)', () => {
  let core: ChildProcess | null = null;
  let engine: EngineClient | null = null;
  let home = '';
  let pkg = '';
  let audioDir = '';
  const sceneId = randomUUID();
  const record: string[] = [];
  const files: Record<keyof typeof HZ, string> = { kick: '', snare: '', pad: '', lost: '' };
  const ids: Partial<Record<keyof typeof HZ, string>> = {};
  let kickTrack = '';
  let unsubscribe: (() => void) | null = null;
  const note = (s: string): void => {
    record.push(s);
  };

  const e = (): EngineClient => engine as EngineClient;
  const tool = (name: string, params: Record<string, unknown>): Promise<OperationResult> => ToolRegistry.getInstance().execute(name, params, { provenance: 'user' });
  const snapshot = async (): Promise<Record<string, unknown>> => {
    const s = await e().coreProjectSnapshot();
    if (!s.ok) throw new Error(`project.snapshot: ${s.error ?? ''}`);
    return s.data as Record<string, unknown>;
  };
  /** The core's own value of the index (entity.getData), never the app's copy. */
  const coreIndex = async (): Promise<Array<{ id: string; source: string }>> => {
    const r = await e().coreAppDataCall('entity.getData', { target: { kind: 'project' }, keys: [INDEX_KEY] });
    if (!r.ok) throw new Error(`entity.getData: ${r.error ?? ''}`);
    const v = ((r.data as { values?: Record<string, unknown> }).values ?? {})[INDEX_KEY] as { samples?: Array<{ id: string; source: string }> } | null;
    return v?.samples ?? [];
  };
  /** Adopt the core's document in the app's store, as the session does at an open. */
  const adopt = async (): Promise<void> => {
    unsubscribe?.();
    _resetCoreDocumentRuntimeForTests(() => undefined);
    const client = makeCoreProjectClient(async () => e(), () => () => undefined);
    const projectRef = `core:${pkg}`;
    const r = coreDocumentStoreFor(client).reset(await snapshot(), projectRef);
    if (!r.ok) throw new Error(r.error);
    unsubscribe = e().onEvent((ev) => peekCoreDocumentStore()?.handleEvent(ev.eventName, (ev.params ?? {}) as Record<string, unknown>));
    setCurrentCoreProject({
      id: projectRef, path: pkg, uuid: randomUUID(), name: 'S871 Samples', tempo: 120, mode: 'readWrite', readOnly: false, readOnlyWhy: null,
      seq: 0, committed: { generation: 1, lastSeq: 0 }, notices: [], openedAt: Date.now(),
    } as unknown as CoreProjectState);
  };
  const close = async (): Promise<void> => {
    await coreAppDataBeforeClose();
    const r = await e().coreProjectClose();
    if (!r.ok) throw new Error(`project.close: ${r.error ?? ''}`);
    coreAppDataOnClose();
    setCurrentCoreProject(null);
    _resetCoreDocumentRuntimeForTests(() => undefined);
  };
  let lastRender = '';
  /** One scene render; the previous render's cache file is removed first, so the core renders the blobs again. */
  const render = async (what: string): Promise<Record<string, number>> => {
    if (lastRender) {
      // never remove a file outside the lab root (a reply path is the core's word, not ours)
      expect(isUnderHome(lastRender, LAB_ROOT)).toBe(true);
      fs.rmSync(lastRender, { force: true });
    }
    const r = await e().sceneRenderOnly(sceneId);
    if (!r.ok) throw new Error(`scene.renderOnly: ${r.errorCode ?? ''} ${r.error ?? ''}`);
    const out = (r.data as unknown as { outputPath?: string; renderedPath?: string; filePath?: string });
    const file = out.outputPath ?? out.renderedPath ?? out.filePath ?? '';
    lastRender = file;
    const { rate, x } = readLeft(file);
    const from = Math.round(0.5 * rate);
    const to = Math.min(x.length, Math.round(3.5 * rate));
    const amp: Record<string, number> = {};
    for (const [k, hz] of Object.entries(HZ)) amp[k] = amplitude(x, rate, hz, from, to);
    let peak = 0;
    for (const v of x) peak = Math.max(peak, Math.abs(v));
    note(`render (${what}): ${file} ${x.length} frames @ ${rate} Hz, peak ${peak.toFixed(4)}; ${Object.entries(amp).map(([k, v]) => `${k}@${HZ[k as keyof typeof HZ]}Hz=${v.toFixed(4)}`).join(' ')}`);
    return { ...amp, peak };
  };

  beforeAll(async () => {
    if (!fs.existsSync(AUDIO_TOOL)) throw new Error(`the audio tool is missing: ${AUDIO_TOOL} (stage it, or set SAS_AUDIO_TOOL_BIN)`);
    jest.spyOn(AudioToolInstallerService, 'getBinaryPath').mockReturnValue(AUDIO_TOOL);
    if (LIVE_PORT(PORT)) throw new Error(`SAS_CORE_TEST_PORT=${PORT} is a live S&S port`);
    home = process.env.HOME ?? '';
    // the lab rule (one helper: Mac B's ~/sas-lab/home root, or the runner's own fresh temp root outside the real home)
    const labViolation = currentCoreLabRootViolation(LAB_ROOT);
    if (labViolation) throw new Error(`[s871] ${labViolation}`);
    if (await portBusy(PORT)) throw new Error(`[s871] something already listens on ${PORT}`);
    const check = spawnSync(CORE_BIN, ['--port', String(PORT), '--use-dummy-device', '--lab-root', LAB_ROOT, '--check-only'], { encoding: 'utf8', timeout: 10_000 });
    if (check.status !== 0 || parseCoreBuildMarker(check.stdout ?? '') !== 'lab') {
      throw new Error(`sas-core --check-only refused or is not a lab build (exit ${String(check.status)}): ${(check.stderr ?? '').trim()}`);
    }
    core = spawn(CORE_BIN, ['--port', String(PORT), '--use-dummy-device', '--lab-root', LAB_ROOT], {
      env: { ...process.env, SAS_REQUIRE_ISOLATED_HOME: '1', SAS_EXIT_WITH_PARENT: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    core.stderr?.on('data', (d: Buffer) => record.push(`core stderr: ${d.toString().trim().slice(0, 300)}`));
    note(`spawned sas-core pid ${String(core.pid)} on 127.0.0.1:${PORT} (--use-dummy-device --lab-root ${LAB_ROOT})`);
    await waitForPort(PORT, 30_000);
    engine = new EngineClient({ enginePort: PORT });
    await engine.initialize();

    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    IntentLog.resetForTests();
    const registry = ToolRegistry.getInstance();
    registry.clear();
    for (const name of CORE_ROUTED_TOOLS) {
      const def: ToolDefinition = { name, description: name, inputSchema: { type: 'object', properties: {}, required: [] }, handler: async (): Promise<OperationResult> => { throw new Error(`the legacy handler of ${name} ran on a core project`); } };
      registry.register(def);
    }
    _setCoreIntentClientForTests(makeCoreIntentClient(async () => e()));
    _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => e() as never));
    _setCoreHostingEngineForTests(async () => e() as never);
    _setCoreSampleLibraryForTests({ getSampleById: () => null, getSampleByFilePath: () => null });
    _resetCoreHostingForTests();
    _resetCoreProjectSamplesForTests();
    // S-871 (6.0.0 train): the runner shares ONE lab home across the tier's suites (in band), and live proof #2 uses
    // `S871 Samples.sasproject`, `Generated` and `core-intent-inflight.json` there too: this suite's own names, and a
    // loud refusal if they already exist (a reused folder would fail every step downstream with a confusing cause).
    const inflight = path.join(home, 'p3a-intent-inflight.json');
    pkg = path.join(home, 'Projects', 'S871 P3a Samples.sasproject');
    audioDir = path.join(home, 'P3a Generated');
    for (const own of [inflight, pkg, audioDir]) if (fs.existsSync(own)) throw new Error(`[s871] ${own} already exists: this suite needs it fresh`);
    // #139 (P3a harness): D31's in-flight batch store (the app's is in Electron's userData), as live proof #2: a lab file
    _setIntentInFlightStoreForTests(new IntentInFlightStore(inflight, (m) => console.warn(`inflight: ${m}`)));
    installCorePanelDataPort();

    fs.mkdirSync(path.dirname(pkg), { recursive: true });
    fs.mkdirSync(audioDir, { recursive: true });
    for (const k of Object.keys(HZ) as Array<keyof typeof HZ>) {
      // #139 (P3a harness): each file is already the scene's length and tempo (4 bars at 120 bpm = 8 s, its tempo in
      // the name), so the add's fit is a passthrough and places the import itself ("as-is"). A name like
      // `kick-110.wav` reads as 110 bpm and is stretched into a new blob, which is not what this test proves.
      files[k] = path.join(audioDir, `${k}_120bpm.wav`);
      writeSine(files[k], HZ[k], SAMPLE_SECONDS);
    }
  }, 60_000);

  afterAll(async () => {
    unsubscribe?.();
    registerCorePanelDataPort(null);
    _setCoreIntentClientForTests(null);
    _setCoreAppDataClientForTests(null);
    _setCoreHostingEngineForTests(null);
    _setCoreSampleLibraryForTests(null);
    _setIntentInFlightStoreForTests(null);
    setCurrentCoreProject(null);
    _resetCoreDocumentRuntimeForTests(null);
    ToolRegistry.getInstance().clear();
    await engine?.shutdown().catch(() => undefined);
    engine = null;
    if (core?.pid !== undefined && core.exitCode === null) {
      const pid = core.pid;
      const exited = new Promise<void>((resolve) => core?.once('exit', () => resolve()));
      process.kill(pid, 'SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
      if (core.exitCode === null && core.signalCode === null) process.kill(pid, 'SIGKILL');
      note(`stopped sas-core pid ${pid}`);
    }
    core = null;
    jest.restoreAllMocks();
    process.stdout.write(`[s871 lab core]\n${record.join('\n')}\n`);
  }, 30_000);

  it('1. import_samples: the core writes sas-app/projectSamples; each id is its blob; a re-import is a duplicate', async () => {
    expect(parseOpenReply('project.new', await e().coreProjectNew(pkg, 'S871 Samples'))).toMatchObject({ ok: true });
    const r = parseSubmitReply('intent.submit', await e().coreIntentSubmit({
      command: 'scene.insert', actor: 'cli',
      params: { deckId: 'loop-a', index: 0, clips: [], scene: { buses: [], id: sceneId, lengthBars: 4, levelDb: 0, meter: { num: 4, den: 4 }, muted: false, name: 'Samples', tracks: [] } },
    }));
    if (!r.ok) throw new Error(JSON.stringify(r));
    await adopt();

    const puts = jest.spyOn(e(), 'coreEntityPutData');
    const imp = await tool('import_samples', { paths: [files.kick, files.snare, files.pad] });
    note(`import_samples [kick, snare, pad] -> ${JSON.stringify({ success: imp.success, message: imp.message, sampleIds: (imp.changes as { sampleIds?: unknown })?.sampleIds })}`);
    expect(imp).toMatchObject({ success: true, changes: { imported: 3, duplicates: 0, destination: 'project', failed: [] } });
    const sampleIds = (imp.changes as { sampleIds: string[] }).sampleIds;
    [ids.kick, ids.snare, ids.pad] = sampleIds;
    // the index write is AWAITED (core-panel-data-storage.ts setAccepted): import_samples answered after the core
    // accepted it; a short margin, then read the core's own value
    await new Promise((res) => setTimeout(res, 1_500));
    const idx = await coreIndex();
    note(`core entity.getData ${INDEX_KEY}: ${JSON.stringify(idx.map((s) => [s.id, s.source]))}`);
    expect(idx.map((s) => s.id)).toEqual(sampleIds);
    for (const s of idx) {
      expect(s.source).toBe(`audio/${shaOf(s.id)}.wav`);
      expect(fs.existsSync(path.join(pkg, s.source))).toBe(true);
    }
    const indexPuts = puts.mock.calls.filter(([p]) => p.key === INDEX_KEY);
    expect(indexPuts.length).toBe(1);
    expect(indexPuts[0]![0]).toMatchObject({ target: { kind: 'project' }, undo: false });

    const again = await tool('import_samples', { paths: [files.kick] });
    note(`re-import kick -> ${JSON.stringify({ success: again.success, message: again.message, sampleIds: (again.changes as { sampleIds?: unknown })?.sampleIds })}`);
    expect(again).toMatchObject({ success: true, changes: { imported: 1, duplicates: 1, sampleIds: [ids.kick] } });
    await new Promise((res) => setTimeout(res, 800));
    expect(puts.mock.calls.filter(([p]) => p.key === INDEX_KEY).length).toBe(1);
    expect((await coreIndex()).length).toBe(3);
    puts.mockRestore();
  }, 60_000);

  it('2. add_sample_track: one track.insert + one audioClip.insert in one undo group; undo/redo keep the import record', async () => {
    const seq0 = Number((await snapshot()).seq);
    const add = await tool('add_sample_track', { sampleId: ids.kick });
    note(`add_sample_track ${ids.kick} -> ${JSON.stringify({ success: add.success, message: add.message })}`);
    // #139: the add fits an import to the scene first (aa485c81). A file that is already the scene's length and tempo
    // (8 s, "_120bpm") is a framed passthrough: a `core-fit:` scratch copy of the same bytes, so the package keeps one
    // blob (content-addressed) and the clip's source is the import's own blob (asserted below). Strict: never `unfitted`.
    expect(add).toMatchObject({ success: true, changes: { operation: 'fit', originalSampleId: ids.kick, warnings: [] } });
    expect(String((add.changes as { sampleId?: unknown }).sampleId)).toMatch(/^core-fit:/);
    expect(add.message).toContain('fitted to the scene: passthrough');
    kickTrack = String((add.changes as { trackId: string }).trackId);
    const log = await e().coreIntentLog({ fromSeq: seq0 + 1, limit: 16 });
    if (!log.ok) throw new Error(`intent.log: ${log.error ?? ''}`);
    const entries = ((log.data as { entries?: Array<Record<string, unknown>> }).entries ?? []);
    note(`intent.log after the add: ${JSON.stringify(entries.map((x) => ({ seq: x.seq, command: x.command, actor: x.actor, group: x.group })))}`);
    expect(entries.map((x) => x.command)).toEqual(['track.insert', 'audioClip.insert']);
    expect(entries[0]!.group).toBeDefined();
    expect(entries[1]!.group).toBe(entries[0]!.group);
    const clip = (findCoreTrack(activeCoreDocument()!.doc.project, kickTrack)?.track.audioClips ?? [])[0];
    expect(clip).toMatchObject({ source: `audio/${shaOf(ids.kick!)}.wav`, startFrames: 0, lengthFrames: SAMPLE_SECONDS * RATE });

    const actor = String(entries[0]!.actor);
    const undo = await e().coreIntentStep(true, { actor });
    note(`intent.undo {actor: ${actor}} -> ${JSON.stringify(undo.ok ? undo.data : undo)}`);
    expect(undo.ok).toBe(true);
    const tracksAfterUndo = JSON.stringify(await snapshot()).includes(kickTrack);
    expect(tracksAfterUndo).toBe(false);
    expect((await coreIndex()).map((s) => s.id)).toEqual([ids.kick, ids.snare, ids.pad]);
    const redo = await e().coreIntentStep(false, { actor });
    note(`intent.redo -> ${JSON.stringify(redo.ok ? redo.data : redo)}`);
    expect(redo.ok).toBe(true);
    expect(JSON.stringify(await snapshot()).includes(kickTrack)).toBe(true);
    expect((await coreIndex()).map((s) => s.id)).toEqual([ids.kick, ids.snare, ids.pad]);
    await adopt();
    expect(coreScenes(activeCoreDocument()!.doc.project).length).toBe(1);
    const amp = await render('placed kick, before the close');
    expect(amp.kick).toBeGreaterThan(0.05);
  }, 90_000);

  it('5a. a FAILED index write (injected: the core refuses that entity.putData): import_samples says nothing was kept', async () => {
    const real = e().coreEntityPutData.bind(e());
    const spy = jest.spyOn(e(), 'coreEntityPutData').mockImplementation(async (p: Record<string, unknown>): Promise<BridgeResult<unknown>> => {
      if (p.key === INDEX_KEY) return { ok: false, errorCode: 'INTERNAL_ERROR', error: 'S-871 injected: the index write failed' };
      return real(p);
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockToasts.length = 0;
    const imp = await tool('import_samples', { paths: [files.lost] });
    note(`import_samples [lost] with the index write failing -> ${JSON.stringify({ success: imp.success, error: imp.error, message: imp.message })}`);
    await new Promise((res) => setTimeout(res, 1_500));
    note(`toasts: ${JSON.stringify(mockToasts)}; warns: ${JSON.stringify(warn.mock.calls.map((c) => String(c[0])).filter((m) => /CoreData|not saved|Not saved/i.test(m)).slice(0, 4))}`);
    spy.mockRestore();
    warn.mockRestore();
    // the fix (H1): the call says the file was NOT kept; before it, this answered success while the index did not name it
    expect(imp).toMatchObject({ success: false });
    expect(imp.message).toMatch(/could not be kept in the project: INTERNAL_ERROR: S-871 injected/);
    const idx = await coreIndex();
    note(`core index after the failure: ${JSON.stringify(idx.map((s) => s.id))}`);
    expect(idx.length).toBe(3);
    // the blob was adopted (audio.import ran) and nothing names it: GC takes it after the grace (5b)
    const unnamed = filesUnder(path.join(pkg, 'audio')).filter((f) => !idx.some((s) => s.source === `audio/${f}`));
    note(`audio/ blobs no index entry names: ${JSON.stringify(unnamed)}`);
    expect(unnamed.length).toBe(1);
    ids.lost = `core-sample:${unnamed[0]!.replace(/\.wav$/, '')}`;
    const lost = await tool('add_sample_track', { sampleId: ids.lost });
    note(`add_sample_track ${ids.lost} (unindexed) -> ${JSON.stringify({ success: lost.success, error: lost.error, message: lost.message })}`);
    expect(lost).toMatchObject({ success: false, error: 'sample_not_found' });
  }, 60_000);

  it('4a. an entry removed from the index (then two commits), and the close', async () => {
    const port = corePanelDataPort()!;
    const caller = { pluginId: PROJECT_SAMPLES_OWNER, actor: 'plugin:sas-app', projectRef: projectSamplesToolCall().projectRef };
    const now = await readCoreProjectSamples(projectSamplesToolCall());
    await port.set(caller, { kind: 'project' }, PROJECT_SAMPLES_NAME, { v: 1, samples: now.filter((s) => s.id !== ids.pad) });
    await new Promise((res) => setTimeout(res, 1_500));
    expect((await coreIndex()).map((s) => s.id)).toEqual([ids.kick, ids.snare]);
    // two commits: GC keeps what EITHER manifest lists (ADR 0002), and the previous one still names the old value
    expect((await e().coreProjectSave()).ok).toBe(true);
    await e().coreEntityPutData({ target: { kind: 'project' }, key: 'sas-app/s871Touch', value: 1, undo: false, actor: 'cli' });
    expect((await e().coreProjectSave()).ok).toBe(true);
    await close();
    const blobs = filesUnder(path.join(pkg, 'audio'));
    note(`after the close: audio/ ${JSON.stringify(blobs)}; trash/ ${JSON.stringify(filesUnder(path.join(pkg, 'trash')))}`);
    // the close's GC run (the blobs are minutes old: inside the grace) trashes nothing
    for (const k of ['kick', 'snare', 'pad', 'lost'] as const) expect(blobs).toContain(`${shaOf(ids[k]!)}.wav`);
  }, 60_000);

  it('3 + 4b + 5b. reopen two days later (mtimes moved back): the index and the clip survive; the removed and the unindexed blobs are trashed', async () => {
    // two days, not three (S-924): past the core GC grace (24 h, OpenOptions::default) yet under the 3-day age at
    // which the macOS dirhelper (daily, 03:35) deletes $TMPDIR files, so the backdated blobs survive the test
    const past = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    for (const f of filesUnder(path.join(pkg, 'audio'))) fs.utimesSync(path.join(pkg, 'audio', f), past, past);
    note(`moved the mtimes of audio/* back to ${past.toISOString()} (the binary has no GC clock seam)`);
    const open = parseOpenReply('project.open', await e().coreProjectOpen(pkg));
    expect(open).toMatchObject({ ok: true });
    const opened = Date.now();
    await adopt();
    // 3: the index still lists the samples (the app's read through the S6 storage), the clip still renders
    const listed = await readCoreProjectSamples(projectSamplesToolCall());
    note(`after the reopen, the app's index read: ${JSON.stringify(listed.map((s) => [s.id, s.filename]))}`);
    expect(listed.map((s) => s.id)).toEqual([ids.kick, ids.snare]);
    expect(findCoreTrack(activeCoreDocument()!.doc.project, kickTrack)?.track.audioClips.length).toBe(1);
    const amp = await render('placed kick, after the reopen');
    expect(amp.kick).toBeGreaterThan(0.05);
    // 4b/5b: the post-open GC run (60 s after the open's receipt)
    const trash = path.join(pkg, 'trash');
    const gone = (k: 'pad' | 'lost'): boolean => filesUnder(trash).some((f) => f.includes(shaOf(ids[k]!)));
    while (!(gone('pad') && gone('lost')) && Date.now() - opened < 100_000) await new Promise((r) => setTimeout(r, 1_000));
    note(`${Math.round((Date.now() - opened) / 1000)} s after the reopen: audio/ ${JSON.stringify(filesUnder(path.join(pkg, 'audio')))}; trash/ ${JSON.stringify(filesUnder(trash))}`);
    expect(gone('pad')).toBe(true);
    expect(gone('lost')).toBe(true);
    for (const k of ['kick', 'snare'] as const) expect(fs.existsSync(path.join(pkg, 'audio', `${shaOf(ids[k]!)}.wav`))).toBe(true);
    // the index-only sample (never placed) is still placeable after the reopen
    const add = await tool('add_sample_track', { sampleId: ids.snare });
    note(`add_sample_track ${ids.snare} (index only, after the reopen + GC) -> ${JSON.stringify({ success: add.success, message: add.message })}`);
    expect(add.success).toBe(true);
    const both = await render('kick + snare, after the GC');
    expect(both.snare).toBeGreaterThan(0.05);
    // the lost import: a re-import from the original file restores it (the user still has the file)
    const re = await tool('import_samples', { paths: [files.lost] });
    await new Promise((res) => setTimeout(res, 1_500));
    note(`re-import lost after its blob was trashed -> ${JSON.stringify({ success: re.success, message: re.message, sampleIds: (re.changes as { sampleIds?: unknown })?.sampleIds })}; audio/ has it: ${fs.existsSync(path.join(pkg, 'audio', `${shaOf(ids.lost!)}.wav`))}; index ${JSON.stringify((await coreIndex()).map((s) => s.id))}`);
    expect(re).toMatchObject({ success: true, changes: { sampleIds: [ids.lost] } });
    await close();
  }, 180_000);
});
