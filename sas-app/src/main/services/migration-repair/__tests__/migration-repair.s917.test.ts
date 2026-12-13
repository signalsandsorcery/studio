/**
 * @jest-environment node
 *
 * S-917: the album-wide migration repair (checks.ts, package-read.ts, album-repair.ts) over synthetic packages in a
 * temp folder and a fake core session. Never a real package, never a real core, no socket.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LOOPS_BUS_CHECK, LOOPS_OWNER_CHECK, MIGRATION_REPAIR_CHECKS, planMigrationRepair, resolveCheckIds, type RepairInput } from '../checks';
import { listAlbumPackages, readPackageForRepair, readPackageLock } from '../package-read';
import { formatAlbumRepair, repairSubmitParams, runAlbumRepair, type RepairCoreSession, type RpcReply } from '../album-repair';
import { LOOPS_PLUGIN_ID } from '../../loops-plugin-id';

type Json = Record<string, unknown>;

const SCENE = '11111111-1111-4111-8111-111111111111';
const BUS = '22222222-2222-4222-8222-222222222222';
const LOOP = '33333333-3333-4333-8333-333333333333';
const FROZEN_LOOP = '44444444-4444-4444-8444-444444444444';
const SYNTH = '55555555-5555-4555-8555-555555555555';
const DRUM = '66666666-6666-4666-8666-666666666666';
const clipOf = (trackId: string): string => `c${trackId.slice(1)}`;

function track(id: string, name: string, meta: Json, audio: boolean): Json {
  return {
    id, name, kind: 'midi', role: null, busId: null, levelDb: 0, pan: 0, muted: false, soloed: false, clipId: clipOf(id), chain: [], data: {}, meta,
    audioClips: audio ? [{ id: `a${id.slice(1)}`, source: `audio/${'a'.repeat(64)}.wav`, rate: 44100, startFrames: 0, offsetFrames: 0, lengthFrames: 44100, gainDb: 0, meta: {} }] : [],
  };
}

function projectJson(): Json {
  return {
    id: 'p1', name: 'Song', tempo: 150, meter: { num: 4, den: 4 }, meta: {}, data: {}, schema: 'x',
    decks: [{ id: 'loop-a', vcaDb: 0, scenes: [{
      id: SCENE, name: 'Verse', lengthBars: 8, meter: { num: 4, den: 4 }, levelDb: 0, muted: false, meta: {}, data: {}, kind: { type: 'scene' },
      chords: { locked: false, seed: 1, segments: [] }, key: null,
      buses: [{ id: BUS, generatorType: LOOPS_PLUGIN_ID, levelDb: 6, muted: false, soloed: false, chain: [] }],
      tracks: [
        track(LOOP, 'loop.wav', {}, true),
        // frozen after the migration: the freeze stem is the clip, the loop's own clip kept aside
        { ...track(FROZEN_LOOP, 'frozen-loop.wav', { 'app.freezeClips': [{ id: 'x' }] }, false) },
        track(SYNTH, 'Lead', {}, false), // an unowned MIDI track with no audio: never a loop
        track(DRUM, 'Drums', { 'app.owner': '@signalsandsorcery/drum-generator' }, true),
      ],
    }] }, { id: 'loop-b', vcaDb: 0, scenes: [] }],
  };
}

let root: string;

function writePackage(album: string, name: string, project: Json, notes: Record<string, number> = {}, lock = ''): string {
  const dir = path.join(album, `${name}.sasproject`);
  fs.mkdirSync(path.join(dir, 'clips'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project));
  fs.writeFileSync(path.join(dir, '.lock'), lock);
  for (const t of [LOOP, FROZEN_LOOP, SYNTH, DRUM]) {
    const n = notes[t] ?? (t === SYNTH ? 3 : 0);
    fs.writeFileSync(path.join(dir, 'clips', `${clipOf(t)}.json`), JSON.stringify({ id: clipOf(t), notes: Array.from({ length: n }, () => ({ start: 0, dur: 1, pitch: 60, vel: 100 })), schema: 'sas-clip/1' }));
  }
  return dir;
}

/** A fake core over one package: it serves the snapshot and clips from the files and applies meta.patch in memory. */
class FakeRepairCore implements RepairCoreSession {
  readonly calls: Array<{ method: string; params: Json }> = [];
  stopped = false;
  private readonly project: Json;
  constructor(private readonly dir: string, private readonly failSubmit = false) {
    this.project = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')) as Json;
  }
  private tracks(): Json[] {
    return (this.project.decks as Array<{ scenes: Array<{ tracks: Json[] }> }>).flatMap((d) => d.scenes.flatMap((s) => s.tracks));
  }
  private patch(p: Json): void {
    const t = this.tracks().find((x) => x.id === (p.target as Json).id) as Json;
    t.meta = { ...(t.meta as Json), ...(p.set as Json) };
  }
  async call(method: string, params: Json): Promise<RpcReply> {
    this.calls.push({ method, params });
    if (method === 'project.snapshot') return { result: { seq: 1, committed: { generation: 1, lastSeq: 1 }, mode: 'readWrite', project: this.project } };
    if (method === 'project.clips') {
      const ids = params.clipIds as string[];
      return { result: { clips: ids.map((id) => JSON.parse(fs.readFileSync(path.join(this.dir, 'clips', `${id}.json`), 'utf8')) as Json) } };
    }
    if (method === 'intent.submit') {
      if (this.failSubmit) return { error: { code: -32602, message: 'refused' } };
      if (params.command === 'intent.batch') for (const i of (params.params as { intents: Json[] }).intents) this.patch(i.params as Json);
      else this.patch(params.params as Json);
      return { result: { seq: 2, changed: true } };
    }
    if (method === 'project.save') {
      fs.writeFileSync(path.join(this.dir, 'project.json'), JSON.stringify(this.project));
      return { result: { success: true } };
    }
    if (method === 'project.close') return { result: { success: true } };
    return { error: { code: -32601, message: `no ${method}` } };
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 's917-repair-'));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function input(dir: string): RepairInput {
  return readPackageForRepair(dir);
}

describe('checks', () => {
  it('the registry names each check once, the first two are S-917\'s', () => {
    expect(MIGRATION_REPAIR_CHECKS.map((c) => c.id)).toEqual(['loops-owner', 'loops-bus']);
    expect(new Set(MIGRATION_REPAIR_CHECKS.map((c) => c.id)).size).toBe(MIGRATION_REPAIR_CHECKS.length);
    expect(LOOPS_OWNER_CHECK.applies).toBe(true);
    expect(LOOPS_BUS_CHECK.applies).toBe(false);
    expect(() => resolveCheckIds(['nope'])).toThrow(/unknown migration repair check/);
  });

  it('loops-owner: an unowned track with audio (or kept freeze clips) and an empty MIDI clip; nothing else', () => {
    const dir = writePackage(root, 'song', projectJson());
    const plan = planMigrationRepair(input(dir), ['loops-owner']);
    expect(plan.changes.map((c) => c.trackId)).toEqual([LOOP, FROZEN_LOOP]);
    expect(plan.changes[0]?.intent).toEqual({ command: 'meta.patch', params: expect.objectContaining({ target: { kind: 'track', id: LOOP }, set: { 'app.owner': LOOPS_PLUGIN_ID } }) });
  });

  it('loops-owner: a clip with notes is not a loop; an unreadable clip is reported and left', () => {
    const dir = writePackage(root, 'song', projectJson(), { [LOOP]: 2 });
    fs.rmSync(path.join(dir, 'clips', `${clipOf(FROZEN_LOOP)}.json`));
    const plan = planMigrationRepair(input(dir), ['loops-owner']);
    expect(plan.changes).toEqual([]);
    expect(plan.findings.map((f) => f.trackId)).toEqual([FROZEN_LOOP]);
  });

  it('loops-bus only reports (never a change): each loop off the scene\'s Loops bus', () => {
    const dir = writePackage(root, 'song', projectJson());
    const plan = planMigrationRepair(input(dir), ['loops-bus']);
    expect(plan.changes).toEqual([]);
    expect(plan.findings.map((f) => f.trackId)).toEqual([LOOP, FROZEN_LOOP]);
    expect(plan.findings[0]?.summary).toMatch(/needs a listen/);
  });

  it('one submit: a single intent alone, two or more as one intent.batch (one undo step)', () => {
    const i = { command: 'meta.patch', params: { a: 1 } };
    expect(repairSubmitParams([i])).toEqual({ command: 'meta.patch', params: { a: 1 }, actor: 'cli', group: 'migration-repair' });
    expect(repairSubmitParams([i, i])).toEqual({ command: 'intent.batch', params: { intents: [i, i] }, actor: 'cli', group: 'migration-repair' });
  });
});

describe('package reads', () => {
  it('lists *.sasproject folders only, sorted', () => {
    writePackage(root, 'b', projectJson());
    writePackage(root, 'a', projectJson());
    fs.mkdirSync(path.join(root, 'notes'));
    fs.writeFileSync(path.join(root, 'x.sasproject'), 'a file, not a package');
    expect(listAlbumPackages(root).map((d) => path.basename(d))).toEqual(['a.sasproject', 'b.sasproject']);
  });

  it('a lock is held only when it names a live process (an empty lock is a released one)', () => {
    const dir = writePackage(root, 'a', projectJson());
    expect(readPackageLock(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: 4242 }));
    expect(readPackageLock(dir, () => true)?.alive).toBe(true);
    expect(readPackageLock(dir, () => false)?.alive).toBe(false);
    fs.writeFileSync(path.join(dir, '.lock'), 'garbage');
    expect(readPackageLock(dir, () => false)?.alive).toBe(true);
  });
});

describe('the album run', () => {
  it('dry run: lists every change per song, starts no core, writes nothing', async () => {
    const a = writePackage(root, 'a', projectJson());
    const b = writePackage(root, 'b', { ...projectJson(), decks: [] });
    const before = [fs.readFileSync(path.join(a, 'project.json'), 'utf8'), fs.readFileSync(path.join(b, 'project.json'), 'utf8')];
    const openCore = jest.fn(async (): Promise<RepairCoreSession> => {
      throw new Error('no core in a dry run');
    });
    const reports = await runAlbumRepair({ albumDir: root, apply: false }, { openCore });
    expect(openCore).not.toHaveBeenCalled();
    expect(reports.map((r) => [r.song, r.status, r.changes.length])).toEqual([['a', 'would-change', 2], ['b', 'nothing-to-change', 0]]);
    expect([fs.readFileSync(path.join(a, 'project.json'), 'utf8'), fs.readFileSync(path.join(b, 'project.json'), 'utf8')]).toEqual(before);
    const text = formatAlbumRepair(reports, false);
    expect(text).toContain(`change  loops-owner  scene "Verse" track "loop.wav" ${LOOP}: set app.owner = ${LOOPS_PLUGIN_ID}`);
    expect(text).toContain('2 song(s): 1 would-change, 1 nothing-to-change; 2 change(s), 2 finding(s)');
  });

  it('apply: ONE submit per song through the core, saved, re-checked, closed, stopped; a second run changes nothing', async () => {
    writePackage(root, 'a', projectJson());
    const cores: FakeRepairCore[] = [];
    const openCore = async (dir: string): Promise<RepairCoreSession> => {
      const c = new FakeRepairCore(dir);
      cores.push(c);
      return c;
    };
    const first = await runAlbumRepair({ albumDir: root, apply: true }, { openCore, isAlive: () => false });
    expect(first.map((r) => [r.status, r.changes.length])).toEqual([['changed', 2]]);
    expect(cores).toHaveLength(1);
    const core = cores[0] as FakeRepairCore;
    expect(core.calls.map((c) => c.method)).toEqual(['project.snapshot', 'project.clips', 'intent.submit', 'project.save', 'project.snapshot', 'project.clips', 'project.close']);
    expect(core.calls.filter((c) => c.method === 'intent.submit')[0]?.params.command).toBe('intent.batch');
    expect(core.stopped).toBe(true);
    const second = await runAlbumRepair({ albumDir: root, apply: true }, { openCore, isAlive: () => false });
    expect(second.map((r) => r.status)).toEqual(['nothing-to-change']);
    expect(cores).toHaveLength(1); // no core started for a package with nothing to change
  });

  it('apply: a package open in a running core is skipped and never opened', async () => {
    writePackage(root, 'a', projectJson(), {}, JSON.stringify({ pid: 4242 }));
    const openCore = jest.fn(async (dir: string): Promise<RepairCoreSession> => new FakeRepairCore(dir));
    const reports = await runAlbumRepair({ albumDir: root, apply: true }, { openCore, isAlive: () => true });
    expect(openCore).not.toHaveBeenCalled();
    expect(reports[0]?.status).toBe('skipped');
    expect(reports[0]?.why).toMatch(/pid 4242/);
  });

  it('apply: a refused submit is a failure that changed nothing, and the core is still stopped', async () => {
    const dir = writePackage(root, 'a', projectJson());
    const before = fs.readFileSync(path.join(dir, 'project.json'), 'utf8');
    let core: FakeRepairCore | null = null;
    const reports = await runAlbumRepair({ albumDir: root, apply: true }, { openCore: async (d) => (core = new FakeRepairCore(d, true)), isAlive: () => false });
    expect(reports[0]?.status).toBe('failed');
    expect(reports[0]?.why).toMatch(/nothing was changed/);
    expect(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')).toBe(before);
    expect((core as unknown as FakeRepairCore).stopped).toBe(true);
  });

  it('--songs narrows the run; an unknown check is refused before anything is read', async () => {
    writePackage(root, 'a', projectJson());
    writePackage(root, 'b', projectJson());
    const reports = await runAlbumRepair({ albumDir: root, apply: false, songs: ['b'] }, { openCore: jest.fn() as never });
    expect(reports.map((r) => r.song)).toEqual(['b']);
    await expect(runAlbumRepair({ albumDir: root, apply: false, checks: ['nope'] }, { openCore: jest.fn() as never })).rejects.toThrow(/unknown/);
  });
});
