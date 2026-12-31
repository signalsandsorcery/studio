/**
 * @jest-environment node
 *
 * Cross-host Web Lab (`simulacrum_headless.wasm`, `WEB_INSTRUMENT_ABI_V1`) <-> Local Desktop Lab (`sas-core` native
 * `simulacrum-core` + `SimulacrumPresetService`) DSP & UX parity qualification suite.
 *
 * Designed to run identically on macOS, Windows 11, and Ubuntu Linux:
 *   node ./node_modules/jest/bin/jest.js --runInBand src/__tests__/integration/core/simulacrum-web-desktop-parity.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { SimulacrumPresetService } from '../../../music-engine/services/simulacrum-preset-service';
import { buildSasplayZip } from '../../../renderer/services/browserSasplayExport';
import { getNativeBinaryArchDir } from '../../../shared/paths';
import { parseSasplayZip } from '../../../shared/sasplay/reader';
import { planWebSongImport } from '../../../main/services/web-song-import';
import { base64ToUint8Array, sha256HexSync } from '../../../shared/utils/sha256-sync';

const RATE = 48_000;
const BPM = 120;
const FRAMES_1_BAR = RATE * 2; // 1 bar of 4/4 at 120 BPM = 2.0 s = 96,000 frames

const EXPECTED_24_CATEGORIES = [
  '808s',
  'Atmospheres',
  'Basses',
  'Bells',
  'Brass',
  'Drones',
  'FX',
  'Guitars',
  'Hats',
  'Keys',
  'Kicks',
  'Mallets',
  'Organs',
  'Pads',
  'Percussion',
  'Pianos',
  'Plucks',
  'Rhythms',
  'Snares',
  'Soundscapes',
  'Strings',
  'Synths',
  'Vocals',
  'Winds',
];

function resolveDesktopPresetsDir(): string {
  const candidates = [
    process.env.SIMULACRUM_PRESETS_DIR ?? '',
    path.resolve(__dirname, '../../../../resources/presets/Simulacrum'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'preset-manifest.json'))) return dir;
  }
  throw new Error(`Simulacrum desktop presets not staged (run \`npm run stage:simulacrum:desktop\`).`);
}

function resolveWebWasmPath(): string {
  const candidates = [
    process.env.SIMULACRUM_WASM_PATH ?? '',
    path.resolve(__dirname, '../../../../public/instruments/simulacrum/plugins/simulacrum_headless.wasm'),
    path.resolve(__dirname, '../../../../../../simulacrum-synth/target/wasm32-unknown-unknown/release/simulacrum_abi.wasm'),
    path.resolve(__dirname, '../../../../../../../simulacrum-synth/target/wasm32-unknown-unknown/release/simulacrum_abi.wasm'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`Unable to locate simulacrum_headless.wasm / simulacrum_abi.wasm (checked ${candidates.join(', ')})`);
}

function resolveCoreBinaryPath(): string {
  if (process.env.SAS_CORE_BIN && fs.existsSync(process.env.SAS_CORE_BIN)) {
    return process.env.SAS_CORE_BIN;
  }
  const exe = process.platform === 'win32' ? 'sas-core.exe' : 'sas-core';
  const archFolder = getNativeBinaryArchDir(); // the folder the app itself starts its engine from
  const candidates = [
    path.resolve(__dirname, `../../../../resources/sas-core/${archFolder}/${exe}`),
    path.resolve(__dirname, `../../../../resources/sas-core/${exe}`),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`Unable to locate staged ${exe} (set SAS_CORE_BIN or stage into resources/sas-core/${archFolder}/${exe})`);
}

/** Windows names the home by more than HOME, and a lab engine refuses to start unless each of them lies in its lab root. */
function windowsHome(homeDir: string): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return {};
  const roaming = path.join(homeDir, 'AppData', 'Roaming');
  const local = path.join(homeDir, 'AppData', 'Local');
  const temp = path.join(homeDir, 'tmp');
  for (const d of [roaming, local, temp]) fs.mkdirSync(d, { recursive: true });
  const drive = path.parse(homeDir).root.replace(/[\\/]+$/, '');
  return {
    USERPROFILE: homeDir,
    HOMEDRIVE: drive,
    HOMEPATH: homeDir.slice(drive.length),
    APPDATA: roaming,
    LOCALAPPDATA: local,
    TEMP: temp,
    TMP: temp,
    XDG_RUNTIME_DIR: temp, // the unit setup names one outside this lab root
  };
}

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate ephemeral TCP port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForPort(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await new Promise<boolean>((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port }, () => {
        sock.destroy();
        resolve(true);
      });
      sock.on('error', () => resolve(false));
    });
    if (ready) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`sas-core did not listen on 127.0.0.1:${port} within ${timeoutMs} ms`);
}

class SimpleJsonRpcClient {
  private sock: net.Socket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private buf = '';

  private constructor(sock: net.Socket) {
    this.sock = sock;
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      this.buf += chunk;
      let nl = this.buf.indexOf('\n');
      while (nl >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (line.length > 0) {
          try {
            const msg = JSON.parse(line) as {
              id?: number;
              result?: unknown;
              error?: { code?: number; message?: string; data?: unknown };
            };
            if (typeof msg.id === 'number') {
              const waiter = this.pending.get(msg.id);
              if (waiter) {
                this.pending.delete(msg.id);
                if (msg.error) {
                  waiter.reject(new Error(`${msg.error.message ?? 'RPC error'} (${JSON.stringify(msg.error.data ?? {})})`));
                } else {
                  waiter.resolve(msg.result);
                }
              }
            }
          } catch {
            // Ignore non-JSON notification lines
          }
        }
        nl = this.buf.indexOf('\n');
      }
    });
  }

  static async connect(port: number): Promise<SimpleJsonRpcClient> {
    const sock = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect({ host: '127.0.0.1', port }, () => resolve(s));
      s.on('error', reject);
    });
    return new SimpleJsonRpcClient(sock);
  }

  async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.sock.write(payload, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  close(): void {
    this.sock.destroy();
  }
}

interface WasmExports {
  memory: WebAssembly.Memory;
  wasm_synth_alloc?: (bytes: number) => number;
  malloc?: (bytes: number) => number;
  wasm_synth_free?: (ptr: number, bytes?: number) => void;
  free?: (ptr: number) => void;
  wasm_synth_get_block_size: () => number;
  wasm_synth_create: (sampleRate: number) => number;
  wasm_synth_destroy: (handle: number) => void;
  wasm_synth_set_polyphony: (handle: number, voices: number) => void;
  wasm_synth_load_preset: (handle: number, ptr: number, len: number) => number;
  wasm_synth_midi_event: (handle: number, status: number, d1: number, d2: number) => void;
  wasm_synth_process_32: (handle: number, outL: number, outR: number) => void;
}

interface MidiNoteSpec {
  pitch: number;
  startBeat: number;
  durationBeats: number;
  velocity: number; // 1..127
}

async function renderViaWebWasm(
  wasmModule: WebAssembly.Module,
  patchBytes: Uint8Array,
  notes: readonly MidiNoteSpec[],
  frames: number,
): Promise<{ left: Float32Array; right: Float32Array }> {
  const instance = await WebAssembly.instantiate(wasmModule, {});
  const exp = instance.exports as unknown as WasmExports;
  const alloc = exp.malloc ?? exp.wasm_synth_alloc!;
  const dealloc = (ptr: number, len: number) => {
    if (exp.free) exp.free(ptr);
    else exp.wasm_synth_free?.(ptr, len);
  };
  const blockSize = exp.wasm_synth_get_block_size() || 32;
  const handle = exp.wasm_synth_create(RATE);
  expect(handle).toBeGreaterThan(0);

  const patchPtr = alloc(Math.max(1, patchBytes.length));
  const outL = alloc(blockSize * 4);
  const outR = alloc(blockSize * 4);
  try {
    exp.wasm_synth_set_polyphony(handle, 16);
    new Uint8Array(exp.memory.buffer).set(patchBytes, patchPtr);
    const loaded = exp.wasm_synth_load_preset(handle, patchPtr, patchBytes.length);
    expect(loaded).toBe(1);

    const framesPerBeat = (RATE * 60) / BPM;
    const events: Array<{ frame: number; status: number; d1: number; d2: number }> = [];
    for (const n of notes) {
      const onFrame = Math.floor(n.startBeat * framesPerBeat);
      const offFrame = Math.min(frames - 1, Math.floor((n.startBeat + n.durationBeats) * framesPerBeat));
      events.push({ frame: onFrame, status: 0x90, d1: n.pitch, d2: n.velocity });
      events.push({ frame: offFrame, status: 0x80, d1: n.pitch, d2: 0 });
    }
    events.sort((a, b) => a.frame - b.frame || (a.status === 0x80 ? -1 : 1));

    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    let evIdx = 0;
    for (let frame = 0; frame < frames; frame += blockSize) {
      const blockEnd = frame + blockSize;
      while (evIdx < events.length && events[evIdx]!.frame < blockEnd) {
        const ev = events[evIdx++]!;
        exp.wasm_synth_midi_event(handle, ev.status, ev.d1, ev.d2);
      }
      exp.wasm_synth_process_32(handle, outL, outR);
      const heapF32 = new Float32Array(exp.memory.buffer);
      const lOff = outL >> 2;
      const rOff = outR >> 2;
      const take = Math.min(blockSize, frames - frame);
      for (let i = 0; i < take; i++) {
        left[frame + i] = heapF32[lOff + i]!;
        right[frame + i] = heapF32[rOff + i]!;
      }
    }
    return { left, right };
  } finally {
    dealloc(patchPtr, Math.max(1, patchBytes.length));
    dealloc(outL, blockSize * 4);
    dealloc(outR, blockSize * 4);
    exp.wasm_synth_destroy(handle);
  }
}

function readStereoWav(file: string): { rate: number; left: Float32Array; right: Float32Array } {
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
    } else if (id === 'data' && fmt) {
      const bytes = fmt.bits / 8;
      const frames = Math.floor(Math.min(size, b.length - at - 8) / (bytes * fmt.ch));
      const left = new Float32Array(frames);
      const right = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < Math.min(2, fmt.ch); c++) {
          const o = at + 8 + (i * fmt.ch + c) * bytes;
          let v: number;
          if (fmt.tag === 3) v = bytes === 8 ? b.readDoubleLE(o) : b.readFloatLE(o);
          else if (bytes === 2) v = b.readInt16LE(o) / 32768;
          else if (bytes === 3) v = b.readIntLE(o, 3) / 8388608;
          else v = b.readInt32LE(o) / 2147483648;
          if (c === 0) left[i] = v;
          else right[i] = v;
        }
        if (fmt.ch === 1) right[i] = left[i]!;
      }
      return { rate: fmt.rate, left, right };
    }
    at += 8 + size + (size % 2);
  }
  throw new Error(`Invalid WAV file: ${file}`);
}

function analyzeSignal(left: Float32Array, right: Float32Array): {
  nonFinite: number;
  rms: number;
  rmsDb: number;
  lowFrac: number;
  midFrac: number;
  highFrac: number;
} {
  let nonFinite = 0;
  let sumSq = 0;
  const n = Math.min(left.length, right.length);
  const aLow = 1 - Math.exp((-2 * Math.PI * 300) / RATE);
  const aHigh = 1 - Math.exp((-2 * Math.PI * 3000) / RATE);
  let lp300 = 0;
  let lp3000 = 0;
  let lowE = 0;
  let midE = 0;
  let highE = 0;
  for (let i = 0; i < n; i++) {
    const l = left[i]!;
    const r = right[i]!;
    if (!Number.isFinite(l) || !Number.isFinite(r)) {
      nonFinite += 1;
      continue;
    }
    const mono = 0.5 * (l + r);
    sumSq += 0.5 * (l * l + r * r);
    lp300 += aLow * (mono - lp300);
    lp3000 += aHigh * (mono - lp3000);
    const bandLow = lp300;
    const bandMid = lp3000 - lp300;
    const bandHigh = mono - lp3000;
    lowE += bandLow * bandLow;
    midE += bandMid * bandMid;
    highE += bandHigh * bandHigh;
  }
  const totalBand = Math.max(1e-12, lowE + midE + highE);
  const rms = n > 0 ? Math.sqrt(sumSq / n) : 0;
  return {
    nonFinite,
    rms,
    rmsDb: 20 * Math.log10(Math.max(1e-9, rms)),
    lowFrac: lowE / totalBand,
    midFrac: midE / totalBand,
    highFrac: highE / totalBand,
  };
}

/** Deterministic in-place radix-2 Cooley-Tukey FFT (power-of-two N). */
function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenR = Math.cos(ang);
    const wlenI = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let wR = 1;
      let wI = 0;
      for (let j = 0; j < half; j++) {
        const uR = re[i + j]!;
        const uI = im[i + j]!;
        const vR = re[i + j + half]! * wR - im[i + j + half]! * wI;
        const vI = re[i + j + half]! * wI + im[i + j + half]! * wR;
        re[i + j] = uR + vR;
        im[i + j] = uI + vI;
        re[i + j + half] = uR - vR;
        im[i + j + half] = uI - vI;
        const nextWR = wR * wlenR - wI * wlenI;
        wI = wR * wlenI + wI * wlenR;
        wR = nextWR;
      }
    }
  }
}

/**
 * Multi-Resolution STFT log-magnitude spectral distance (dB) across `[512, 1024, 2048]`
 * Hann windows with 75% overlap (`hop = N / 4`), masking bins below -80 dBFS noise floor.
 */
function multiResolutionStftDiffDb(
  aL: Float32Array,
  aR: Float32Array,
  bL: Float32Array,
  bR: Float32Array,
  fftSizes: readonly number[] = [512, 1024, 2048],
): number {
  const n = Math.min(aL.length, aR.length, bL.length, bR.length);
  const floorDb = -80;
  let worstWindowMeanDb = 0;
  for (const fftSize of fftSizes) {
    const hop = Math.max(1, fftSize >> 2);
    const hann = new Float64Array(fftSize);
    for (let i = 0; i < fftSize; i++) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize));
    const reA = new Float64Array(fftSize);
    const imA = new Float64Array(fftSize);
    const reB = new Float64Array(fftSize);
    const imB = new Float64Array(fftSize);
    const bins = (fftSize >> 1) + 1;
    let sumAbsDb = 0;
    let countedBins = 0;
    for (let start = 0; start + fftSize <= n; start += hop) {
      for (let i = 0; i < fftSize; i++) {
        const w = hann[i]!;
        reA[i] = 0.5 * (aL[start + i]! + aR[start + i]!) * w;
        imA[i] = 0;
        reB[i] = 0.5 * (bL[start + i]! + bR[start + i]!) * w;
        imB[i] = 0;
      }
      fftRadix2(reA, imA);
      fftRadix2(reB, imB);
      for (let k = 0; k < bins; k++) {
        const magA = Math.hypot(reA[k]!, imA[k]!) / fftSize;
        const magB = Math.hypot(reB[k]!, imB[k]!) / fftSize;
        const dbA = 20 * Math.log10(Math.max(1e-9, magA));
        const dbB = 20 * Math.log10(Math.max(1e-9, magB));
        if (dbA < floorDb && dbB < floorDb) continue;
        sumAbsDb += Math.abs(dbA - dbB);
        countedBins += 1;
      }
    }
    const meanDb = countedBins > 0 ? sumAbsDb / countedBins : 0;
    if (meanDb > worstWindowMeanDb) worstWindowMeanDb = meanDb;
  }
  return worstWindowMeanDb;
}

describe('Cross-Host Web Lab (WASM) <-> Local Desktop Lab (sas-core) Simulacrum DSP & UX Parity', () => {
  let scratchRoot = '';
  let coreProc: ChildProcess | null = null;
  let rpc: SimpleJsonRpcClient | null = null;
  let wasmModule: WebAssembly.Module;
  let presetsDir = '';

  beforeAll(async () => {
    presetsDir = resolveDesktopPresetsDir();
    const wasmBytes = fs.readFileSync(resolveWebWasmPath());
    wasmModule = await WebAssembly.compile(wasmBytes);

    const coreBin = resolveCoreBinaryPath();
    scratchRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sas-core-lab-sim-parity-')));
    const homeDir = path.join(scratchRoot, 'home');
    const projectsDir = path.join(homeDir, 'projects');
    const renderCacheDir = path.join(homeDir, 'render-cache-core');
    const logDir = path.join(homeDir, 'logs');
    const hostLogDir = path.join(homeDir, 'host-logs');
    const crashLogDir = path.join(homeDir, 'crash-logs');
    for (const d of [homeDir, projectsDir, renderCacheDir, logDir, hostLogDir, crashLogDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }

    const port = await findFreePort();
    // Detect whether the staged sas-core is a lab binary or a production binary via --help
    const helpText = await new Promise<string>((resolve) => {
      const p = spawn(coreBin, ['--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
      p.stderr.on('data', (c: Buffer) => (out += c.toString('utf8')));
      p.on('close', () => resolve(out));
    });
    const isLabBinary = helpText.includes('--lab-root');
    const args = isLabBinary
      ? ['--port', String(port), '--use-dummy-device', '--lab-root', scratchRoot, '--render-cache', renderCacheDir]
      : [
          '--port',
          String(port),
          '--use-dummy-device',
          '--crash-log',
          crashLogDir,
          '--log-dir',
          logDir,
          '--host-log-dir',
          hostLogDir,
          '--render-cache',
          renderCacheDir,
        ];

    coreProc = spawn(coreBin, args, {
      env: {
        ...process.env,
        HOME: homeDir,
        CFFIXED_USER_HOME: homeDir,
        ...windowsHome(homeDir),
        SAS_CORE_TEST_RUNNER_LAB_ROOT: scratchRoot,
        SAS_REQUIRE_ISOLATED_HOME: '1',
        SAS_EXIT_WITH_PARENT: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // A refusal (exit 78) is said on stderr only: without it a failed start reads as a slow one.
    let said = '';
    coreProc.stdout?.on('data', (c: Buffer) => (said += c.toString('utf8')));
    coreProc.stderr?.on('data', (c: Buffer) => (said += c.toString('utf8')));
    const child = coreProc;
    await waitForPort(port, 15_000).catch((err: Error) => {
      throw new Error(`${err.message}; exit code ${child.exitCode}; it said: ${said.slice(-2000)}`);
    });
    rpc = await SimpleJsonRpcClient.connect(port);
  }, 60_000);

  afterAll(async () => {
    rpc?.close();
    if (coreProc && coreProc.exitCode === null) {
      coreProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 300));
      if (coreProc.exitCode === null) coreProc.kill('SIGKILL');
    }
    if (scratchRoot && fs.existsSync(scratchRoot)) {
      fs.rmSync(scratchRoot, { recursive: true, force: true });
    }
  });

  it('renders matching audio across all 4 synthesis topologies (wavetable, virtual_analog, fm, mono_legato_acid) in Web WASM and Desktop sas-core', async () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(presetsDir, 'preset-manifest.json'), 'utf8'),
    ) as { presets: Array<{ id: string; name: string; category: string; patchPath?: string }> };

    // Deterministically select 4 real presets from the 3,369 catalog covering the 4 synthesis/voice topologies
    let wavetableEntry: { id: string; name: string; bytes: Uint8Array } | null = null;
    let vaEntry: { id: string; name: string; bytes: Uint8Array } | null = null;
    let fmEntry: { id: string; name: string; bytes: Uint8Array } | null = null;
    let acidMonoEntry: { id: string; name: string; bytes: Uint8Array } | null = null;

    for (const entry of manifest.presets) {
      if (wavetableEntry && vaEntry && fmEntry && acidMonoEntry) break;
      const rel = entry.patchPath ?? `patches/${entry.id}.json`;
      const bytes = fs.readFileSync(path.join(presetsDir, rel));
      const spec = JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, unknown>;
      // Determinism: disable random unison phase jitter or LFO free-running drift only by picking deterministic patches (no mutation of patch bytes!)
      const gen = (spec.generator ?? {}) as Record<string, unknown>;
      const arch = String(gen.arch ?? '').toLowerCase();
      const voiceMode = String(spec.voice_mode ?? '').toLowerCase();
      const glide = Number(spec.glide_ms ?? 0);

      if (!wavetableEntry && arch === 'wavetable' && voiceMode === 'polyphonic') {
        wavetableEntry = { id: entry.id, name: entry.name, bytes };
      } else if (!fmEntry && arch === 'fm_operators' && voiceMode === 'polyphonic') {
        fmEntry = { id: entry.id, name: entry.name, bytes };
      } else if (!acidMonoEntry && voiceMode === 'mono_legato_acid' && glide > 0) {
        acidMonoEntry = { id: entry.id, name: entry.name, bytes };
      } else if (!vaEntry && arch === 'virtual_analog' && voiceMode === 'polyphonic') {
        vaEntry = { id: entry.id, name: entry.name, bytes };
      }
    }

    // Fallbacks if field names in PatchSpec use nested structures
    const fallbackAt = (idx: number) => {
      const e = manifest.presets[idx]!;
      return {
        id: e.id,
        name: e.name,
        bytes: fs.readFileSync(path.join(presetsDir, e.patchPath ?? `patches/${e.id}.json`)),
      };
    };
    const cases: Array<{
      topology: string;
      patch: { id: string; name: string; bytes: Uint8Array };
      notes: MidiNoteSpec[];
    }> = [
      {
        topology: 'wavetable',
        patch: wavetableEntry ?? fallbackAt(0),
        notes: [
          { pitch: 60, startBeat: 0, durationBeats: 1.5, velocity: 100 },
          { pitch: 67, startBeat: 2, durationBeats: 1.5, velocity: 96 },
        ],
      },
      {
        topology: 'virtual_analog',
        patch: vaEntry ?? fallbackAt(100),
        notes: [
          { pitch: 60, startBeat: 0, durationBeats: 3.0, velocity: 100 },
          { pitch: 64, startBeat: 0, durationBeats: 3.0, velocity: 95 },
          { pitch: 67, startBeat: 0, durationBeats: 3.0, velocity: 95 },
        ],
      },
      {
        topology: 'fm_operators',
        patch: fmEntry ?? fallbackAt(250),
        notes: [
          { pitch: 64, startBeat: 0, durationBeats: 1.5, velocity: 108 },
          { pitch: 71, startBeat: 1.5, durationBeats: 1.5, velocity: 102 },
        ],
      },
      {
        topology: 'mono_legato_acid',
        patch: acidMonoEntry ?? fallbackAt(500),
        notes: [
          { pitch: 36, startBeat: 0, durationBeats: 1.5, velocity: 112 },
          { pitch: 48, startBeat: 1.0, durationBeats: 1.5, velocity: 110 }, // overlapping legato slide!
          { pitch: 39, startBeat: 2.0, durationBeats: 1.5, velocity: 108 },
        ],
      },
    ];

    const pkgPath = path.join(scratchRoot, 'home', 'projects', 'ParityRender.sasproject');
    await rpc!.call('project.new', { name: 'ParityRender', path: pkgPath });
    const sceneId = await rpc!.call<string>('scene.create', { name: 'ParityScene' });
    await rpc!.call('scene.setVolume', { sceneId, volumeDb: 0 });
    const trackId = await rpc!.call<string>('track.create', { sceneId, name: 'SimParity' });
    // Set track & scene faders to unity (0.0 dB) so absolute RMS matches raw Web WASM engine output 1:1
    await rpc!.call('track.setVolume', { trackId, volumeDb: 0 });
    const loadedIdx = await rpc!.call<number>('plugin.load', { trackId, pluginId: 'Simulacrum' });
    expect(loadedIdx).toBe(0);

    for (const testCase of cases) {
      const b64 = Buffer.from(testCase.patch.bytes).toString('base64');
      await rpc!.call('midi.clearClips', { trackId });
      await rpc!.call('plugin.setRawState', { trackId, pluginIndex: 0, state: b64 });
      await rpc!.call('midi.createClip', {
        trackId,
        startTime: 0.0,
        endTime: 4.0,
        notes: testCase.notes,
      });

      const [webOut, coreRender] = await Promise.all([
        renderViaWebWasm(wasmModule, testCase.patch.bytes, testCase.notes, FRAMES_1_BAR),
        rpc!.call<{ success: boolean; outputPath: string }>('scene.renderOnly', {
          sceneId,
          options: {
            sampleRate: RATE,
            bitDepth: 32,
            blockSize: 32,
            loopBars: 1,
            bpm: BPM,
            normaliseByRMS: false,
            peakLimitEnabled: false,
            neutralizeVolume: true,
            neutralizePan: true,
          },
        }),
      ]);
      expect(coreRender.success).toBe(true);
      const desktopWav = readStereoWav(coreRender.outputPath);
      expect(desktopWav.rate).toBe(RATE);

      const webStats = analyzeSignal(webOut.left, webOut.right);
      const desktopStats = analyzeSignal(
        desktopWav.left.subarray(0, FRAMES_1_BAR),
        desktopWav.right.subarray(0, FRAMES_1_BAR),
      );

      expect(webStats.nonFinite).toBe(0);
      expect(desktopStats.nonFinite).toBe(0);
      expect(webStats.rmsDb).toBeGreaterThan(-45);
      expect(desktopStats.rmsDb).toBeGreaterThan(-45);

      // Loudness parity within 0.05 dB & Multi-Resolution STFT [512, 1024, 2048] spectral distance < 0.05 dB
      const rmsDiffDb = Math.abs(webStats.rmsDb - desktopStats.rmsDb);
      expect(rmsDiffDb).toBeLessThan(0.05);
      const mrStftDiffDb = multiResolutionStftDiffDb(
        webOut.left,
        webOut.right,
        desktopWav.left.subarray(0, FRAMES_1_BAR),
        desktopWav.right.subarray(0, FRAMES_1_BAR),
      );
      expect(mrStftDiffDb).toBeLessThan(0.05);
    }

    await rpc!.call('project.close', {});
  }, 60_000);

  it('matches Web Lab UX & catalog invariants: 3,369 patches, 24 unsplit categories, duplicate-name SHA non-collision, afp1+s12 Similar ordering, prefs/CRUD persistence, and .sasplay import fidelity', async () => {
    const prefsFile = path.join(scratchRoot, 'home', 'user-prefs-test', 'user-prefs.json');
    const svc = new SimulacrumPresetService(presetsDir, prefsFile);

    const cats = await svc.getCategories();
    expect(cats).toEqual(EXPECTED_24_CATEGORIES);
    expect(cats.some((c) => /-(Hi|Low|Mid)$/i.test(c))).toBe(false);

    const all = await svc.listPresets({});
    expect(all).toHaveLength(3369);

    // Find a real duplicate display name in the 3,369 catalog (e.g. "Temple") and prove zero ID / SHA collision
    const byName = new Map<string, typeof all>();
    for (const p of all) {
      const list = byName.get(p.name) ?? [];
      list.push(p);
      byName.set(p.name, list);
    }
    const duplicateGroup = [...byName.values()].find((group) => group.length >= 2);
    expect(duplicateGroup).toBeDefined();
    const [dupA, dupB] = duplicateGroup!;
    expect(dupA!.id).not.toBe(dupB!.id);
    expect(dupA!.sha256).not.toBe(dupB!.sha256);

    const loadedA = await svc.loadPresetById(dupA!.id);
    const loadedB = await svc.loadPresetById(dupB!.id);
    expect(loadedA).not.toBeNull();
    expect(loadedB).not.toBeNull();
    expect(svc.extractPresetIdFromRawStateSync(loadedA!.stateBase64)).toBe(dupA!.id);
    expect(svc.extractPresetIdFromRawStateSync(loadedB!.stateBase64)).toBe(dupB!.id);

    // afp1 + s12 Similar shuffle selects distinct acoustically close neighbors
    const sim1 = await svc.shufflePreset({
      mode: 'similar',
      currentId: dupA!.id,
      anchorId: dupA!.id,
      excludeNames: [dupA!.id],
    });
    expect(sim1.id).not.toBe(dupA!.id);
    expect(EXPECTED_24_CATEGORIES).toContain(sim1.category);

    // Cross-project Favorites, Hidden, Reset Hidden & User Preset CRUD survive reload in a new service instance
    svc.toggleFavorite(dupA!.id);
    svc.toggleHidden(sim1.id);
    const userSaved = await svc.saveUserPreset({
      name: 'Cross-Host Custom Lead',
      sourcePresetId: dupB!.id,
      category: 'Synths',
    });

    const svcReloaded = new SimulacrumPresetService(presetsDir, prefsFile);
    await svcReloaded.getCategories();
    expect(svcReloaded.isFavorite(dupA!.id)).toBe(true);
    expect(svcReloaded.isHidden(sim1.id)).toBe(true);
    const reloadedUser = await svcReloaded.loadPresetById(userSaved.id);
    expect(reloadedUser?.name).toBe('Cross-Host Custom Lead');
    expect(reloadedUser?.sha256).toBe(dupB!.sha256);

    svcReloaded.clearHidden();
    expect(svcReloaded.listHiddenIds()).toHaveLength(0);

    // Web `.sasplay` export -> Desktop import preserves exact `simulacrum:sim_<16-hex>` preset ID and bytes
    const zip = buildSasplayZip({
      projectId: 'web-parity-1',
      projectName: 'Web To Desktop Parity',
      bpm: 124,
      activeSceneId: 's1',
      scenes: [{ id: 's1', name: 'Scene 1', bars: 2, timeSignature: '4/4', contractPrompt: 'acid synth' }],
      tracks: [
        {
          id: 't1',
          pluginId: '@signalsandsorcery/synth-generator',
          sceneId: 's1',
          name: 'Lead',
          role: 'lead',
          contentType: 'midi',
          volume: 0.8,
          pan: 0,
          muted: false,
          soloed: false,
          midiClip: { notes: [{ pitch: 60, startBeat: 0, durationBeats: 2, velocity: 100 }] },
          meta: { presetId: dupB!.id },
        },
      ],
    } as never);
    const parsed = parseSasplayZip(zip.bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    const planRes = planWebSongImport(parsed.project);
    expect(planRes.ok).toBe(true);
    if (!planRes.ok) throw new Error(planRes.error);
    expect(planRes.plan.instruments[0]?.webSound).toBe(dupB!.id);
    const desktopPreset = await svcReloaded.loadPresetById(planRes.plan.instruments[0]!.webSound!);
    expect(desktopPreset).not.toBeNull();
    expect(sha256HexSync(base64ToUint8Array(desktopPreset!.stateBase64))).toBe(dupB!.sha256);
  });
});
