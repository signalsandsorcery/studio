/**
 * @jest-environment node
 *
 * S-871 live proof #2 (sas-app-mgmt #139): the app's REAL core-route tools (ToolRegistry.execute) against a REAL lab
 * `sas-core`, over the wire, on fresh scratch projects of generated sines (never album data, D-452):
 *   1. sas_apply_plan (J4): a 3-step plan is ONE undo step (one user_undo reverts it); a failing step 3 with
 *      checkpoint_undo undoes steps 1-2; a change by another actor in between is never undone, the kept steps named;
 *   2. arrangement_export (J10): mix + master (the real sas-audio-tool) non-silent, loudness at the target; the editable
 *      stems are one per BUSSED layer and, with the unbussed layer's stem, sum to the mix (residual measured);
 *   3. remove_project_sample (D-688): refused while a clip uses it; removed after the track is deleted; the core's GC
 *      later trashes an unreferenced blob (the #133 mtime trick: the binary has no GC clock seam);
 *   4. sas_history_list (P4a): after edits, history[0] is what user_undo pops; after close + reopen the history is
 *      still listed and user_undo still works;
 *   5. project_delete (P4a, D-681) of a scratch core project: the package folder is byte-identical, the list row gone.
 *
 * Run ONLY with `npm run test:core -- --core-bin <path>` (scripts/run-core-tests-isolated.js) from a shell that sourced
 * the core's `tools/lab-env.sh`, so the lab root is inside ~/sas-lab/home. Port 12573 by default (never 9998-10010,
 * 7655, 19100); the only process started is the core (killed by its pid in afterAll; SAS_EXIT_WITH_PARENT=1 besides).
 * Every file this suite removes is checked to be inside the lab root first (labRm).
 */
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as net from 'net';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** Case 6 plays the whole app: its shared engine is the core under test. The other cases must not ask for one. */
let mockSharedEngine: unknown = null;
jest.mock('../../../audio-engine/engine-client', () => {
  const actual = jest.requireActual('../../../audio-engine/engine-client') as Record<string, unknown>;
  return {
    ...actual,
    getSharedEngine: (): unknown => {
      if (mockSharedEngine) return mockSharedEngine;
      throw new Error('the shared (legacy) engine was asked for');
    },
    onSharedEngineEvent: (): (() => void) => () => undefined,
  };
});
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (): null => null,
  },
}));
jest.mock('../../../main/services/checkpoint-service', () => ({
  createCheckpoint: (): never => {
    throw new Error('a checkpoint was taken on a core project');
  },
  restoreCheckpoint: (): never => {
    throw new Error('a checkpoint was restored on a core project');
  },
}));
jest.mock('../../../main/services/sample-ingestion-service', () => ({
  getSampleIngestionService: (): never => {
    throw new Error('the library ingestion ran on a core project');
  },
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
import { IntentInFlightStore, _setIntentInFlightStoreForTests } from '../../../main/services/core-intent-inflight';
import { coreDocumentStoreFor, activeCoreDocument, peekCoreDocumentStore, _resetCoreDocumentRuntimeForTests } from '../../../main/services/core-document-runtime';
import { setCurrentCoreProject, type CoreProjectState } from '../../../main/services/core-project-state';
import { coreAppDataBeforeClose, coreAppDataOnClose, makeCoreAppDataClient, _setCoreAppDataClientForTests } from '../../../main/services/core-app-data';
import { installCorePanelDataPort } from '../../../main/services/core-panel-data-storage';
import { registerCorePanelDataPort } from '../../../main/services/core-panel-data-port';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../main/services/core-plugin-hosting';
import { _setCoreSampleLibraryForTests } from '../../../main/services/core-sample-tracks';
import { PROJECT_SAMPLES_NAME, PROJECT_SAMPLES_OWNER, _resetCoreProjectSamplesForTests } from '../../../main/services/core-project-samples';
import { coreScenes, findCoreTrack } from '../../../main/services/core-document';
import { _setCoreTransportEngineForTests, type CoreTransportEngine } from '../../../main/services/core-arrangement-transport';
import { _setCoreArrangementClientForTests } from '../../../main/services/core-arrangement-doc';
import { arrangementDocClientOf } from '../../../audio-engine/arrangement-doc-client';
import { launchBatchIdMinter } from '../../../audio-engine/arrangement-batch-ids';
import { _setCoreExportMasteringForTests } from '../../../main/tools/core/core-transport-handlers';
import { openCoreProject, setCoreProjectSessionDeps, _resetCoreProjectSessionForTests, type CoreProjectSessionDeps } from '../../../main/services/core-project-session';
import { LibraryIndex } from '../../../main/library/library-index';
import { coreProjectId } from '../../../shared/types/project-ref';
import { IntentLog } from '../../../main/services/intent-log';
import { JobManager } from '../../../main/services/job-manager';
import { ToolRegistry } from '../../../main/services/tool-registry';
import { CORE_ROUTED_TOOLS } from '../../../main/tools/tool-core-classification';
import { project_delete } from '../../../main/tools/project-document-tools';
import { list_projects } from '../../../main/tools/project-tools';
import { buildSceneCreatePlan } from '../../../main/services/plan-builder';
import type { Plan, PlanStep } from '../../../shared/types/agent-plan';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

const CORE_BIN = process.env.SAS_CORE_BIN ?? '';
const LAB_ROOT = process.env.SAS_CORE_TEST_LAB_ROOT ?? '';
const PORT = Number(process.env.SAS_CORE_TEST_PORT ?? '12573');
const AUDIO_TOOL = process.env.SAS_AUDIO_TOOL_BIN ?? path.resolve(__dirname, '../../../../resources/audio-tool/arm64/sas-audio-tool');
const LIVE_PORT = (p: number): boolean => (p >= 9998 && p <= 10010) || p === 7655 || p === 19100 || p === 17655;
const describeCore = CORE_BIN && LAB_ROOT ? describe : describe.skip;
const RATE = 48_000;
const INDEX_KEY = `${PROJECT_SAMPLES_OWNER}/${PROJECT_SAMPLES_NAME}`;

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

/** A 16-bit stereo sine WAV of `seconds` at `hz`, amplitude `amp` (generated: never a real sample). */
function writeSine(file: string, hz: number, seconds: number, amp = 0.25): void {
  const n = Math.round(RATE * seconds);
  const data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const v = Math.round(amp * 32767 * Math.sin((2 * Math.PI * hz * i) / RATE));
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

/** Every channel of a PCM WAV (16/24/32-bit int or 32-bit float), as floats, and its rate. */
function readWav(file: string): { rate: number; ch: Float64Array[] } {
  const b = fs.readFileSync(file);
  let at = 12;
  let fmt: { ch: number; rate: number; bits: number; tag: number } | null = null;
  while (at + 8 <= b.length) {
    const id = b.toString('ascii', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === 'fmt ') {
      let tag = b.readUInt16LE(at + 8);
      if (tag === 0xfffe && size >= 40) tag = b.readUInt16LE(at + 8 + 24);
      fmt = { tag, ch: b.readUInt16LE(at + 10), rate: b.readUInt32LE(at + 12), bits: b.readUInt16LE(at + 22) };
    }
    if (id === 'data' && fmt) {
      const bytes = fmt.bits / 8;
      const frames = Math.floor(Math.min(size, b.length - at - 8) / (bytes * fmt.ch));
      const ch = Array.from({ length: fmt.ch }, () => new Float64Array(frames));
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < fmt.ch; c++) {
          const o = at + 8 + (i * fmt.ch + c) * bytes;
          let v: number;
          if (fmt.tag === 3) v = bytes === 8 ? b.readDoubleLE(o) : b.readFloatLE(o);
          else if (bytes === 2) v = b.readInt16LE(o) / 32768;
          else if (bytes === 3) v = b.readIntLE(o, 3) / 8388608;
          else v = b.readInt32LE(o) / 2147483648;
          ch[c]![i] = v;
        }
      }
      return { rate: fmt.rate, ch };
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
    const s = x[i]! + c * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return (2 * Math.sqrt(Math.max(s1 * s1 + s2 * s2 - c * s1 * s2, 0))) / (to - from);
}

const rms = (x: Float64Array): number => {
  let s = 0;
  for (const v of x) s += v * v;
  return Math.sqrt(s / Math.max(1, x.length));
};
const peakOf = (x: Float64Array): number => {
  let p = 0;
  for (const v of x) p = Math.max(p, Math.abs(v));
  return p;
};
const db = (v: number): number => 20 * Math.log10(Math.max(v, 1e-12));

/** Every file name under `dir`, recursively. */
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

/** Every file and folder under `dir` (relative path -> sha256 of its bytes / 'dir' / mtime), for item 5. */
function fingerprint(dir: string): Record<string, string> {
  const out: Record<string, string> = { '.': `mtime ${fs.statSync(dir).mtimeMs}` };
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p);
      const st = fs.lstatSync(p);
      if (e.isDirectory()) {
        out[`${rel}/`] = `dir mtime ${st.mtimeMs}`;
        walk(p);
      } else out[rel] = `${createHash('sha256').update(fs.readFileSync(p)).digest('hex')} ${st.size} mtime ${st.mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}

/** D-452 (mgmt, #133): every removal this suite makes is refused outside its own lab root. */
function labRm(p: string): void {
  if (!LAB_ROOT || !isUnderHome(path.resolve(p), LAB_ROOT) || path.resolve(p) === path.resolve(LAB_ROOT)) {
    throw new Error(`[s871] refusing to remove ${p}: not inside the lab root ${LAB_ROOT}`);
  }
  fs.rmSync(p, { force: true, recursive: true });
}

const shaOf = (id: string): string => id.replace(/^core-sample:/, '');

describeCore('S-871 live proof #2 on a lab sas-core: plan undo, export master + editable stems, sample remove + GC, history, delete', () => {
  let core: ChildProcess | null = null;
  let engine: EngineClient | null = null;
  let home = '';
  let audioDir = '';
  let exportDir = '';
  let lib: LibraryIndex | null = null;
  let current = '';
  const record: string[] = [];
  let unsubscribe: (() => void) | null = null;
  const note = (s: string): void => {
    record.push(s);
  };
  const pkgs = { plan: '', mix: '', samples: '' };

  const e = (): EngineClient => engine as EngineClient;
  const tool = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => ToolRegistry.getInstance().execute(name, params, { provenance: 'user' });
  const job = async (started: OperationResult, ms = 240_000): Promise<OperationResult> => {
    if (!started.success) return started;
    const id = (started.changes as { jobId?: string } | undefined)?.jobId;
    if (!id) return started;
    const j = await JobManager.getInstance().waitForCompletion(String(id), ms);
    note(`job ${id} (${started.action}) -> ${j.status}${j.error ? ` error=${j.error}` : ''}`);
    return (j.result as OperationResult | undefined) ?? { success: false, action: started.action, message: j.error ?? j.status, error: j.error ?? j.status };
  };
  const snapshot = async (): Promise<Record<string, unknown>> => {
    const s = await e().coreProjectSnapshot();
    if (!s.ok) throw new Error(`project.snapshot: ${s.error ?? ''}`);
    return s.data as Record<string, unknown>;
  };
  const submit = async (command: string, params: Record<string, unknown>, actor = 'cli'): Promise<number> => {
    const r = parseSubmitReply('intent.submit', await e().coreIntentSubmit({ command, params, actor }));
    if (!r.ok) throw new Error(`${command}: ${JSON.stringify(r)}`);
    return r.data.seq;
  };
  const hosting = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const r: BridgeResult<unknown> = await e().coreHostingCall(method, { ...params, actor: 'cli' });
    if (!r.ok) throw new Error(`${method}: ${r.errorCode ?? ''} ${r.error ?? ''}`);
    return r.data;
  };
  const coreIndex = async (): Promise<Array<{ id: string; source: string }>> => {
    const r = await e().coreAppDataCall('entity.getData', { target: { kind: 'project' }, keys: [INDEX_KEY] });
    if (!r.ok) throw new Error(`entity.getData: ${r.error ?? ''}`);
    const v = ((r.data as { values?: Record<string, unknown> }).values ?? {})[INDEX_KEY] as { samples?: Array<{ id: string; source: string }> } | null;
    return v?.samples ?? [];
  };
  const sceneNames = (): string[] => coreScenes(activeCoreDocument()!.doc.project).map((s) => s.scene.name);
  const coreSceneNames = async (): Promise<string[]> => {
    const s = await snapshot();
    const decks = ((s.project as { decks?: Array<{ scenes?: Array<{ name: string }> }> } | undefined)?.decks ?? (s as { decks?: Array<{ scenes?: Array<{ name: string }> }> }).decks ?? []);
    return decks.flatMap((d) => (d.scenes ?? []).map((x) => x.name));
  };
  const adopt = async (pkg: string, name: string): Promise<void> => {
    unsubscribe?.();
    _resetCoreDocumentRuntimeForTests(() => undefined);
    const client = makeCoreProjectClient(async () => e(), () => () => undefined);
    const projectRef = coreProjectId(pkg);
    const snap = await snapshot();
    const r = coreDocumentStoreFor(client).reset(snap, projectRef);
    if (!r.ok) throw new Error(r.error);
    unsubscribe = e().onEvent((ev) => peekCoreDocumentStore()?.handleEvent(ev.eventName, (ev.params ?? {}) as Record<string, unknown>));
    // the open's epoch, as the session keeps it (mutation evidence attributes every reply to it, S-504)
    const openEpoch = typeof snap.openEpoch === 'string' ? snap.openEpoch : null;
    setCurrentCoreProject({
      id: projectRef, path: pkg, uuid: randomUUID(), name, tempo: 120, mode: 'readWrite', readOnly: false, readOnlyWhy: null, openEpoch,
      seq: 0, committed: { generation: 1, lastSeq: 0 }, notices: [], openedAt: Date.now(),
    } as unknown as CoreProjectState);
    current = pkg;
  };
  const open = async (pkg: string, name: string): Promise<void> => {
    expect(parseOpenReply('project.open', await e().coreProjectOpen(pkg))).toMatchObject({ ok: true });
    await adopt(pkg, name);
  };
  const create = async (pkg: string, name: string): Promise<void> => {
    fs.mkdirSync(path.dirname(pkg), { recursive: true });
    expect(parseOpenReply('project.new', await e().coreProjectNew(pkg, name))).toMatchObject({ ok: true });
    await adopt(pkg, name);
  };
  const close = async (): Promise<void> => {
    await coreAppDataBeforeClose();
    const r = await e().coreProjectClose();
    if (!r.ok) throw new Error(`project.close: ${r.error ?? ''}`);
    coreAppDataOnClose();
    setCurrentCoreProject(null);
    unsubscribe?.();
    unsubscribe = null;
    _resetCoreDocumentRuntimeForTests(() => undefined);
    current = '';
  };
  const history = async (limit = 10): Promise<{ undo: Array<{ id: string; seqs?: number[]; name: string; created_by: string | null; commands: string[] }>; undoDepth: number; redoDepth: number }> => {
    const h = await tool('sas_history_list', { limit });
    if (!h.success) throw new Error(`sas_history_list: ${JSON.stringify(h)}`);
    const c = h.changes as { history: Array<{ id: string; seqs?: number[]; name: string; created_by: string | null; commands: string[] }>; undoDepth: number; redoDepth: number };
    return { undo: c.history, undoDepth: c.undoDepth, redoDepth: c.redoDepth };
  };
  const planOf = (steps: PlanStep[], strategy: Plan['rollback']['strategy'] = 'checkpoint_undo'): Plan => {
    const p = buildSceneCreatePlan({ intent: 's871-live-2', sceneName: 'Unused' }, { createdBy: 'cli' });
    p.steps = steps;
    p.rollback = { strategy };
    return p;
  };
  /** Run sas_apply_plan; `between` runs right after the plan step `after` answered (another actor's edit). */
  const applyPlan = async (plan: Plan, between?: { after: string; run: () => Promise<void> }): Promise<OperationResult> => {
    const reg = ToolRegistry.getInstance();
    const real = reg.execute.bind(reg);
    const spy = between
      ? jest.spyOn(reg, 'execute').mockImplementation(async (name: string, params: Record<string, unknown>, options?: unknown) => {
        const r = await real(name, params, options as never);
        const step = plan.steps.find((s) => s.id === between.after);
        if (step && name === step.type && JSON.stringify(params).includes(String((step.inputs as { name?: string; newName?: string }).name ?? (step.inputs as { newName?: string }).newName))) {
          await between.run();
        }
        return r;
      })
      : null;
    try {
      return await job(await tool('sas_apply_plan', { plan }));
    } finally {
      spy?.mockRestore();
    }
  };
  /** Another actor's edit (a scene added by the CLI, not in the plan's group). */
  const theirs = (name: string) => async (): Promise<void> => {
    const seq = await submit('scene.insert', { deckId: 'loop-a', index: 0, clips: [], scene: { buses: [], id: randomUUID(), lengthBars: 4, levelDb: 0, meter: { num: 4, den: 4 }, muted: false, name, tracks: [] } }, 'cli');
    note(`  another actor (cli, no group) inserted scene '${name}' at seq ${seq}`);
    await new Promise((r) => setTimeout(r, 300));
  };

  beforeAll(async () => {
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
    note(`spawned sas-core pid ${String(core.pid)} on 127.0.0.1:${PORT} (--use-dummy-device --lab-root ${LAB_ROOT}); audio tool ${AUDIO_TOOL}`);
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
    // the as-is lifecycle tools run their own (real) handlers on core (P4a)
    registry.register(project_delete);
    registry.register(list_projects);
    _setCoreIntentClientForTests(makeCoreIntentClient(async () => e()));
    _setCoreAppDataClientForTests(makeCoreAppDataClient(async () => e() as never));
    _setCoreHostingEngineForTests(async () => e() as never);
    _setCoreSampleLibraryForTests({ getSampleById: () => null, getSampleByFilePath: () => null });
    _setCoreTransportEngineForTests(e() as unknown as CoreTransportEngine);
    _setCoreArrangementClientForTests(async () => arrangementDocClientOf(e() as never, { batchIds: launchBatchIdMinter() }));
    // J10's one seam: WHERE the audio tool is (the installer needs Electron's userData); master/convert run for real
    _setCoreExportMasteringForTests({ tool: async () => (fs.existsSync(AUDIO_TOOL) ? { command: AUDIO_TOOL } : null) });
    _resetCoreHostingForTests();
    _resetCoreProjectSamplesForTests();
    installCorePanelDataPort();
    lib = new LibraryIndex(path.join(home, 's871-library.db'));
    // the session's list half only (list_projects' merge, project_delete's list removal): the real library index in the
    // lab home; its default projects folder is where these packages live, as the app's are
    // #139 M2 (b): the session's whole open path runs (step 5's re-open goes through openCoreProject), so its deps are
    // the lab core's client and no-op switch hooks: the engine is already the core, there is no legacy project, and
    // the harness adopts the document itself (no document hooks).
    const sessionDeps: CoreProjectSessionDeps = {
      client: makeCoreProjectClient(async () => e(), () => () => undefined),
      library: (): LibraryIndex => {
        if (!lib) throw new Error('the library index is not open');
        return lib;
      },
      cleanupForSwitch: () => Promise.resolve(),
      applyBinding: () => undefined,
      emitSwitched: () => undefined,
      emitProjectLoaded: () => undefined,
      toast: (t) => note(`session toast: ${JSON.stringify(t)}`),
      defaultProjectsFolder: () => path.join(home, 'Projects'),
      homeDir: () => home,
      now: () => new Date(),
      log: (m: string) => note(`session: ${m}`),
      warn: (m: string) => note(`session warn: ${m}`),
      notifyLibraryChanged: () => note('session: library changed'),
    };
    setCoreProjectSessionDeps(sessionDeps);
    // D31's in-flight batch store (the app's is in Electron's userData): a file in the lab home
    _setIntentInFlightStoreForTests(new IntentInFlightStore(path.join(home, 'core-intent-inflight.json'), (m) => note(`inflight: ${m}`)));

    audioDir = path.join(home, 'Generated');
    exportDir = path.join(home, 'Exports');
    fs.mkdirSync(audioDir, { recursive: true });
    fs.mkdirSync(exportDir, { recursive: true });
    pkgs.plan = path.join(home, 'Projects', 'S871 Plan.sasproject');
    pkgs.mix = path.join(home, 'Projects', 'S871 Mix.sasproject');
    pkgs.samples = path.join(home, 'Projects', 'S871 Samples.sasproject');
  }, 60_000);

  afterAll(async () => {
    if (current) await close().catch((err: unknown) => note(`close in afterAll: ${String(err)}`));
    unsubscribe?.();
    registerCorePanelDataPort(null);
    _setCoreIntentClientForTests(null);
    _setCoreAppDataClientForTests(null);
    _setCoreHostingEngineForTests(null);
    _setCoreSampleLibraryForTests(null);
    _setCoreTransportEngineForTests(null);
    _setCoreArrangementClientForTests(null);
    _setCoreExportMasteringForTests(null);
    _setIntentInFlightStoreForTests(null);
    _resetCoreProjectSessionForTests();
    lib?.close?.();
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
    process.stdout.write(`[s871 live proof 2, lab core]\n${record.join('\n')}\n`);
  }, 30_000);

  // ---------------------------------------------------------------------------------------------------------------
  // 1. sas_apply_plan (J4)
  // ---------------------------------------------------------------------------------------------------------------

  it('1a. a 3-step plan is ONE undo step: one user_undo reverts all three', async () => {
    await create(pkgs.plan, 'S871 Plan');
    await submit('scene.insert', { deckId: 'loop-a', index: 0, clips: [], scene: { buses: [], id: randomUUID(), lengthBars: 4, levelDb: 0, meter: { num: 4, den: 4 }, muted: false, name: 'Base', tracks: [] } });
    await new Promise((r) => setTimeout(r, 300));
    const before = await coreSceneNames();
    const h0 = await history();
    const r = await applyPlan(planOf([
      { id: 'a', type: 'scene_create', inputs: { name: 'Verse', barLength: 4 } },
      { id: 'b', type: 'scene_rename', inputs: { sceneId: '${steps.a.outputs.sceneId}', newName: 'Verse 2' } },
      { id: 'c', type: 'scene_create', inputs: { name: 'Chorus', barLength: 8 } },
    ]));
    note(`1a apply -> ${JSON.stringify({ success: r.success, message: r.message, apply: (r.changes as { apply?: unknown })?.apply })}`);
    expect(r).toMatchObject({ success: true, changes: { apply: { applied_steps: 3, total_steps: 3 } } });
    const after = await coreSceneNames();
    note(`1a core scenes before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
    expect(after.sort()).toEqual([...before, 'Verse 2', 'Chorus'].sort());
    const h1 = await history();
    note(`1a history: depth ${h0.undoDepth} -> ${h1.undoDepth}; top ${JSON.stringify(h1.undo[0])}`);
    expect(h1.undoDepth).toBe(h0.undoDepth + 1);
    const undo = await tool('user_undo');
    note(`1a user_undo -> ${JSON.stringify({ success: undo.success, message: undo.message })}`);
    expect(undo.success).toBe(true);
    await new Promise((res) => setTimeout(res, 300));
    const reverted = await coreSceneNames();
    note(`1a core scenes after ONE user_undo ${JSON.stringify(reverted)}`);
    expect(reverted).toEqual(before);
    expect((await history()).undoDepth).toBe(h0.undoDepth);
  }, 120_000);

  it('1b. checkpoint_undo: a failing step 3 undoes steps 1-2', async () => {
    const before = await coreSceneNames();
    const depth = (await history()).undoDepth;
    const r = await applyPlan(planOf([
      { id: 'a', type: 'scene_create', inputs: { name: 'Bridge', barLength: 4 } },
      { id: 'b', type: 'scene_rename', inputs: { sceneId: '${steps.a.outputs.sceneId}', newName: 'Bridge 2' } },
      { id: 'c', type: 'scene_rename', inputs: { sceneId: 'No Such Scene', newName: 'X' } },
    ]));
    note(`1b apply -> ${JSON.stringify({ success: r.success, error: r.error, message: r.message, rollback: (r.changes as { rollback?: unknown })?.rollback, rolledBack: (r.changes as { rolledBack?: unknown })?.rolledBack })}`);
    expect(r).toMatchObject({ success: false, error: 'plan_step_failed', changes: { failed_step_id: 'c', rolledBack: true, rollback: { undoneSteps: 1, complete: true } } });
    const after = await coreSceneNames();
    note(`1b core scenes after the rollback ${JSON.stringify(after)}`);
    expect(after).toEqual(before);
    expect((await history()).undoDepth).toBe(depth);
  }, 120_000);

  it('1c. another actor edits between steps 2 and 3: nothing of theirs is undone, the kept steps are named', async () => {
    const before = await coreSceneNames();
    const r = await applyPlan(planOf([
      { id: 'a', type: 'scene_create', inputs: { name: 'Intro', barLength: 4 } },
      { id: 'b', type: 'scene_create', inputs: { name: 'Outro', barLength: 4 } },
      { id: 'c', type: 'scene_rename', inputs: { sceneId: 'No Such Scene', newName: 'X' } },
    ]), { after: 'b', run: theirs('Theirs C') });
    const c = (r.changes ?? {}) as { rollback?: unknown; rolledBack?: unknown; keptSteps?: unknown };
    note(`1c apply -> ${JSON.stringify({ success: r.success, message: r.message, rollback: c.rollback, rolledBack: c.rolledBack, keptSteps: c.keptSteps })}`);
    expect(r).toMatchObject({ success: false, error: 'plan_step_failed', changes: { rolledBack: false, rollback: { undoneSteps: 0, complete: false }, keptSteps: ['a', 'b'] } });
    expect(r.message).toMatch(/NOT rolled back: another change was made after the plan's/);
    const after = await coreSceneNames();
    note(`1c core scenes ${JSON.stringify(after)}`);
    expect(after.sort()).toEqual([...before, 'Intro', 'Outro', 'Theirs C'].sort());
  }, 120_000);

  it('1d. another actor edits between steps 1 and 2: theirs is kept; what the reply says vs what was undone', async () => {
    const before = await coreSceneNames();
    const r = await applyPlan(planOf([
      { id: 'a', type: 'scene_create', inputs: { name: 'Pre', barLength: 4 } },
      { id: 'b', type: 'scene_create', inputs: { name: 'Post', barLength: 4 } },
      { id: 'c', type: 'scene_rename', inputs: { sceneId: 'No Such Scene', newName: 'X' } },
    ]), { after: 'a', run: theirs('Theirs D') });
    const c = (r.changes ?? {}) as { rollback?: { undoneSteps: number; complete: boolean }; rolledBack?: unknown; keptSteps?: string[]; plan?: Plan };
    const after = await coreSceneNames();
    note(`1d apply -> ${JSON.stringify({ success: r.success, message: r.message, rollback: c.rollback, rolledBack: c.rolledBack, keptSteps: c.keptSteps, stepStatus: c.plan?.steps.map((s) => [s.id, s.status]) })}`);
    note(`1d core scenes ${JSON.stringify(after)} (before ${JSON.stringify(before)})`);
    // the safety property: the other actor's scene is never undone
    expect(after).toContain('Theirs D');
    expect(r.success).toBe(false);
    // what actually happened to the plan's own steps (the record says whether the reply matches it)
    const kept = ['Pre', 'Post'].filter((n) => after.includes(n));
    note(`1d plan scenes still in the project: ${JSON.stringify(kept)}; the reply's keptSteps: ${JSON.stringify(c.keptSteps)}; undoneSteps ${String(c.rollback?.undoneSteps)}`);
    expect(c.rollback?.undoneSteps).toBe(1);
    expect(kept).toEqual(['Pre']);
    // M1 (#139, fixed): the reply names b as undone and only a as kept, and says "partly rolled back"
    expect(c.keptSteps).toEqual(['a']);
    expect((c as { rolledBackSteps?: string[] }).rolledBackSteps).toEqual(['b']);
    expect(r.message).toMatch(/partly rolled back: b undone/);
    expect(c.plan?.steps.map((s) => s.status)).toEqual(['completed', 'pending', 'failed']);
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------
  // 4. sas_history_list (P4a), on the same project, then close + reopen
  // ---------------------------------------------------------------------------------------------------------------

  it('4. sas_history_list: newest first, history[0] is what user_undo pops; after close + reopen it is still listed and undo works', async () => {
    const a = await tool('scene_create', { name: 'H1', barLength: 4 });
    const b = await tool('scene_create', { name: 'H2', barLength: 4 });
    expect(a.success && b.success).toBe(true);
    await new Promise((res) => setTimeout(res, 300));
    const h = await history(5);
    note(`4 history (newest 5): ${JSON.stringify(h.undo.map((x) => ({ id: x.id, name: x.name, by: x.created_by, seqs: x.seqs })))} depth ${h.undoDepth}`);
    expect(h.undo.length).toBeGreaterThanOrEqual(2);
    const s0 = h.undo[0]!.seqs ?? [];
    const s1 = h.undo[1]!.seqs ?? [];
    expect(Math.min(...s0)).toBeGreaterThan(Math.max(...s1));
    const undo = await e().coreIntentStep(true, { actor: 'cli' });
    note(`4 intent.undo -> ${JSON.stringify(undo.ok ? undo.data : undo)}`);
    expect(undo.ok).toBe(true);
    // the core's reply names the seq it undid (`undoes`): history[0]'s newest seq
    const undoes = Number((undo.data as { undoes?: number }).undoes);
    expect(undoes).toBe(Math.max(...s0));
    await new Promise((res) => setTimeout(res, 300));
    expect(await coreSceneNames()).not.toContain('H2');
    const redo = await e().coreIntentStep(false, { actor: 'cli' });
    expect(redo.ok).toBe(true);
    await new Promise((res) => setTimeout(res, 300));
    expect(await coreSceneNames()).toContain('H2');
    const beforeClose = await history(10);
    expect((await e().coreProjectSave()).ok).toBe(true);
    await close();
    await open(pkgs.plan, 'S871 Plan');
    const reopened = await history(10);
    note(`4 after close + reopen: depth ${beforeClose.undoDepth} -> ${reopened.undoDepth}, redo ${reopened.redoDepth}; top ${JSON.stringify(reopened.undo[0] && { id: reopened.undo[0].id, name: reopened.undo[0].name, seqs: reopened.undo[0].seqs })}`);
    expect(reopened.undoDepth).toBe(beforeClose.undoDepth);
    expect(reopened.undo.map((x) => x.seqs)).toEqual(beforeClose.undo.map((x) => x.seqs));
    const u = await tool('user_undo');
    note(`4 user_undo after the reopen -> ${JSON.stringify({ success: u.success, message: u.message })}`);
    expect(u.success).toBe(true);
    await new Promise((res) => setTimeout(res, 300));
    expect(await coreSceneNames()).not.toContain('H2');
    expect(sceneNames()).not.toContain('H2');
    const r2 = await tool('user_redo');
    expect(r2.success).toBe(true);
    expect((await e().coreProjectSave()).ok).toBe(true);
    await close();
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------
  // 5. project_delete (P4a, D-681): list only
  // ---------------------------------------------------------------------------------------------------------------

  it('5. project_delete of the scratch core project: the row goes and the folder is byte-identical', async () => {
    const l = lib as LibraryIndex;
    l.recordOpened(pkgs.plan, { uuid: randomUUID(), name: 'S871 Plan', tempo: 120 }, new Date().toISOString());
    expect(l.get(pkgs.plan)).not.toBeNull();
    // #683 (2026-12-22): the open project is no longer refused; it leaves the list and stays open, like the list's
    // "Remove from list" control (pinned in project-delete-core.p4a.test.ts). This step removes it after a close.
    await open(pkgs.plan, 'S871 Plan');
    await close();
    const before = fingerprint(pkgs.plan);
    note(`5 package fingerprint: ${Object.keys(before).length} entries (${filesUnder(pkgs.plan).length} files)`);
    // through the registry: approval-gated (D-501) with no window attached
    const gated = await tool('project_delete', { projectId: coreProjectId(pkgs.plan) });
    note(`5 project_delete (closed, no approver) -> ${JSON.stringify({ success: gated.success, error: gated.error, message: gated.message })}`);
    const prev = process.env.ERRANTRY_AUTO_CONSENT;
    let del: OperationResult;
    if (gated.success) del = gated;
    else {
      process.env.ERRANTRY_AUTO_CONSENT = '1';
      try {
        del = await tool('project_delete', { projectId: coreProjectId(pkgs.plan) });
      } finally {
        if (prev === undefined) delete process.env.ERRANTRY_AUTO_CONSENT;
        else process.env.ERRANTRY_AUTO_CONSENT = prev;
      }
    }
    note(`5 project_delete (approved) -> ${JSON.stringify({ success: del.success, message: del.message, changes: del.changes })}`);
    expect(del).toMatchObject({ success: true, changes: { kind: 'core', path: pkgs.plan, folderTouched: false } });
    expect(l.get(pkgs.plan)).toBeNull();
    const list0 = await tool('list_projects');
    note(`5 list_projects right after -> ${JSON.stringify({ success: list0.success, message: list0.message, error: list0.error, projects: (list0.changes as { projects?: Array<{ path: string | null }> } | undefined)?.projects?.map((p) => p.path) })}`);
    // the session's first list of a run also rebuilds the index from the default projects folder (setTimeout 0)
    await new Promise((r) => setTimeout(r, 1_000));
    const list = await tool('list_projects');
    note(`5 list_projects after -> ${JSON.stringify({ success: list.success, projects: (list.changes as { projects?: Array<{ path: string | null }> } | undefined)?.projects?.map((p) => p.path) })}`);
    note(`5 library row after the rebuild: ${JSON.stringify(l.get(pkgs.plan))}`);
    expect(JSON.stringify(list0.changes ?? {})).not.toContain('S871 Plan.sasproject');
    // M2 (#139, fixed by D-691 "Remember removals (Recommended)"): the run's first list rebuilds the index from the
    // default projects folder; the removed package, still on disk there, is skipped (a remembered removal)
    expect(JSON.stringify(list.changes ?? {})).not.toContain('S871 Plan.sasproject');
    expect(l.get(pkgs.plan)).toBeNull();
    expect(l.isRemembered(pkgs.plan)).toBe(true);
    const after = fingerprint(pkgs.plan);
    const diff = Object.keys({ ...before, ...after }).filter((k) => before[k] !== after[k]);
    note(`5 package fingerprint after: ${Object.keys(after).length} entries, ${diff.length} differ ${JSON.stringify(diff)}`);
    expect(after).toEqual(before);
    // and it opens again (the folder is the project): the open forgets the removal, the row is back
    // through the session's open (File > Open's path), which is what forgets the removal (recordOpened)
    const so = await openCoreProject({ kind: 'core', path: pkgs.plan });
    note(`5 session open: ${JSON.stringify(so).slice(0, 400)}`);
    expect(so.success).toBe(true);
    await adopt(pkgs.plan, 'S871 Plan');
    expect(l.isRemembered(pkgs.plan)).toBe(false);
    expect(l.get(pkgs.plan)).not.toBeNull();
    expect(sceneNames()).toContain('H2');
    await close();
  }, 120_000);

  // ---------------------------------------------------------------------------------------------------------------
  // 2. arrangement_export (J10): mix + master + editable stems
  // ---------------------------------------------------------------------------------------------------------------

  it('2. arrangement_export: mix + master (sas-audio-tool) non-silent at the target; editable stems one per bussed layer, they sum to the mix', async () => {
    const HZ = { low: 110, mid: 220, solo: 330 } as const;
    await create(pkgs.mix, 'S871 Mix');
    const sceneId = randomUUID();
    const busId = randomUUID();
    const bus = { id: busId, generatorType: 'drum', levelDb: 0, muted: false, soloed: false, chain: [] };
    await submit('scene.insert', { deckId: 'loop-a', index: 0, clips: [], scene: { buses: [bus], id: sceneId, lengthBars: 4, levelDb: 0, meter: { num: 4, den: 4 }, muted: false, name: 'Mix', tracks: [] } });
    const trackIds: Record<string, string> = {};
    for (const [i, key] of (Object.keys(HZ) as Array<keyof typeof HZ>).entries()) {
      const id = randomUUID();
      trackIds[key] = id;
      const clipId = randomUUID();
      const track = {
        busId: key === 'solo' ? null : busId, chain: [], clipId, id, kind: 'midi', levelDb: key === 'mid' ? -6 : 0, muted: false, name: key, pan: key === 'mid' ? -0.5 : 0, role: null, soloed: false,
        audioClips: [], meta: { 'app.owner': '@signalsandsorcery/drum-generator' }, data: {},
      };
      await submit('track.insert', { sceneId, index: i, track, clip: { id: clipId, notes: [] } });
      const wav = path.join(audioDir, `${key}-${HZ[key]}.wav`);
      writeSine(wav, HZ[key], 8, 0.2);
      await hosting('audio.addClip', { trackId: id, filePath: wav, position: 0 });
    }
    await new Promise((r) => setTimeout(r, 300));
    await adopt(pkgs.mix, 'S871 Mix');
    const start = await job(await tool('arrangement_start'));
    note(`2 arrangement_start -> ${JSON.stringify({ success: start.success, message: start.message, error: start.error, changes: start.changes })}`);
    expect(start.success).not.toBe(false);
    expect(start.changes).toMatchObject({ stems: { upToDate: true } });
    const t0 = Date.now();
    const ex = await job(await tool('arrangement_export', { outputs: ['mix', 'master', 'stems', 'editableStems'], path: exportDir, name: 'S871', tail: '0' }), 300_000);
    const files = ((ex.changes as { files?: Array<{ kind: string; label: string; path: string; sampleRate: number; bitDepth: number; peakDbfs: number }> } | undefined)?.files ?? []);
    const master = (ex.changes as { master?: Record<string, unknown> } | undefined)?.master;
    note(`2 arrangement_export (${Date.now() - t0} ms) -> ${JSON.stringify({ success: ex.success, message: ex.message, error: ex.error, warnings: (ex.changes as { warnings?: unknown })?.warnings })}`);
    note(`2 files: ${JSON.stringify(files.map((f) => ({ kind: f.kind, label: f.label, file: path.basename(f.path), rate: f.sampleRate, bits: f.bitDepth, peak: f.peakDbfs })))}`);
    note(`2 master report: ${JSON.stringify(master)}`);
    // the async job's result is the export's own (its `changes`; `success: false` only on a failure)
    expect(ex.success).not.toBe(false);
    const mix = files.find((f) => f.kind === 'mix')!;
    const mastered = files.find((f) => f.kind === 'master')!;
    const editable = files.filter((f) => f.kind === 'editable');
    const stems = files.filter((f) => f.kind === 'stem');
    expect(mix).toBeDefined();
    expect(mastered).toBeDefined();
    // one editable stem per BUSSED layer (low, mid), none for the unbussed solo
    expect(editable.length).toBe(2);
    expect(editable.some((f) => /low/.test(f.label)) && editable.some((f) => /mid/.test(f.label))).toBe(true);
    expect(editable.some((f) => /solo/.test(f.label))).toBe(false);
    const m = readWav(mix.path);
    const mm = readWav(mastered.path);
    const from = Math.round(0.5 * m.rate);
    const to = Math.round(3.5 * m.rate);
    const ampMix = Object.fromEntries(Object.entries(HZ).map(([k, hz]) => [k, amplitude(m.ch[0]!, m.rate, hz, from, to)]));
    note(`2 mix: ${m.ch[0]!.length} frames @ ${m.rate}, ${m.ch.length} ch, peak ${db(peakOf(m.ch[0]!)).toFixed(2)} dBFS, rms ${db(rms(m.ch[0]!)).toFixed(2)} dBFS; L amps ${JSON.stringify(ampMix)}`);
    note(`2 master: ${mm.ch[0]!.length} frames @ ${mm.rate}, peak ${db(Math.max(peakOf(mm.ch[0]!), peakOf(mm.ch[1] ?? mm.ch[0]!))).toFixed(2)} dBFS, rms ${db(rms(mm.ch[0]!)).toFixed(2)} dBFS`);
    for (const k of Object.keys(HZ)) expect(ampMix[k]).toBeGreaterThan(0.02);
    expect(db(peakOf(mm.ch[0]!))).toBeGreaterThan(-20);
    // loudness: the master's own report and an independent `sas-audio-tool loudness` of the file
    const lufs = spawnSync(AUDIO_TOOL, ['loudness', '--input', mastered.path], { encoding: 'utf8', timeout: 60_000 });
    note(`2 sas-audio-tool loudness (master) -> exit ${String(lufs.status)} ${(lufs.stdout ?? '').trim().split('\n').pop()}`);
    const mixL = spawnSync(AUDIO_TOOL, ['loudness', '--input', mix.path], { encoding: 'utf8', timeout: 60_000 });
    note(`2 sas-audio-tool loudness (mix) -> exit ${String(mixL.status)} ${(mixL.stdout ?? '').trim().split('\n').pop()}`);
    const rep = JSON.parse((lufs.stdout ?? '').trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
    const integrated = Number(rep.lufs);
    const tp = Number(rep.true_peak_dbtp);
    note(`2 master integrated ${integrated} LUFS (target -14), true peak ${tp} dBTP (ceiling -1)`);
    expect(Math.abs(integrated - -14)).toBeLessThan(1);
    if (Number.isFinite(tp)) expect(tp).toBeLessThanOrEqual(-0.9);
    // the sum: editable (low, mid; pre-bus, bus at 0 dB with no FX) + the unbussed solo's stem == the mix
    const soloStem = stems.find((f) => /solo/.test(f.label));
    expect(soloStem).toBeDefined();
    const parts = [...editable, soloStem!].map((f) => readWav(f.path));
    let worst = -Infinity;
    for (let c = 0; c < m.ch.length; c++) {
      const n = Math.min(m.ch[c]!.length, ...parts.map((p) => p.ch[c]!.length));
      const res = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (const p of parts) s += p.ch[c]![i]!;
        res[i] = s - m.ch[c]![i]!;
      }
      const rel = db(rms(res)) - db(rms(m.ch[c]!.subarray(0, n)));
      note(`2 ch${c}: lengths mix ${m.ch[c]!.length} parts ${JSON.stringify(parts.map((p) => p.ch[c]!.length))}; residual rms ${db(rms(res)).toFixed(2)} dBFS, ${rel.toFixed(2)} dB re the mix, peak |res| ${db(peakOf(res)).toFixed(2)} dBFS`);
      worst = Math.max(worst, rel);
    }
    note(`2 worst residual ${worst.toFixed(2)} dB re the mix (tolerance -60 dB)`);
    expect(worst).toBeLessThan(-60);
    // each editable stem is its layer alone: low's has 110 Hz, not 220/330
    for (const f of editable) {
      const w = readWav(f.path);
      const a = Object.fromEntries(Object.entries(HZ).map(([k, hz]) => [k, amplitude(w.ch[0]!, w.rate, hz, from, to)]));
      note(`2 editable '${f.label}': L amps ${JSON.stringify(a)}`);
    }
    await close();
  }, 400_000);

  // ---------------------------------------------------------------------------------------------------------------
  // 6. A first song, made only with tools
  // ---------------------------------------------------------------------------------------------------------------

  it('6. a first song by tools alone: tempo, two scenes of own sounds, levels, an arrangement; the export has them in order, and again after a reopen', async () => {
    const HZ = { bass: 110, lead: 330, hook: 550 } as const;
    const did = async (name: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
      const r = await job(await tool(name, params));
      note(`6 ${name} ${JSON.stringify(params).slice(0, 120)} -> ${r.success === false ? 'FAILED ' : ''}${r.message ?? r.error ?? ''}`);
      if (r.success === false) throw new Error(`${name}: ${JSON.stringify(r).slice(0, 800)}`);
      return (r.changes ?? {}) as Record<string, unknown>;
    };
    /** The left channel's amplitude of each sound in every bar of the exported mix. */
    const heard = async (name: string): Promise<{ bars: number; at: Array<Record<keyof typeof HZ, number>> }> => {
      const files = (await did('arrangement_export', { outputs: ['mix'], path: exportDir, name, tail: '0' })).files as Array<{ kind: string; path: string }>;
      const w = readWav(files.find((f) => f.kind === 'mix')!.path);
      const bar = (w.rate * 60 * 4) / 90;
      const bars = Math.round(w.ch[0]!.length / bar);
      const at = Array.from({ length: bars }, (_, b) => {
        const [from, to] = [Math.round((b + 0.1) * bar), Math.round((b + 0.9) * bar)];
        return Object.fromEntries(Object.entries(HZ).map(([k, hz]) => [k, amplitude(w.ch[0]!, w.rate, hz, from, to)])) as Record<keyof typeof HZ, number>;
      });
      return { bars, at };
    };
    const pkg = path.join(home, 'Projects', 'First Song.sasproject');
    mockSharedEngine = e();
    await create(pkg, 'First Song');
    await did('dsl_set_tempo', { bpm: 90 });
    const wavs = Object.entries(HZ).map(([k, hz]) => {
      const f = path.join(audioDir, `first-${k}.wav`);
      writeSine(f, hz, 12, 0.2);
      return f;
    });
    const ids = ((await did('import_samples', { paths: wavs })).samples as Array<{ id: string }>).map((x) => x.id);
    expect(ids).toHaveLength(3);
    for (const [scene, sounds] of [['Verse', [0, 1]], ['Chorus', [0, 2]]] as Array<[string, number[]]>) {
      const { sceneId } = await did('scene_create', { name: scene, barLength: 4 });
      expect(await did('scene_activate', { sceneId })).toMatchObject({ activatedScene: scene, activatedId: sceneId });
      for (const i of sounds) {
        const { trackId } = await did('add_sample_track', { sampleId: ids[i] });
        if (i === 1) await did('dsl_track_volume', { trackId, volume: 0 });
        if (i === 1) await did('user_undo'); // a slip taken back
      }
    }
    await did('arrangement_start');
    // Verse, Chorus, Verse
    const first = (await did('arrangement_get')).instances as Array<{ scene?: string; label?: string }>;
    note(`6 arranged at the start: ${JSON.stringify(first).slice(0, 400)}`);
    await did('arrangement_insert_instance', { scene: 'Verse' });
    await did('arrangement_start');
    const made = await heard('First');
    note(`6 heard: ${JSON.stringify(made)}`);
    const shape = made.at.map((b) => (b.lead > 0.05 ? 'V' : '') + (b.hook > 0.05 ? 'C' : '') + (b.bass > 0.05 ? '' : '!')).join('');
    expect(shape).toBe('VVVVCCCCVVVV');

    await close();
    await open(pkg, 'First Song');
    const again = await heard('First again');
    expect(again.bars).toBe(made.bars);
    again.at.forEach((b, i) => (Object.keys(HZ) as Array<keyof typeof HZ>).forEach((k) => expect(b[k]).toBeCloseTo(made.at[i]![k], 3)));
    await close();
    mockSharedEngine = null;
  }, 400_000);

  // ---------------------------------------------------------------------------------------------------------------
  // 3. remove_project_sample (D-688) + the core's GC
  // ---------------------------------------------------------------------------------------------------------------

  const ids: Record<string, string> = {};
  let kickTrack = '';

  it('3a. remove_project_sample: refused while a clip uses it; removed after the track is deleted; an unplaced one is removed', async () => {
    await create(pkgs.samples, 'S871 Samples');
    await submit('scene.insert', { deckId: 'loop-a', index: 0, clips: [], scene: { buses: [], id: randomUUID(), lengthBars: 4, levelDb: 0, meter: { num: 4, den: 4 }, muted: false, name: 'Samples', tracks: [] } });
    await adopt(pkgs.samples, 'S871 Samples');
    const kick = path.join(audioDir, 'kick-110.wav');
    const pad = path.join(audioDir, 'pad-330.wav');
    const keep = path.join(audioDir, 'keep-220.wav');
    writeSine(kick, 110, 4);
    writeSine(pad, 330, 4);
    writeSine(keep, 220, 4);
    const imp = await tool('import_samples', { paths: [kick, pad, keep] });
    expect(imp).toMatchObject({ success: true, changes: { imported: 3 } });
    [ids.kick, ids.pad, ids.keep] = (imp.changes as { sampleIds: string[] }).sampleIds;
    await new Promise((r) => setTimeout(r, 1_500));
    expect((await coreIndex()).map((s) => s.id)).toEqual([ids.kick, ids.pad, ids.keep]);
    const add = await tool('add_sample_track', { sampleId: ids.kick });
    expect(add.success).toBe(true);
    kickTrack = String((add.changes as { trackId: string }).trackId);

    const inUse = await tool('remove_project_sample', { sampleId: ids.kick });
    note(`3a remove kick while placed -> ${JSON.stringify({ success: inUse.success, error: inUse.error, message: inUse.message, uses: (inUse.changes as { uses?: unknown })?.uses })}`);
    expect(inUse).toMatchObject({ success: false, error: 'sample_in_use', changes: { uses: [expect.objectContaining({ trackId: kickTrack })] } });
    await new Promise((r) => setTimeout(r, 800));
    expect((await coreIndex()).map((s) => s.id)).toEqual([ids.kick, ids.pad, ids.keep]);

    const del = await tool('sample_track_delete', { trackId: kickTrack });
    note(`3a sample_track_delete -> ${JSON.stringify({ success: del.success, error: del.error, message: del.message })}`);
    expect(del.success).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    const rm = await tool('remove_project_sample', { sampleId: ids.kick });
    note(`3a remove kick after the track delete -> ${JSON.stringify({ success: rm.success, error: rm.error, message: rm.message })}`);
    expect(rm).toMatchObject({ success: true, changes: { sampleId: ids.kick } });
    const rmPad = await tool('remove_project_sample', { sampleId: ids.pad });
    expect(rmPad.success).toBe(true);
    const again = await tool('remove_project_sample', { sampleId: ids.pad });
    note(`3a remove pad twice -> ${JSON.stringify({ error: again.error, message: again.message })}`);
    expect(again).toMatchObject({ success: false, error: 'sample_not_found' });
    await new Promise((r) => setTimeout(r, 1_500));
    const idx = await coreIndex();
    note(`3a core index after the removes: ${JSON.stringify(idx.map((s) => s.id))}`);
    expect(idx.map((s) => s.id)).toEqual([ids.keep]);
    const placeRemoved = await tool('add_sample_track', { sampleId: ids.pad });
    expect(placeRemoved).toMatchObject({ success: false, error: 'sample_not_found' });
    // two commits: GC keeps what EITHER manifest lists (ADR 0002)
    expect((await e().coreProjectSave()).ok).toBe(true);
    await e().coreEntityPutData({ target: { kind: 'project' }, key: 'sas-app/s871Touch', value: 1, undo: false, actor: 'cli' });
    expect((await e().coreProjectSave()).ok).toBe(true);
    await close();
    const blobs = filesUnder(path.join(pkgs.samples, 'audio'));
    note(`3a after the close: audio/ ${JSON.stringify(blobs)}; trash/ ${JSON.stringify(filesUnder(path.join(pkgs.samples, 'trash')))}`);
    for (const k of ['kick', 'pad', 'keep']) expect(blobs).toContain(`${shaOf(ids[k]!)}.wav`);
  }, 120_000);

  it('3b. reopen two days later (mtimes moved back): the unplaced removed blob is trashed; the once-placed one is kept for its undo; undo of the delete still sounds', async () => {
    // two days, not three (S-924): past the core GC grace (24 h, OpenOptions::default) yet under the 3-day age at
    // which the macOS dirhelper (daily, 03:35) deletes $TMPDIR files, so the backdated blobs survive the test
    const past = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    for (const f of filesUnder(path.join(pkgs.samples, 'audio'))) fs.utimesSync(path.join(pkgs.samples, 'audio', f), past, past);
    note(`3b moved the mtimes of audio/* back to ${past.toISOString()} (the binary has no GC clock seam)`);
    await open(pkgs.samples, 'S871 Samples');
    const opened = Date.now();
    const trash = path.join(pkgs.samples, 'trash');
    const trashed = (k: string): boolean => filesUnder(trash).some((f) => f.includes(shaOf(ids[k]!)));
    while (!trashed('pad') && Date.now() - opened < 100_000) await new Promise((r) => setTimeout(r, 1_000));
    await new Promise((r) => setTimeout(r, 3_000));
    note(`3b ${Math.round((Date.now() - opened) / 1000)} s after the reopen: audio/ ${JSON.stringify(filesUnder(path.join(pkgs.samples, 'audio')))}; trash/ ${JSON.stringify(filesUnder(trash))}`);
    expect(trashed('pad')).toBe(true);
    expect(trashed('keep')).toBe(false);
    const kickKept = fs.existsSync(path.join(pkgs.samples, 'audio', `${shaOf(ids.kick!)}.wav`));
    note(`3b the removed-but-once-placed kick blob: ${kickKept ? 'KEPT in audio/ (a kept log line names it: its undo can reach it)' : 'TRASHED'}`);
    expect(kickKept).toBe(true);
    // the user undoes the track delete: the clip comes back and still sounds
    const u = await tool('user_undo');
    note(`3b user_undo (the sample_track_delete) -> ${JSON.stringify({ success: u.success, message: u.message })}`);
    expect(u.success).toBe(true);
    await new Promise((r) => setTimeout(r, 500));
    await adopt(pkgs.samples, 'S871 Samples');
    const back = findCoreTrack(activeCoreDocument()!.doc.project, kickTrack);
    expect(back?.track.audioClips.length).toBe(1);
    const scene = coreScenes(activeCoreDocument()!.doc.project)[0]!.scene;
    const r = await e().sceneRenderOnly(scene.id);
    if (!r.ok) throw new Error(`scene.renderOnly: ${r.errorCode ?? ''} ${r.error ?? ''}`);
    const out = r.data as unknown as { outputPath?: string; renderedPath?: string; filePath?: string };
    const file = out.outputPath ?? out.renderedPath ?? out.filePath ?? '';
    const w = readWav(file);
    const k = amplitude(w.ch[0]!, w.rate, 110, Math.round(0.5 * w.rate), Math.round(3.5 * w.rate));
    note(`3b render after the undo: ${path.basename(file)} kick@110Hz=${k.toFixed(4)}`);
    expect(k).toBeGreaterThan(0.05);
    labRm(file);
    // the restored track uses a sample the index no longer lists: what remove / place answer now
    const rm = await tool('remove_project_sample', { sampleId: ids.kick });
    note(`3b remove kick (restored clip, record gone) -> ${JSON.stringify({ success: rm.success, error: rm.error, message: rm.message })}`);
    const place = await tool('add_sample_track', { sampleId: ids.kick });
    note(`3b add_sample_track kick (record gone) -> ${JSON.stringify({ success: place.success, error: place.error, message: place.message })}`);
    expect(mockToasts.filter((t) => /could not be saved/i.test(t))).toEqual([]);
    await close();
  }, 180_000);
});
