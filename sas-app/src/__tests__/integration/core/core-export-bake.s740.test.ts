/**
 * @jest-environment node
 *
 * S-740 (mgmt's MERGE ruling on #81: "one drum-fills export with one track excluded on a lab core"): the app's REAL
 * export path (`coreRenderSceneForExport`, core-scene-export.ts) against a REAL `sas-core`, over the wire: the app's
 * document store holds the core's own snapshot, `altGroups.getState` and `scene.renderOnly` are the core's.
 *
 * The scene is a drum-fills shape in which every track plays ONE sine (each its own frequency), so the exported WAV says
 * which tracks were rendered (a Goertzel per frequency):
 *   - the groove: `kick` 110 Hz on a bus at -12 dB, `snare` 220 Hz (the track the export excludes);
 *   - an alt group of two fills (the drum panel's units): fill 1 = TWO tracks (330 Hz + 495 Hz, order 0, the bake
 *     unit), fill 2 = one track (880 Hz, order 1, resting in every render).
 * Expected (S-726: a list naming tracks renders them verbatim, so the app's list must be exactly the bake set plus
 * the buses that keep a surviving track): 110 (through its bus: about 12 dB under the fill), 330 and 495 present; 220
 * (excluded) and 880 (resting) absent. Before S-740 the list named every take (880 sounded) and no bus (110 dry).
 *
 * Run ONLY with `npm run test:core -- --core-bin <path>` (scripts/run-core-tests-isolated.js: a fresh lab root,
 * HOME + CFFIXED_USER_HOME inside it, SAS_REQUIRE_ISOLATED_HOME=1) from a shell that sourced the core's
 * `tools/lab-env.sh`, so the lab root (TMPDIR) is inside ~/sas-lab/home (Mac B's lab rule). That home is under the
 * real one, which the app's C++-engine guard (EngineTestClient / currentIsolatedHomeViolation: the old engine ignored $HOME)
 * refuses; the core resolves its home from HOME and refuses any HOME outside `--lab-root` itself, so this suite
 * spawns the core directly and checks the lab rule instead: HOME = CFFIXED_USER_HOME inside the lab root, the lab root
 * inside ~/sas-lab/home, SAS_REQUIRE_ISOLATED_HOME=1. S-871: or, from a plain shell (the release path, a clean machine),
 * the runner's own fresh `sas-core-lab-*` root in the OS temp dir outside the real home (coreLabRootViolation).
 * Port 12541 (never 9998-10010, 7655, 19100); the only process started is the core (killed by its pid in afterAll; SAS_EXIT_WITH_PARENT=1 besides).
 */
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as net from 'net';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { currentCoreLabRootViolation } from '../../../test/helpers/isolated-engine-home';
import { EngineClient } from '../../../audio-engine/engine-client';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { parseCoreBuildMarker } from '../../../main/services/engine-launch-check';
import { parseOpenReply, makeCoreProjectClient } from '../../../main/services/core-project-client';
import { parseSubmitReply } from '../../../main/services/core-intents';
import { coreDocumentStoreFor, _resetCoreDocumentRuntimeForTests } from '../../../main/services/core-document-runtime';
import { setCurrentCoreProject, type CoreProjectState } from '../../../main/services/core-project-state';
import { _setCoreExportDepsForTests, coreRenderSceneForExport } from '../../../main/services/core-scene-export';
import { _setCoreAltRotationEngineForTests, readCoreAltGroups, type CoreAltRotationEngine } from '../../../main/services/core-alt-rotation';

const CORE_BIN = process.env.SAS_CORE_BIN ?? '';
const LAB_ROOT = process.env.SAS_CORE_TEST_LAB_ROOT ?? '';
const PORT = Number(process.env.SAS_CORE_TEST_PORT ?? '12541');
const LIVE_PORT = (p: number): boolean => (p >= 9998 && p <= 10010) || p === 7655 || p === 19100 || p === 17655;
const describeCore = CORE_BIN && LAB_ROOT ? describe : describe.skip;
const ACTOR = 'cli';
const RATE = 48_000;

/** Resolves once something accepts on 127.0.0.1:`port` (the core's listener), or rejects after `ms`. */
async function waitForPort(port: number, ms: number): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port }, () => {
        s.destroy();
        resolve(true);
      });
      s.on('error', () => resolve(false));
    });
    if (ok) return;
    if (Date.now() > until) throw new Error(`the core did not listen on ${port} within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** True when something already listens on `port` (the suite never shares a port). */
async function portBusy(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port }, () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  });
}

/** A 16-bit stereo sine WAV of `seconds` at `hz`, amplitude 0.25. */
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
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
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
  const power = s1 * s1 + s2 * s2 - c * s1 * s2;
  return (2 * Math.sqrt(Math.max(power, 0))) / (to - from);
}

describeCore('S-740: a drum-fills export with one track excluded, on a lab sas-core', () => {
  let core: ChildProcess | null = null;
  let engine: EngineClient | null = null;
  let home = '';
  const ids = {
    scene: randomUUID(),
    bus: randomUUID(),
    kick: randomUUID(),
    snare: randomUUID(),
    fill1a: randomUUID(),
    fill1b: randomUUID(),
    fill2: randomUUID(),
  };
  const HZ: Record<string, number> = { kick: 110, snare: 220, fill1a: 330, fill1b: 495, fill2: 880 };
  const record: string[] = [];

  const submit = async (command: string, params: Record<string, unknown>): Promise<void> => {
    const r = parseSubmitReply('intent.submit', await (engine as EngineClient).coreIntentSubmit({ command, params, actor: ACTOR }));
    if (!r.ok) throw new Error(`${command}: ${JSON.stringify(r)}`);
  };
  const hosting = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const r: BridgeResult<unknown> = await (engine as EngineClient).coreHostingCall(method, { ...params, actor: ACTOR });
    if (!r.ok) throw new Error(`${method}: ${r.errorCode ?? ''} ${r.error ?? ''}`);
    return r.data;
  };

  beforeAll(async () => {
    if (LIVE_PORT(PORT)) throw new Error(`SAS_CORE_TEST_PORT=${PORT} is a live S&S port`);
    // the lab rule (see the header), checked before anything is spawned
    home = process.env.HOME ?? '';
    // the lab rule (one helper: Mac B's ~/sas-lab/home root, or the runner's own fresh temp root outside the real home)
    const labViolation = currentCoreLabRootViolation(LAB_ROOT);
    if (labViolation) throw new Error(`[s740] ${labViolation}`);
    if (await portBusy(PORT)) throw new Error(`[s740] something already listens on ${PORT}`);
    const check = spawnSync(CORE_BIN, ['--port', String(PORT), '--use-dummy-device', '--lab-root', LAB_ROOT, '--check-only'], { encoding: 'utf8', timeout: 10_000 });
    if (check.status !== 0 || parseCoreBuildMarker(check.stdout ?? '') !== 'lab') {
      throw new Error(`sas-core --check-only refused or is not a lab build (exit ${String(check.status)}): ${(check.stderr ?? '').trim()}`);
    }
    core = spawn(CORE_BIN, ['--port', String(PORT), '--use-dummy-device', '--lab-root', LAB_ROOT], {
      env: { ...process.env, SAS_REQUIRE_ISOLATED_HOME: '1', SAS_EXIT_WITH_PARENT: '1' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    core.stderr?.on('data', (d: Buffer) => record.push(`core stderr: ${d.toString().trim().slice(0, 300)}`));
    record.push(`spawned sas-core pid ${String(core.pid)}`);
    await waitForPort(PORT, 30_000);
    engine = new EngineClient({ enginePort: PORT });
    await engine.initialize();
    record.push(`core ${CORE_BIN} on 127.0.0.1:${PORT} (--use-dummy-device --lab-root ${LAB_ROOT})`);
  }, 60_000);

  afterAll(async () => {
    _setCoreExportDepsForTests(null);
    _setCoreAltRotationEngineForTests(null);
    setCurrentCoreProject(null);
    _resetCoreDocumentRuntimeForTests(null);
    await engine?.shutdown().catch(() => undefined);
    engine = null;
    if (core?.pid !== undefined && core.exitCode === null) {
      const pid = core.pid;
      const exited = new Promise<void>((resolve) => core?.once('exit', () => resolve()));
      process.kill(pid, 'SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
      if (core.exitCode === null && core.signalCode === null) process.kill(pid, 'SIGKILL');
      record.push(`stopped sas-core pid ${pid}`);
    }
    core = null;
    console.log(`[s740 lab core]\n${record.join('\n')}`);
  }, 30_000);

  it('exports the bake set with its bus: the resting fill and the excluded track are silent, the bussed kick is wet', async () => {
    const e = engine as EngineClient;
    const pkg = path.join(home, 'Projects', 'S740 Fills.sasproject');
    fs.mkdirSync(path.dirname(pkg), { recursive: true });
    expect(parseOpenReply('project.new', await e.coreProjectNew(pkg, 'S740 Fills'))).toMatchObject({ ok: true });

    const bus = { id: ids.bus, generatorType: 'drum', levelDb: -12, muted: false, soloed: false, chain: [] };
    await submit('scene.insert', {
      deckId: 'loop-a',
      index: 0,
      clips: [],
      scene: { buses: [bus], id: ids.scene, lengthBars: 4, levelDb: 0, meter: { num: 4, den: 4 }, muted: false, name: 'Fills', tracks: [] },
    });
    const audioDir = path.join(home, 'Audio');
    fs.mkdirSync(audioDir, { recursive: true });
    const order: Array<keyof typeof ids> = ['kick', 'snare', 'fill1a', 'fill1b', 'fill2'];
    for (const [i, key] of order.entries()) {
      const id = ids[key];
      const clipId = randomUUID();
      const track = {
        busId: key === 'kick' ? ids.bus : null, chain: [], clipId, id, kind: 'midi', levelDb: 0, muted: false, name: key, pan: 0, role: null, soloed: false,
        audioClips: [], meta: { 'app.owner': '@signalsandsorcery/drum-generator' }, data: {},
      };
      await submit('track.insert', { sceneId: ids.scene, index: i, track, clip: { id: clipId, notes: [] } });
      const wav = path.join(audioDir, `${key}-${HZ[key]}.wav`);
      writeSine(wav, HZ[key], 4);
      await hosting('audio.addClip', { trackId: id, filePath: wav, position: 0 });
    }
    // the drum panel's two fills as one alt group: fill 1 is a two-track unit (order 0), fill 2 one track (order 1)
    for (const [key, ord] of [['fill1a', 0], ['fill1b', 0], ['fill2', 1]] as const) {
      await submit('track.setAltGroup', { trackId: ids[key], altGroupId: 'g-fills', altOrder: ord });
    }

    // the app's document store holds the core's own snapshot; the app's export path runs against this core
    _resetCoreDocumentRuntimeForTests(() => undefined);
    const client = makeCoreProjectClient(async () => e, () => () => undefined);
    const snap = await e.coreProjectSnapshot();
    if (!snap.ok) throw new Error(`project.snapshot: ${snap.error ?? ''}`);
    const projectRef = `core:${pkg}`;
    const reset = coreDocumentStoreFor(client).reset(snap.data, projectRef);
    if (!reset.ok) throw new Error(reset.error);
    setCurrentCoreProject({
      id: projectRef, path: pkg, uuid: randomUUID(), name: 'S740 Fills', tempo: 120, mode: 'readWrite', readOnly: false, readOnlyWhy: null,
      seq: 0, committed: { generation: 1, lastSeq: 0 }, notices: [], openedAt: Date.now(),
    } as unknown as CoreProjectState);
    _setCoreExportDepsForTests({ engine: async () => e, sampleRate: async () => RATE, withRenderLock: async (_k, fn) => fn() });
    _setCoreAltRotationEngineForTests(async () => e as unknown as CoreAltRotationEngine);

    // the core's own bake (S-726): fill 2 rests
    const state = await readCoreAltGroups(ids.scene);
    if (!state.ok) throw new Error(`altGroups.getState: ${state.error}`);
    const g = state.state.groups.find((x) => x.groupId === 'g-fills');
    record.push(`altGroups.getState g-fills: bakeOrder=${String(g?.bakeOrder)} bakeExcluded=${JSON.stringify(g?.bakeExcluded)}`);
    expect(g?.bakeOrder).toBe(0);
    expect(g?.bakeExcluded).toEqual([ids.fill2]);

    // the export with the snare excluded, through the app's real path, and the list it sent
    const sent: unknown[] = [];
    const spy = jest.spyOn(e, 'sceneRenderOnly').mockImplementation(async function (this: EngineClient, sceneId, options) {
      sent.push(options?.trackIds);
      spy.mockRestore();
      return e.sceneRenderOnly(sceneId, options);
    });
    const r = await coreRenderSceneForExport(ids.scene, [ids.snare]);
    record.push(`export (snare excluded): trackIds=${JSON.stringify(sent[0])} -> ${r.renderedPath} (${r.durationSeconds}s, ${r.sampleRate} Hz, peak ${String(r.peakDb)} dB)`);

    const { rate, x } = readLeft(r.renderedPath);
    const from = Math.round(0.5 * rate);
    const to = Math.round(3.5 * rate);
    const amp: Record<string, number> = {};
    for (const key of order) amp[key] = amplitude(x, rate, HZ[key], from, to);
    record.push(`amplitudes: ${Object.entries(amp).map(([k, v]) => `${k}@${HZ[k]}Hz=${v.toFixed(5)}`).join(' ')}`);
    const db = (v: number): number => 20 * Math.log10(Math.max(v, 1e-12));
    // the bake unit (both members of fill 1) sounds; the resting fill and the excluded snare do not
    expect(amp.fill1a).toBeGreaterThan(0.01);
    expect(amp.fill1b).toBeGreaterThan(0.01);
    expect(db(amp.fill2) - db(amp.fill1a)).toBeLessThan(-40);
    expect(db(amp.snare) - db(amp.fill1a)).toBeLessThan(-40);
    // the kick sounds THROUGH its bus (-12 dB), not dry (0 dB)
    const kickVsFill = db(amp.kick) - db(amp.fill1a);
    record.push(`kick vs fill 1: ${kickVsFill.toFixed(2)} dB (bus -12 dB: wet; 0 dB would be dry)`);
    expect(kickVsFill).toBeLessThan(-9);
    expect(kickVsFill).toBeGreaterThan(-15);
    // the list the app sent: the bake set (fill 1's two tracks), the kick, and the kick's bus; never fill 2 or the snare
    expect(sent[0]).toEqual([ids.kick, ids.fill1a, ids.fill1b, ids.bus]);
  }, 120_000);
});
