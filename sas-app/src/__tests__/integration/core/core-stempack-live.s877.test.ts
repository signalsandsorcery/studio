/**
 * @jest-environment node
 *
 * S-877 live proof (sas-app-mgmt #141): `arrangement_export {outputs: ["stempack"]}` (D-694 / D-698) through the app's
 * REAL core-route tools (ToolRegistry.execute) against a REAL lab `sas-core`, over the wire, with the real
 * `sas-audio-tool`, on fresh scratch projects of generated sines only (never album data, D-452). Each project has three
 * scenes (a 4/4 Intro with a bus carrying a Motion LFO filter, two bussed layers and an unbussed one; a 3/4 Verse, the
 * meter change, with its own bus and an unbussed layer; a 4/4 Chorus, unbussed only), one pickup bar and no tail. Two
 * variants: the device at 48 kHz, and at 44.1 kHz (the package is resampled to 48 kHz by sas-audio-tool).
 *
 * Proven per variant:
 *   (a) the manifest is valid: the stempack/0 JSON Schema (Ajv 2020 strict, the app's copy), the exporter's
 *       cross-member rules, every file listed with its sha256 and size, nothing unlisted in the package;
 *   (b) every stem and the fallback mix decode (the test decoder: CRCs + MD5) to one length at 48 kHz, the manifest's;
 *   (c) frame 0 is the first pickup bar: the pickup plays the Intro's LAST loop bar (a 440 Hz bar), bar 1 its first;
 *   (d) the sections match the arrangement as cued: labels, bars, the 48 kHz frames on the absolute grid, the starts;
 *   (e) the decoded stems at their gains sum to the decoded fallback mix below -60 dB, the bus FX baked in (the Intro
 *       bus stem's 880 Hz layer is modulated by the Motion LFO; its input is a steady sine);
 *   (f) a cancel mid-export (in the package phase: encoding at 48 kHz, resampling at 44.1 kHz) leaves nothing.
 *
 * The 44.1 kHz variant needs a lab core whose dummy device can run at 44.1 kHz (`--dummy-sample-rate`, a LOCAL lab
 * probe: sas-core has no such flag at l2-package 0bada7d4; the dummy device is fixed at 48 kHz). Without it that
 * variant is skipped and says why.
 *
 * Run ONLY with `npm run test:core -- --core-bin <path> src/__tests__/integration/core/core-stempack-live.s877.test.ts`
 * (scripts/run-core-tests-isolated.js) from a shell that sourced the core's `tools/lab-env.sh` (lab root inside
 * ~/sas-lab/home). Ports 12577 / 12578 by default (SAS_CORE_TEST_PORT and +1; never 9998-10010, 7655, 19100); the only
 * processes started are the cores (stopped through their owned handles in afterAll) and sas-audio-tool
 * (by the exporter). Every removal is checked to be inside the lab root first (labRm).
 */
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { OwnedAudioToolChildren, stopOwnedChild } from './owned-audio-tool-children';
import * as net from 'net';
import { createHash, randomUUID } from 'crypto';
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
jest.mock('../../../main/toast-helper', () => ({ showToast: (): void => undefined }));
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
import { coreDocumentStoreFor, peekCoreDocumentStore, _resetCoreDocumentRuntimeForTests } from '../../../main/services/core-document-runtime';
import { setCurrentCoreProject, type CoreProjectState } from '../../../main/services/core-project-state';
import { coreAppDataBeforeClose, coreAppDataOnClose, makeCoreAppDataClient, _setCoreAppDataClientForTests } from '../../../main/services/core-app-data';
import { installCorePanelDataPort } from '../../../main/services/core-panel-data-storage';
import { registerCorePanelDataPort } from '../../../main/services/core-panel-data-port';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../main/services/core-plugin-hosting';
import { _setCoreSampleLibraryForTests } from '../../../main/services/core-sample-tracks';
import { _resetCoreProjectSamplesForTests } from '../../../main/services/core-project-samples';
import { _setCoreTransportEngineForTests, type CoreTransportEngine } from '../../../main/services/core-arrangement-transport';
import { _setCoreArrangementClientForTests } from '../../../main/services/core-arrangement-doc';
import { arrangementDocClientOf } from '../../../audio-engine/arrangement-doc-client';
import { launchBatchIdMinter } from '../../../audio-engine/arrangement-batch-ids';
import { _setCoreExportMasteringForTests } from '../../../main/tools/core/core-transport-handlers';
import { setCoreProjectSessionDeps, _resetCoreProjectSessionForTests, type CoreProjectSessionDeps } from '../../../main/services/core-project-session';
import { coreProjectId } from '../../../shared/types/project-ref';
import { IntentLog } from '../../../main/services/intent-log';
import { JobManager } from '../../../main/services/job-manager';
import { ToolRegistry } from '../../../main/services/tool-registry';
import { CORE_ROUTED_TOOLS } from '../../../main/tools/tool-core-classification';
import { stempackCrossMemberErrors, type StempackManifest } from '../../../main/services/arranger/stempack-export';
import { decodeFlac } from '../../../main/services/arranger/__tests__/flac-decode-fixture';
import { runStempackValidate, stempackCli, stempackSchemaValidator } from '../../../main/services/arranger/__tests__/stempack-fixtures';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

const CORE_BIN = process.env.SAS_CORE_BIN ?? '';
const LAB_ROOT = process.env.SAS_CORE_TEST_LAB_ROOT ?? '';
const PORT = Number(process.env.SAS_CORE_TEST_PORT ?? '12577');
const AUDIO_TOOL = process.env.SAS_AUDIO_TOOL_BIN ?? path.resolve(__dirname, '../../../../resources/audio-tool/arm64/sas-audio-tool');
const LIVE_PORT = (p: number): boolean => (p >= 9998 && p <= 10010) || p === 7655 || p === 19100 || p === 17655;
const describeCore = CORE_BIN && LAB_ROOT ? describe : describe.skip;
const PACK_RATE = 48_000;
const BPM = 120;
const SPQ = 60 / BPM; // seconds per quarter note

/** Does this core binary take `--dummy-sample-rate` (the local lab probe)? */
function coreTakesDummyRate(): boolean {
  if (!CORE_BIN) return false;
  const h = spawnSync(CORE_BIN, ['--help'], { encoding: 'utf8', timeout: 10_000 });
  return (h.stdout ?? '').includes('--dummy-sample-rate');
}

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

/** A 16-bit stereo WAV at `rate` of consecutive sine segments `[hz, seconds]` (generated: never a real sample). */
function writeSegments(file: string, rate: number, segments: Array<[number, number]>, amp: number): void {
  const total = segments.reduce((n, [, s]) => n + Math.round(rate * s), 0);
  const data = Buffer.alloc(total * 4);
  let i = 0;
  for (const [hz, seconds] of segments) {
    const n = Math.round(rate * seconds);
    for (let k = 0; k < n; k++, i++) {
      const v = Math.round(amp * 32767 * Math.sin((2 * Math.PI * hz * k) / rate));
      data.writeInt16LE(v, i * 4);
      data.writeInt16LE(v, i * 4 + 2);
    }
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 4, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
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

/** A FLAC decoded to floats per channel (24-bit → /2^23), checked by the test decoder (CRCs + MD5). */
function readFlac(file: string): { rate: number; bits: number; frames: number; md5Ok: boolean; ch: Float64Array[] } {
  const d = decodeFlac(file);
  const scale = 2 ** (d.bitsPerSample - 1);
  return { rate: d.sampleRate, bits: d.bitsPerSample, frames: d.totalFrames, md5Ok: d.md5Ok, ch: d.samples.map((s) => Float64Array.from(s, (v) => v / scale)) };
}

/** Every file under `dir`, relative, recursively (dot files included). */
/** Everything under `dir`, relative to it, with `/` on every system, as a manifest writes it. */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(`${path.relative(dir, p)}/`, ...filesUnder(p).map((f) => `${path.relative(dir, p)}/${f}`));
    else out.push(path.relative(dir, p));
  }
  return out;
}

/** D-452: every removal this suite makes is refused outside its own lab root. */
function labRm(p: string): void {
  if (!LAB_ROOT || !isUnderHome(path.resolve(p), LAB_ROOT) || path.resolve(p) === path.resolve(LAB_ROOT)) {
    throw new Error(`[s877] refusing to remove ${p}: not inside the lab root ${LAB_ROOT}`);
  }
  fs.rmSync(p, { force: true, recursive: true });
}

// The song (both variants): tempo 120, Intro 4 bars 4/4 (+1 pickup bar), Verse 2 bars 3/4, Chorus 2 bars 4/4.
const SECTIONS = [
  { label: 'Intro', bars: 4, num: 4, den: 4 },
  { label: 'Verse', bars: 2, num: 3, den: 4 },
  { label: 'Chorus', bars: 2, num: 4, den: 4 },
] as const;
const PICKUP = 1;
const HZ = { kick: 110, kickLast: 440, hat: 880, bass: 165, kick2: 220, bass2: 330, lead: 660 } as const;
/** The expected package grid at 48 kHz (computed here, not by the exporter): frame(qn) = floor(qn·60·48000/bpm + 0.5). */
function expectedGrid(): { sections: Array<{ label: string; bars: number; frames: number; startFrame: number }>; total: number; pickupFrames: number } {
  const f = (qn: number): number => Math.floor((qn * 60 * PACK_RATE) / BPM + 0.5);
  let qn = 0;
  const sections = SECTIONS.map((s, i) => {
    const bars = s.bars + (i === 0 ? PICKUP : 0);
    const start = f(qn);
    qn += bars * ((s.num * 4) / s.den);
    return { label: s.label, bars, frames: f(qn) - start, startFrame: start };
  });
  return { sections, total: f(qn), pickupFrames: f(PICKUP * 4) };
}

interface Variant {
  rate: number;
  port: number;
  /** null: runnable; else why it is skipped. */
  skip: string | null;
}

const VARIANTS: Variant[] = [
  { rate: 48_000, port: PORT, skip: null },
  { rate: 44_100, port: PORT + 1, skip: coreTakesDummyRate() ? null : 'this sas-core has no --dummy-sample-rate (its dummy device runs at 48 kHz only), so a 44.1 kHz project cannot be made on it' },
];

const record: string[] = [];
const note = (s: string): void => {
  record.push(s);
};

describeCore('S-877 live proof on a lab sas-core: arrangement_export outputs ["stempack"]', () => {
  beforeAll(() => {
    // the lab rule (one helper: Mac B's ~/sas-lab/home root, or the runner's own fresh temp root outside the real home)
    const labViolation = currentCoreLabRootViolation(LAB_ROOT);
    if (labViolation) throw new Error(`[s877] ${labViolation}`);
    for (const v of VARIANTS) if (LIVE_PORT(v.port)) throw new Error(`[s877] port ${v.port} is a live S&S port`);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterAll(() => {
    jest.restoreAllMocks();
    process.stdout.write(`[s877 stempack live proof, lab core ${CORE_BIN}]\n${record.join('\n')}\n`);
  });

  describe.each(VARIANTS)('the device at $rate Hz', (v) => {
    const run = v.skip ? it.skip : it;
    const tag = `${v.rate / 1000}k`;
    let core: ChildProcess | null = null;
    const audioToolChildren = new OwnedAudioToolChildren();
    let engine: EngineClient | null = null;
    let unsubscribe: (() => void) | null = null;
    let current = '';
    let exportDir = '';
    let pkg = '';
    let packDir = '';
    let cuedState: Record<string, unknown> = {};
    let arrangementView: Record<string, unknown> = {};
    if (v.skip) note(`${tag}: SKIPPED — ${v.skip}`);

    const e = (): EngineClient => engine as EngineClient;
    const call = (method: string, params: Record<string, unknown> = {}): Promise<BridgeResult<unknown>> =>
      (e() as unknown as { callMethod: (m: string, p: Record<string, unknown>) => Promise<BridgeResult<unknown>> }).callMethod(method, params);
    const tool = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => ToolRegistry.getInstance().execute(name, params, { provenance: 'user' });
    const job = async (started: OperationResult, ms = 300_000): Promise<OperationResult> => {
      if (!started.success) return started;
      const id = (started.changes as { jobId?: string } | undefined)?.jobId;
      if (!id) return started;
      const j = await JobManager.getInstance().waitForCompletion(String(id), ms);
      note(`${tag} job ${id} (${started.action}) -> ${j.status}${j.error ? ` error=${j.error}` : ''}`);
      return (j.result as OperationResult | undefined) ?? { success: false, action: started.action, message: j.error ?? j.status, error: j.error ?? j.status };
    };
    const submit = async (command: string, params: Record<string, unknown>): Promise<number> => {
      const r = parseSubmitReply('intent.submit', await e().coreIntentSubmit({ command, params, actor: 'cli' }));
      if (!r.ok) throw new Error(`${command}: ${JSON.stringify(r)}`);
      return r.data.seq;
    };
    const hosting = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      const r: BridgeResult<unknown> = await e().coreHostingCall(method, { ...params, actor: 'cli' });
      if (!r.ok) throw new Error(`${method}: ${r.errorCode ?? ''} ${r.error ?? ''}`);
      return r.data;
    };
    const snapshot = async (): Promise<Record<string, unknown>> => {
      const s = await e().coreProjectSnapshot();
      if (!s.ok) throw new Error(`project.snapshot: ${s.error ?? ''}`);
      return s.data as Record<string, unknown>;
    };
    const adopt = async (p: string, name: string): Promise<void> => {
      unsubscribe?.();
      _resetCoreDocumentRuntimeForTests(() => undefined);
      const client = makeCoreProjectClient(async () => e(), () => () => undefined);
      const projectRef = coreProjectId(p);
      const snap = await snapshot();
      const r = coreDocumentStoreFor(client).reset(snap, projectRef);
      if (!r.ok) throw new Error(r.error);
      unsubscribe = e().onEvent((ev) => peekCoreDocumentStore()?.handleEvent(ev.eventName, (ev.params ?? {}) as Record<string, unknown>));
      const openEpoch = typeof snap.openEpoch === 'string' ? snap.openEpoch : null;
      setCurrentCoreProject({
        id: projectRef, path: p, uuid: randomUUID(), name, tempo: BPM, mode: 'readWrite', readOnly: false, readOnlyWhy: null, openEpoch,
        seq: 0, committed: { generation: 1, lastSeq: 0 }, notices: [], openedAt: Date.now(),
      } as unknown as CoreProjectState);
      current = p;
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
    /** Run one export; `onProgress` sees every progress message of its job (the cancel's hook). */
    const exportPack = async (name: string, onProgress?: (msg: string, pct: number) => void): Promise<{ r: OperationResult; ms: number; messages: string[]; childrenFrom: number }> => {
      const jm = JobManager.getInstance();
      const real = jm.updateProgress.bind(jm);
      const messages: string[] = [];
      const spy = jest.spyOn(jm, 'updateProgress').mockImplementation((jobId: string, pct: number, msg?: string) => {
        real(jobId, pct, msg);
        if (msg && messages[messages.length - 1] !== msg) messages.push(`${pct}% ${msg}`);
        if (msg) onProgress?.(msg, pct);
      });
      const t0 = Date.now();
      const childrenFrom = audioToolChildren.checkpoint();
      try {
        const r = await job(await tool('arrangement_export', { outputs: ['stempack'], path: exportDir, name, tail: '0' }));
        return { r, ms: Date.now() - t0, messages, childrenFrom };
      } finally {
        spy.mockRestore();
      }
    };

    beforeAll(async () => {
      if (v.skip) return;
      const home = process.env.HOME ?? '';
      if (await portBusy(v.port)) throw new Error(`[s877] something already listens on ${v.port}`);
      const rateArgs = v.rate === 48_000 ? [] : ['--dummy-sample-rate', String(v.rate)];
      const args = ['--port', String(v.port), '--use-dummy-device', '--lab-root', LAB_ROOT, ...rateArgs];
      const check = spawnSync(CORE_BIN, [...args, '--check-only'], { encoding: 'utf8', timeout: 10_000 });
      if (check.status !== 0 || parseCoreBuildMarker(check.stdout ?? '') !== 'lab') {
        throw new Error(`sas-core --check-only refused or is not a lab build (exit ${String(check.status)}): ${(check.stderr ?? '').trim()}`);
      }
      core = spawn(CORE_BIN, args, { env: { ...process.env, SAS_REQUIRE_ISOLATED_HOME: '1', SAS_EXIT_WITH_PARENT: '1' }, stdio: ['ignore', 'ignore', 'pipe'] });
      core.stderr?.on('data', (d: Buffer) => record.push(`${tag} core stderr: ${d.toString().trim().slice(0, 300)}`));
      note(`${tag}: spawned sas-core pid ${String(core.pid)} on 127.0.0.1:${v.port} (${args.slice(2).join(' ')}); audio tool ${AUDIO_TOOL}`);
      await waitForPort(v.port, 30_000);
      engine = new EngineClient({ enginePort: v.port });
      await engine.initialize();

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
      _setCoreTransportEngineForTests(e() as unknown as CoreTransportEngine);
      _setCoreArrangementClientForTests(async () => arrangementDocClientOf(e() as never, { batchIds: launchBatchIdMinter() }));
      // the one seam: WHERE the audio tool is (the installer needs Electron's userData); convert runs for real
      _setCoreExportMasteringForTests({
        tool: async () => (fs.existsSync(AUDIO_TOOL) ? { command: AUDIO_TOOL, spawn: audioToolChildren.spawn } : null),
      });
      _resetCoreHostingForTests();
      _resetCoreProjectSamplesForTests();
      installCorePanelDataPort();
      setCoreProjectSessionDeps({
        library: () => null,
        defaultProjectsFolder: () => path.join(home, 'Projects'),
        homeDir: () => home,
        now: () => new Date(),
        warn: (m: string) => note(`${tag} session warn: ${m}`),
        notifyLibraryChanged: () => undefined,
      } as unknown as CoreProjectSessionDeps);
      _setIntentInFlightStoreForTests(new IntentInFlightStore(path.join(home, `core-intent-inflight-${tag}.json`), (m) => note(`${tag} inflight: ${m}`)));
      exportDir = path.join(home, `Exports-${tag}`);
      fs.mkdirSync(exportDir, { recursive: true });
      pkg = path.join(home, 'Projects', `S877 ${tag}.sasproject`);
    }, 60_000);

    afterAll(async () => {
      if (v.skip) return;
      if (current) await close().catch((err: unknown) => note(`${tag} close in afterAll: ${String(err)}`));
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
      setCurrentCoreProject(null);
      _resetCoreDocumentRuntimeForTests(null);
      ToolRegistry.getInstance().clear();
      await engine?.shutdown().catch(() => undefined);
      engine = null;
      await Promise.all([
        audioToolChildren.dispose(),
        core?.pid !== undefined && core.exitCode === null && core.signalCode === null ? stopOwnedChild(core) : null,
      ]);
      if (core?.pid !== undefined) note(`${tag}: closed sas-core pid ${core.pid}`);
      core = null;
    }, 30_000);

    run('builds the scratch song (3 scenes, a bus with a Motion LFO, unbussed layers, 4/4 → 3/4 → 4/4, one pickup bar) and cues it', async () => {
      const home = process.env.HOME ?? '';
      const audioDir = path.join(home, `Generated-${tag}`);
      fs.mkdirSync(audioDir, { recursive: true });
      fs.mkdirSync(path.dirname(pkg), { recursive: true });
      expect(parseOpenReply('project.new', await e().coreProjectNew(pkg, `S877 ${tag}`))).toMatchObject({ ok: true });
      const rate = (await call('audio.getEngineSampleRate')) as BridgeResult<{ sampleRate?: number }>;
      note(`${tag} audio.getEngineSampleRate -> ${JSON.stringify(rate)}`);
      expect(rate.ok && Number((rate.data as { sampleRate?: number }).sampleRate)).toBe(v.rate);
      // layers: [scene index, name, hz segments, amp, bussed, role, owner]
      const sceneIds = SECTIONS.map(() => randomUUID());
      const busIds = [randomUUID(), randomUUID(), null];
      for (const [i, s] of SECTIONS.entries()) {
        const buses = busIds[i] ? [{ id: busIds[i], generatorType: 'drum', levelDb: i === 1 ? -3 : 0, muted: false, soloed: false, chain: [] }] : [];
        await submit('scene.insert', { deckId: 'loop-a', index: i, clips: [], scene: { buses, id: sceneIds[i], lengthBars: s.bars, levelDb: 0, meter: { num: s.num, den: s.den }, muted: false, name: s.label, tracks: [] } });
      }
      const loopSeconds = (i: number): number => SECTIONS[i]!.bars * ((SECTIONS[i]!.num * 4) / SECTIONS[i]!.den) * SPQ;
      const layers: Array<{ scene: number; name: string; segs: Array<[number, number]>; amp: number; bus: string | null; role: string; owner: string; levelDb?: number; pan?: number }> = [
        // the Intro's kick: bars 1-3 at 110 Hz, its last bar at 440 Hz (the pickup bar must play THAT bar)
        { scene: 0, name: 'kick', segs: [[HZ.kick, 3 * 4 * SPQ], [HZ.kickLast, 4 * SPQ]], amp: 0.2, bus: busIds[0]!, role: 'kicks', owner: '@signalsandsorcery/drum-generator' },
        { scene: 0, name: 'hat', segs: [[HZ.hat, loopSeconds(0)]], amp: 0.15, bus: busIds[0]!, role: 'hats', owner: '@signalsandsorcery/drum-generator', levelDb: -2, pan: 0.3 },
        { scene: 0, name: 'bass', segs: [[HZ.bass, loopSeconds(0)]], amp: 0.2, bus: null, role: 'bass', owner: '@signalsandsorcery/bass-generator' },
        { scene: 1, name: 'kick2', segs: [[HZ.kick2, loopSeconds(1)]], amp: 0.2, bus: busIds[1]!, role: 'kicks', owner: '@signalsandsorcery/drum-generator' },
        { scene: 1, name: 'bass2', segs: [[HZ.bass2, loopSeconds(1)]], amp: 0.2, bus: null, role: 'bass', owner: '@signalsandsorcery/bass-generator', pan: -0.4 },
        { scene: 2, name: 'lead', segs: [[HZ.lead, loopSeconds(2)]], amp: 0.2, bus: null, role: 'lead', owner: '@signalsandsorcery/synth-generator', levelDb: -4 },
      ];
      const perScene = [0, 0, 0];
      for (const l of layers) {
        const i = perScene[l.scene]!++;
        const id = randomUUID();
        const clipId = randomUUID();
        const track = {
          busId: l.bus, chain: [], clipId, id, kind: 'midi', levelDb: l.levelDb ?? 0, muted: false, name: l.name, pan: l.pan ?? 0, role: l.role, soloed: false,
          audioClips: [], meta: { 'app.owner': l.owner }, data: {},
        };
        await submit('track.insert', { sceneId: sceneIds[l.scene], index: i, track, clip: { id: clipId, notes: [] } });
        const wav = path.join(audioDir, `${l.name}.wav`);
        writeSegments(wav, v.rate, l.segs, l.amp);
        await hosting('audio.addClip', { trackId: id, filePath: wav, position: 0 });
      }
      // the bus FX: the Intro bus's Motion (an LFO low-pass, the core's built-in sasMotionFilter), as the panel sets it
      const motion = await call('panelBus.setMotion', { panelBusId: busIds[0], amount: 1, target: 'filter', mode: 'lfo', filter: 'lp', shape: 'sine', rateQn: 2, baseHz: 2000, depthOct: 3, resonance01: 0.2 });
      note(`${tag} panelBus.setMotion -> ${JSON.stringify(motion)}`);
      expect(motion.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 300));
      await adopt(pkg, `S877 ${tag}`);
      const start = await job(await tool('arrangement_start'));
      note(`${tag} arrangement_start -> ${JSON.stringify({ success: start.success, message: start.message, error: start.error, stems: (start.changes as { stems?: unknown })?.stems })}`);
      expect(start.success).not.toBe(false);
      const pick = await tool('arrangement_set_pickup', { bars: PICKUP });
      note(`${tag} arrangement_set_pickup -> ${JSON.stringify({ success: pick.success, changes: pick.changes, error: pick.error })}`);
      expect(pick.success).toBe(true);
      const got = await tool('arrangement_get');
      arrangementView = (got.changes ?? {}) as Record<string, unknown>;
      note(`${tag} arrangement_get -> ${JSON.stringify(got.changes).slice(0, 1500)}`);
      expect(got.success).toBe(true);
      // the cue the export makes, read back raw (planned scenes, buses with their furniture)
      const cue = await call('arrangement.getState', {});
      cuedState = (cue.ok ? cue.data : {}) as Record<string, unknown>;
      note(`${tag} arrangement.getState (before the export) -> ${JSON.stringify(cuedState).slice(0, 2500)}`);
    }, 300_000);

    run('(a)-(e): exports the stem package; the manifest is valid, one length at 48 kHz, frame 0 = the pickup, sections = the plan, stems sum to the mix', async () => {
      const before = filesUnder(exportDir);
      const { r, ms, messages, childrenFrom } = await exportPack(`S877 ${tag}`);
      // S-877 F1: right after an edit the core may still be loading the
      // arrangement's stems (renderStart answers SAMPLES_PENDING); the export now waits that out (at most 30 s), so the
      // FIRST export succeeds. Whether it had to wait is read from its progress words.
      const waitedForStems = messages.some((m) => /Waiting for the arrangement's stems to load/.test(m));
      note(`${tag} F1: the first export ${r.success === false ? `FAILED: ${String(r.error)}` : 'succeeded'} (${ms} ms); it waited for loading stems: ${String(waitedForStems)}`);
      expect(r.success).not.toBe(false);
      const cueAfter = await call('arrangement.getState', {});
      cuedState = (cueAfter.ok ? cueAfter.data : {}) as Record<string, unknown>;
      note(`${tag} arrangement.getState (the export's cue) -> lengthFrames ${String(cuedState.lengthFrames)} @ ${String(cuedState.sampleRate)}, planId ${String(cuedState.planId)}`);
      const c = (r.changes ?? {}) as { folder?: string; files?: unknown[]; stempack?: Record<string, unknown>; warnings?: string[]; sampleRate?: number; lengthSeconds?: number };
      note(`${tag} arrangement_export stempack (${ms} ms) -> ${JSON.stringify({ success: r.success, error: r.error, message: r.message, files: c.files, stempack: c.stempack, warnings: c.warnings, sampleRate: c.sampleRate, lengthSeconds: c.lengthSeconds })}`);
      note(`${tag} progress: ${JSON.stringify(messages)}`);
      expect(r.success).not.toBe(false);
      packDir = String(c.stempack?.folder ?? '');
      expect(fs.existsSync(path.join(packDir, 'manifest.json'))).toBe(true);
      // the export folder holds the package only (the mix and panel stems it was made from were transient)
      const exportFolder = String(c.folder);
      note(`${tag} export folder ${path.basename(exportFolder)}: ${JSON.stringify(filesUnder(exportFolder))}`);
      expect(filesUnder(exportFolder).filter((f) => !f.startsWith(`${path.basename(packDir)}/`) && f !== `${path.basename(packDir)}/`)).toEqual([]);
      expect(filesUnder(exportDir).length).toBeGreaterThan(before.length);

      // (a) the manifest
      const m = JSON.parse(fs.readFileSync(path.join(packDir, 'manifest.json'), 'utf8')) as StempackManifest;
      note(`${tag} manifest (minus files): ${JSON.stringify({ ...m, files: undefined })}`);
      const validate = stempackSchemaValidator();
      const schemaOk = validate(m);
      note(`${tag} (a) schema (Ajv 2020 strict): ${schemaOk ? 'valid' : JSON.stringify(validate.errors)}`);
      expect(schemaOk).toBe(true);
      const cross = stempackCrossMemberErrors(m);
      note(`${tag} (a) cross-member rules: ${JSON.stringify(cross)}`);
      expect(cross).toEqual([]);
      const listed = new Set(m.files.map((f) => f.path));
      for (const f of m.files) {
        const b = fs.readFileSync(path.join(packDir, f.path));
        expect({ path: f.path, sha256: createHash('sha256').update(b).digest('hex'), bytes: b.length }).toEqual(f);
      }
      const onDisk = filesUnder(packDir).filter((f) => !f.endsWith('/') && f !== 'manifest.json');
      note(`${tag} (a) package files: ${JSON.stringify(filesUnder(packDir))}`);
      expect(onDisk.sort()).toEqual([...listed].sort());
      const cli = stempackCli();
      if (cli) {
        const ref = runStempackValidate(cli, packDir);
        note(`${tag} (a) reference CLI: ${ref.ok ? 'ok' : 'FAILED'} ${ref.out.trim().slice(0, 500)}`);
        expect(ref.ok).toBe(true);
      } else note(`${tag} (a) the reference stempack CLI is not on this machine (Mac A only): not run`);
      expect(m.extensions.sas).toMatchObject({ sourceSampleRate: v.rate });
      expect(m.timeline.sampleRate).toBe(PACK_RATE);

      // (b) one length at 48 kHz
      const grid = expectedGrid();
      const decoded = new Map<string, ReturnType<typeof readFlac>>();
      for (const f of [...m.stems.map((s) => s.source.file), ...m.fallback.mixes.map((x) => x.file)]) decoded.set(f, readFlac(path.join(packDir, f)));
      const lengths = [...decoded].map(([f, d]) => ({ f, rate: d.rate, bits: d.bits, frames: d.frames, chFrames: d.ch[0]!.length, md5Ok: d.md5Ok }));
      note(`${tag} (b) decoded: ${JSON.stringify(lengths)}; expected timeline ${grid.total} frames + tail ${m.timeline.tailFrames}`);
      for (const d of lengths) {
        expect(d).toMatchObject({ rate: PACK_RATE, md5Ok: true, frames: grid.total + m.timeline.tailFrames, chFrames: grid.total + m.timeline.tailFrames });
      }
      for (const s of m.stems) expect(s.source.frames).toBe(grid.total + m.timeline.tailFrames);
      // an independent decoder (ffmpeg, when installed) agrees on the rate and length
      const ffprobe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate,duration_ts,bits_per_raw_sample', '-of', 'json', path.join(packDir, m.fallback.mixes[0]!.file)], { encoding: 'utf8' });
      if (ffprobe.status === 0) note(`${tag} (b) ffprobe fallback mix: ${(ffprobe.stdout ?? '').replace(/\s+/g, ' ')}`);

      // (d) the sections vs the plan (labels, bars, frames, starts)
      const got = m.sections.map((s) => ({ label: s.label, bars: s.bars, frames: s.frames, startFrame: s.extensions.sas.startFrame }));
      note(`${tag} (d) manifest sections ${JSON.stringify(got)}; expected ${JSON.stringify(grid.sections)}; meters ${JSON.stringify(m.timeline.meters)}; tempo ${JSON.stringify(m.timeline.tempo)}; pickupBars ${m.timeline.pickupBars}`);
      expect(got).toEqual(grid.sections);
      expect(m.timeline.pickupBars).toBe(PICKUP);
      expect(m.timeline.meters).toEqual([{ atBar: 1 - PICKUP, num: 4, den: 4 }, { atBar: 1 + SECTIONS[0].bars, num: 3, den: 4 }, { atBar: 1 + SECTIONS[0].bars + SECTIONS[1].bars, num: 4, den: 4 }]);
      expect(m.timeline.tempo).toEqual([{ atBar: 1 - PICKUP, bpm: BPM }]);
      // against the arrangement the core cued: its instances in song order, and its length at the device rate
      const cuedFrames = Number(cuedState.lengthFrames);
      note(`${tag} (d) cued: lengthFrames ${cuedFrames} @ ${String(cuedState.sampleRate)} Hz = ${(cuedFrames * PACK_RATE) / v.rate} at 48 kHz; package ${grid.total}`);
      expect(Math.abs((cuedFrames * PACK_RATE) / v.rate - (grid.total + m.timeline.tailFrames))).toBeLessThanOrEqual(1);
      const inst = ((arrangementView.instances ?? arrangementView.sections ?? []) as Array<Record<string, unknown>>).map((i) => String(i.instanceId ?? i.id ?? ''));
      note(`${tag} (d) arrangement_get instance ids ${JSON.stringify(inst)}; manifest ${JSON.stringify(m.sections.map((s) => s.extensions.sas.instanceId))}`);
      if (inst.length > 0) expect(m.sections.map((s) => s.extensions.sas.instanceId)).toEqual(inst);

      // (c) frame 0 = the first pickup bar: the pickup plays the Intro loop's LAST bar (440 Hz), bar 1 its first (110 Hz)
      const mix = decoded.get(m.fallback.mixes[0]!.file)!;
      const bar = grid.pickupFrames;
      const win = (from: number, to: number): Record<string, number> => Object.fromEntries(Object.entries({ kick: HZ.kick, kickLast: HZ.kickLast, bass: HZ.bass }).map(([k, hz]) => [k, Number(amplitude(mix.ch[0]!, PACK_RATE, hz, from, to).toFixed(4))]));
      const pickupBar = win(Math.round(0.1 * bar), Math.round(0.9 * bar));
      const bar1 = win(Math.round(1.1 * bar), Math.round(1.9 * bar));
      note(`${tag} (c) mix L amps, frames [0, ${bar}) (pickup bar): ${JSON.stringify(pickupBar)}; [${bar}, ${2 * bar}) (bar 1): ${JSON.stringify(bar1)}`);
      expect(pickupBar.kickLast).toBeGreaterThan(0.05);
      expect(pickupBar.kick).toBeLessThan(0.01);
      expect(bar1.kick).toBeGreaterThan(0.05);
      expect(bar1.kickLast).toBeLessThan(0.01);
      // the very first frames already sound (no silence before the pickup)
      expect(peakOf(mix.ch[0]!.subarray(0, Math.round(0.05 * PACK_RATE)))).toBeGreaterThan(0.05);
      // and the Verse (3/4) starts where the manifest says: 220 Hz only after its startFrame
      const verse = grid.sections[1]!;
      const a220Before = amplitude(mix.ch[0]!, PACK_RATE, HZ.kick2, verse.startFrame - 24_000, verse.startFrame - 2_000);
      const a220After = amplitude(mix.ch[0]!, PACK_RATE, HZ.kick2, verse.startFrame + 2_000, verse.startFrame + 24_000);
      note(`${tag} (c) 220 Hz (the Verse's kick) before / after the Verse's startFrame ${verse.startFrame}: ${a220Before.toFixed(4)} / ${a220After.toFixed(4)}`);
      expect(a220Before).toBeLessThan(0.01);
      expect(a220After).toBeGreaterThan(0.05);

      // (e) Σ stems at their gains == the fallback mix (decoded), the bus FX included
      let worstRel = -Infinity;
      let worstPeak = -Infinity;
      for (let ch = 0; ch < 2; ch++) {
        const n = mix.ch[ch]!.length;
        const res = new Float64Array(n);
        for (const s of m.stems) {
          const d = decoded.get(s.source.file)!;
          const g = 10 ** (s.gainDb / 20);
          const x = d.ch[Math.min(ch, d.ch.length - 1)]!;
          for (let i = 0; i < n; i++) res[i]! += g * x[i]!;
        }
        for (let i = 0; i < n; i++) res[i]! -= mix.ch[ch]![i]!;
        const rel = db(rms(res)) - db(rms(mix.ch[ch]!));
        note(`${tag} (e) ch${ch}: residual rms ${db(rms(res)).toFixed(2)} dBFS = ${rel.toFixed(2)} dB re the mix; peak |res| ${db(peakOf(res)).toFixed(2)} dBFS; mix rms ${db(rms(mix.ch[ch]!)).toFixed(2)} dBFS`);
        worstRel = Math.max(worstRel, rel);
        worstPeak = Math.max(worstPeak, db(peakOf(res)));
      }
      note(`${tag} (e) worst residual ${worstRel.toFixed(2)} dB re the mix, worst peak ${worstPeak.toFixed(2)} dBFS (tolerance -60 dB); exporter's own null test ${JSON.stringify((m.extensions.sas as { nullTest?: unknown }).nullTest)}`);
      expect(worstRel).toBeLessThan(-60);
      expect(worstPeak).toBeLessThan(-60);
      // the bus FX is in the bus stem: the Intro bus's 880 Hz hat (a steady sine in) is modulated by the Motion LFO
      note(`${tag} (e) stems: ${JSON.stringify(m.stems.map((s) => ({ id: s.id, label: s.label, role: s.role, gainDb: s.gainDb, channels: s.channels, sas: s.extensions?.sas })))}`);
      const introBus = m.stems.find((s) => (s.extensions?.sas as { busKey?: string } | undefined)?.busKey?.startsWith(String((m.sections[0]!.extensions.sas as { sceneId?: string }).sceneId ?? '#')));
      expect(introBus).toBeDefined();
      const hb = decoded.get(introBus!.source.file)!;
      const step = Math.round(0.125 * PACK_RATE);
      const hats: number[] = [];
      for (let f = bar; f + step <= bar + 4 * bar && f + step <= hb.ch[0]!.length; f += step) hats.push(amplitude(hb.ch[0]!, PACK_RATE, HZ.hat, f, f + step));
      const ratio = Math.max(...hats) / Math.max(1e-9, Math.min(...hats));
      note(`${tag} (e) Intro bus stem 880 Hz in 125 ms windows: min ${Math.min(...hats).toFixed(4)} max ${Math.max(...hats).toFixed(4)} (x${ratio.toFixed(2)}); a bypassed bus would hold it flat`);
      expect(ratio).toBeGreaterThan(1.5);
      const children = audioToolChildren.drainedSince(childrenFrom, v.rate === PACK_RATE ? 0 : m.stems.length + 1);
      expect(children.every(({ code, signal }) => code === 0 && signal === null)).toBe(true);
      // F4: the arrangement keeps its default name, so the title is the project's
      expect(m.title).toBe(`S877 ${tag}`);
      // F5: the Intro's and the Verse's drum buses are one panel: their labels carry the scene; ids unchanged
      const labels = m.stems.map((s) => s.label);
      note(`${tag} F5 stem labels ${JSON.stringify(labels)}; ids ${JSON.stringify(m.stems.map((s) => s.id))}`);
      expect(new Set(labels).size).toBe(labels.length);
      expect(labels).toEqual(expect.arrayContaining([`Drums (${SECTIONS[0].label})`, `Drums (${SECTIONS[1].label})`]));
      expect(m.stems.map((s) => s.id)).toEqual(expect.arrayContaining(['drums', 'drums-2']));
      // F6: the export reports the package's files (the manifest + every stem + the fallback mix), and the package
      // phase moves over a real range (not 98-99 only)
      const files = (c.files ?? []) as Array<{ kind: string; path: string }>;
      note(`${tag} F6 files: ${JSON.stringify(files.map((f) => [f.kind, path.relative(packDir, f.path)]))}`);
      expect(files.map((f) => path.relative(packDir, f.path).split(path.sep).join('/')).sort()).toEqual(['manifest.json', ...m.files.map((f) => f.path)].sort());
      const encodePcts = messages.filter((x) => /^\d+% Encoding /.test(x)).map((x) => Number(x.slice(0, x.indexOf('%'))));
      note(`${tag} F6 encode progress: ${JSON.stringify(encodePcts)}`);
      expect(encodePcts.length).toBe(m.stems.length + 1);
      expect(Math.min(...encodePcts)).toBeGreaterThanOrEqual(62);
      expect(new Set(encodePcts).size).toBe(encodePcts.length);
    }, 400_000);

    run('(f) a cancel mid-export (in the package phase) leaves nothing', async () => {
      const before = filesUnder(exportDir);
      const lab = filesUnder(path.join(process.env.HOME ?? '', 'tmp'));
      let cancelled: Promise<OperationResult> | null = null;
      let at = '';
      // the package's phase: resampling at 44.1 kHz (sas-audio-tool convert runs), the FLAC encoding at 48 kHz
      const when = v.rate === PACK_RATE ? /^Encoding / : /^Resampling to 48 kHz \(2\//;
      const { r, ms, messages, childrenFrom } = await exportPack(`S877 ${tag} cancel`, (msg, pct) => {
        if (cancelled === null && when.test(msg)) {
          at = `${pct}% ${msg}`;
          cancelled = tool('arrangement_export_cancel', {});
        }
      });
      const c = cancelled ? await (cancelled as Promise<OperationResult>) : null;
      note(`${tag} (f) cancel at "${at}" -> ${JSON.stringify(c && { success: c.success, message: c.message, changes: c.changes })}; export (${ms} ms) -> ${JSON.stringify({ success: r.success, error: r.error, message: r.message })}`);
      // F6: the reply names the package's phase (encode: the FLAC encoding at 48 kHz, the resampling at 44.1 kHz)
      expect(c?.changes).toMatchObject({ cancelled: true, phase: 'encode' });
      expect(String(c?.message)).toMatch(/^Cancelling the export \(encode\)/);
      note(`${tag} (f) progress: ${JSON.stringify(messages)}`);
      expect(at).not.toBe('');
      expect(r.success).toBe(false);
      expect(String(r.error ?? r.message)).toMatch(/CANCELLED/);
      const after = filesUnder(exportDir);
      const labAfter = filesUnder(path.join(process.env.HOME ?? '', 'tmp'));
      note(`${tag} (f) export dir before ${JSON.stringify(before.length)} entries, after ${JSON.stringify(after.length)}; new: ${JSON.stringify(after.filter((f) => !before.includes(f)))}; lab tmp new: ${JSON.stringify(labAfter.filter((f) => !lab.includes(f)).slice(0, 20))}`);
      expect(after).toEqual(before);
      const children = v.rate === PACK_RATE
        ? audioToolChildren.drainedSince(childrenFrom, 0)
        : audioToolChildren.drainedSince(childrenFrom, 1, 2);
      note(`${tag} (f) confirmed audio-tool close receipts: ${JSON.stringify(children.map(({ pid, code, signal }) => ({ pid, code, signal })))}`);
      // a fresh export after the cancel still works (the slot was given back)
      const again = await exportPack(`S877 ${tag} after cancel`);
      note(`${tag} (f) export after the cancel -> ${JSON.stringify({ success: again.r.success, error: again.r.error, folder: (again.r.changes as { folder?: string } | undefined)?.folder })}`);
      expect(again.r.success).not.toBe(false);
      const { folder, stempack } = again.r.changes as { folder: string; stempack: { folder: string } };
      const manifest = JSON.parse(fs.readFileSync(path.join(stempack.folder, 'manifest.json'), 'utf8')) as StempackManifest;
      const retried = audioToolChildren.drainedSince(again.childrenFrom, v.rate === PACK_RATE ? 0 : manifest.stems.length + 1);
      expect(retried.every(({ code, signal }) => code === 0 && signal === null)).toBe(true);
      labRm(folder);
      expect(filesUnder(exportDir)).toEqual(before);
    }, 400_000);

    // S-877 F3 (investigation, #142): a STOPPED cue is not re-planned by an arrangement edit (the app re-cues only a
    // playing arrangement after an edit, core-arrangement-store.ts followCoreArrangementEdit); arrangement.getState
    // is a plain read of the cue. Play cues itself (the core's play_request -> cue() re-plans at a new head).
    run('F3 (probe): after arrangement_set_pickup a stopped cue reads stale until Play re-cues it', async () => {
      const before = await call('arrangement.getState', {});
      const b = (before.ok ? before.data : {}) as { lengthFrames?: number; planId?: string; sampleRate?: number; playing?: boolean };
      expect(b.playing).not.toBe(true);
      const pick = await tool('arrangement_set_pickup', { bars: 0 });
      expect(pick.success).toBe(true);
      const stale = await call('arrangement.getState', {});
      const st = (stale.ok ? stale.data : {}) as { lengthFrames?: number; planId?: string };
      note(`${tag} F3 getState before the edit: planId ${String(b.planId)} lengthFrames ${String(b.lengthFrames)}; after set_pickup(0), stopped: planId ${String(st.planId)} lengthFrames ${String(st.lengthFrames)}`);
      const played = await tool('arrangement_play');
      expect(played.success).toBe(true);
      const until = Date.now() + 30_000;
      let after: { lengthFrames?: number; planId?: string; playing?: boolean } = {};
      for (;;) {
        const r = await call('arrangement.getState', {});
        after = (r.ok ? r.data : {}) as typeof after;
        if (after.playing === true || Date.now() > until) break;
        await new Promise((res) => setTimeout(res, 50));
      }
      const stop = await tool('arrangement_stop', { returnToStart: true });
      note(`${tag} F3 after arrangement_play: planId ${String(after.planId)} lengthFrames ${String(after.lengthFrames)} playing ${String(after.playing)}; stop -> ${String(stop.success)}`);
      const barFrames = Math.round(4 * SPQ * Number(b.sampleRate));
      // stale while stopped: the old plan (one pickup bar longer); Play re-cued it at the new head
      expect(st.lengthFrames).toBe(b.lengthFrames);
      expect(st.planId).toBe(b.planId);
      expect(after.lengthFrames).toBe(Number(b.lengthFrames) - barFrames);
      expect(after.planId).not.toBe(b.planId);
    }, 120_000);
  });
});
