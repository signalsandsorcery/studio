/**
 * S-550 slices A3 + A4 (note §0.3 G1-G9, §1, §3): one copy-converter run, "Open a copy in the new engine".
 *
 * Order (each step refuses or fails closed; nothing writes to the v1 tree):
 *   1. core mode only (D-448); no legacy project loaded in this app (C2: Steve closes it; the converter never closes
 *      or saves anything); the copy tool present; no other S&S running (C13);
 *   2. the in-memory run lock (G5, C12): from here every legacy open is refused;
 *   3. the stale-run sweep (G6), the first disk preflight (the snapshot), the run folder `<caches>/sas-convert/<runId>`;
 *   4. the DB snapshot in a worker on its own READONLY handle (G2);
 *   5. the `.sasproj` cloned to `<run>/edit.xml` (a regular file, never through a link); the clone pass from the
 *      paths the SNAPSHOT names (R2-S6), after the second preflight (the files); then the process scan again (a hit
 *      stops the run: it closes the window between the first scan and the clones);
 *   6. B0 `sas-convert edit-json`; stage A's plan (A4) written under `<run>/plan/`;
 *   7. stage B `sas-convert plan [--dry-run]` into `~/Music/Signals and Sorcery/New engine/<name> (copy).sasproject`;
 *   8. always: the store closed, the lock released (after the child exits), then the run folder deleted (a failure is
 *      logged and left to the sweep; it never holds the lock, R2-S4).
 *
 * {@link abortConvertRunForQuit} is the quit hook (G9): the worker gets at most 3 s, the child SIGTERM then SIGKILL
 * after 5 s; then the lock is released and the folder removal attempted. It never throws.
 */

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { clonePass, defaultClonePassDeps, type ClonePassDeps, type CloneOutcome } from './clone-pass';
import { dbSnapshotBound, freeBytes as realFreeBytes, preflight, type PreflightNumbers } from './disk-preflight';
import type { InstrumentClassifierView } from './instrument-decision';
import { audioFileHeader, type AudioHeader } from './audio-header';
import { buildConvertPlan, collectCloneRequests, collectZoneRequests, copyName, folderName, planFiles, type EditJson, type FrozenTrackName, type StageAReport } from './plan-builder';
import { defaultProcessScanDeps, findOtherSas, otherSasRefusal, type ProcessScanDeps } from './process-scan';
import { ReadonlyLegacyStore } from './readonly-store';
import { releaseConvertRunLock, takeConvertRunLock, type ConvertRunToken } from './run-lock';
import { editJsonArgs, planArgs, runSasConvert, SAS_CONVERT_MISSING, type ChildRun } from './sas-convert-cli';
import { startSnapshot, type SnapshotHandle } from './snapshot';
import { createRunDir, newRunId as realNewRunId, removeRunDir, sweepStaleRuns, type SweepResult } from './temp-root';

export type ConvertMode = 'dry-run' | 'make';

export interface ConvertRunDeps {
  home: string;
  uid: number;
  /** The v1 userData and its music DB (read only through the snapshot worker). */
  userData: string;
  dbPath: string;
  appBuild: string;
  /** `~/Music/Signals and Sorcery/New engine` (C4). */
  destRoot: string;
  isCoreMode(): boolean;
  /** The name of a legacy project loaded in this app, or null. */
  loadedLegacyProject(): string | null;
  sasConvertBin: string | null;
  /**
   * D-462 guard 2: hold the app's own read-write DB connection open for as long as the snapshot's read-only handle
   * lives (so that reader is never the last connection: no checkpoint, no WAL removal). Null when the connection is
   * not open: the snapshot refuses to start. The release runs when the worker has exited.
   */
  holdLiveDb(): (() => void) | null;
  scanRecordPath: string | null;
  instrumentView(): InstrumentClassifierView;
  processScan?: ProcessScanDeps;
  clone?: ClonePassDeps;
  startTimeOf(pid: number): string | null;
  selfStartTime: string;
  newRunId?: () => string;
  now?: () => Date;
  freeBytes?: (p: string) => number;
  sqliteModule?: string;
  /** Tests only: hold the snapshot worker (T13). */
  testSnapshotHoldMs?: number;
  log?: (msg: string) => void;
}

export type ConvertOutcome =
  | {
      ok: true;
      mode: ConvertMode;
      runId: string;
      dest: string;
      stageA: StageAReport;
      /** Stage B's report (`convert-report/1`, its stdout), or null when it printed none. */
      stageB: unknown;
      /** S-677: the carried freezes' names (stage B's unrestorable list reads by them). */
      frozenTracks: FrozenTrackName[];
      preflight: PreflightNumbers[];
      sweep: SweepResult;
      cleanup: 'removed' | string;
    }
  | { ok: false; errorCode: string; error: string; runId?: string; cleanup?: 'removed' | string };

interface LiveRun {
  runId: string;
  token: ConvertRunToken;
  dir: string | null;
  snapshot: SnapshotHandle | null;
  child: ChildRun | null;
  aborted: boolean;
  deps: ConvertRunDeps;
}

let live: LiveRun | null = null;

export function convertRunInProgress(): boolean {
  return live !== null;
}

function fail(errorCode: string, error: string): ConvertOutcome {
  return { ok: false, errorCode, error };
}

function sha256File(p: string): string {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/** A destination that does not exist yet: `<name> (copy).sasproject`, then `(copy 2)`, … (§4.3). */
export function freeDestination(destRoot: string, copy: string): string {
  const base = folderName(copy);
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? base : base.endsWith(' (copy)') ? `${base.slice(0, -' (copy)'.length)} (copy ${n})` : `${base} ${n}`;
    const p = path.join(destRoot, `${name}.sasproject`);
    if (!fs.existsSync(p) && !fs.existsSync(`${p}.converting`)) return p;
  }
  throw new Error('no free name for the copy');
}

function writeExcl(dir: string, rel: string, bytes: Buffer): void {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeSync(fd, bytes);
  } finally {
    fs.closeSync(fd);
  }
}

function devOf(p: string): number | null {
  try {
    return fs.statSync(p).dev;
  } catch {
    return null;
  }
}

/** One run. Never throws: every failure is an outcome. */
export async function runConvert(projectId: string, mode: ConvertMode, deps: ConvertRunDeps): Promise<ConvertOutcome> {
  const log = deps.log ?? ((m: string): void => console.log(`[Convert] ${m}`));
  if (!deps.isCoreMode()) return fail('CORE_MODE_ONLY', 'Open a copy in the new engine is available while the new engine is switched on.');
  const loaded = deps.loadedLegacyProject();
  if (loaded) return fail('LEGACY_PROJECT_LOADED', `Close ${loaded} in the older version of Signals & Sorcery first.`);
  if (!deps.sasConvertBin) return fail('SAS_CONVERT_MISSING', SAS_CONVERT_MISSING);
  const scanDeps = deps.processScan ?? defaultProcessScanDeps();
  const others = await findOtherSas(scanDeps);
  if (others.length > 0) return fail('OTHER_SAS_RUNNING', otherSasRefusal(others));

  const runId = (deps.newRunId ?? realNewRunId)();
  const token = takeConvertRunLock(runId);
  if (!token) return fail('CONVERT_RUN_IN_PROGRESS', 'A copy is already being made.');
  const run: LiveRun = { runId, token, dir: null, snapshot: null, child: null, aborted: false, deps };
  live = run;
  let store: ReadonlyLegacyStore | null = null;
  let outcome: ConvertOutcome | null = null;
  const free = deps.freeBytes ?? realFreeBytes;
  const numbers: PreflightNumbers[] = [];
  try {
    const sweep = sweepStaleRuns({ home: deps.home, uid: deps.uid, now: (): number => Date.now(), startTimeOf: deps.startTimeOf }, runId);
    if (sweep.refused) return (outcome = fail('CACHE_ROOT_REFUSED', sweep.refused));

    const cacheParent = path.join(deps.home, 'Library', 'Caches');
    fs.mkdirSync(cacheParent, { recursive: true });
    const first = preflight({ dbBytes: dbSnapshotBound(deps.dbPath), crossVolumeBytes: 0, transcodeBytesByExt: {}, packageCopyBytes: 0, sameVolume: true }, { temp: free(cacheParent), dest: free(cacheParent) });
    numbers.push(first.numbers);
    if (!first.ok) return (outcome = fail('DISK_SPACE', first.error));

    const made = createRunDir({ home: deps.home, uid: deps.uid, now: (): number => Date.now(), startTimeOf: deps.startTimeOf }, runId, { pid: process.pid, startTime: deps.selfStartTime, appBuild: deps.appBuild });
    if ('error' in made) return (outcome = fail('CACHE_ROOT_REFUSED', made.error));
    run.dir = made.dir;

    // 4. the snapshot (its own read-only handle, in a worker), only while the app's connection is held open (D-462).
    const releaseLiveDb = deps.holdLiveDb();
    if (!releaseLiveDb) return (outcome = fail('APP_DB_NOT_OPEN', "The app's database connection is not open; the copy waits for it."));
    let handle: SnapshotHandle;
    try {
      handle = startSnapshot({ live: deps.dbPath, runDir: made.dir, ...(deps.sqliteModule ? { sqliteModule: deps.sqliteModule } : {}), ...(deps.testSnapshotHoldMs ? { testHoldMs: deps.testSnapshotHoldMs } : {}) });
    } catch (err: unknown) {
      releaseLiveDb();
      throw err;
    }
    run.snapshot = handle;
    void handle.closed.then(releaseLiveDb, releaseLiveDb);
    const snap = await handle.result;
    run.snapshot = null;
    if (run.aborted) return (outcome = fail('ABORTED', 'The app is quitting.'));
    if (!snap.ok) return (outcome = fail(snap.busy ? 'DB_BUSY' : 'SNAPSHOT_FAILED', snap.error));
    const snapshotSha = sha256File(snap.path);
    store = new ReadonlyLegacyStore(snap.path);
    const project = store.select<{ id: string; name: string; bound_project_path: string | null; project_path: string | null }>(
      `SELECT id, name, bound_project_path, project_path FROM projects WHERE id = ?`,
      projectId
    )[0];
    if (!project) return (outcome = fail('PROJECT_NOT_FOUND', 'That project is not in the database.'));

    // 5. the Edit copy, then the clone pass from the snapshot's paths.
    const sasproj = project.bound_project_path || project.project_path;
    let editXml = false;
    if (sasproj) {
      try {
        const st = fs.lstatSync(sasproj);
        if (st.isFile()) {
          await fs.promises.copyFile(sasproj, path.join(made.dir, 'edit.xml'), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
          editXml = true;
        }
      } catch {
        editXml = false;
      }
    }
    const requests = collectCloneRequests(store, projectId, { userData: deps.userData });
    const tmpDev = devOf(made.dir);
    let cross = 0;
    const transcode: Record<string, number> = {};
    for (const r of requests) {
      try {
        const st = fs.statSync(r.source);
        if (!st.isFile()) continue;
        if (st.dev !== tmpDev) cross += st.size;
        const ext = path.extname(r.source).slice(1).toLowerCase();
        if (['mp3', 'flac', 'ogg', 'caf'].includes(ext)) transcode[ext] = (transcode[ext] ?? 0) + st.size;
      } catch {
        /* reported by the clone pass */
      }
    }
    fs.mkdirSync(deps.destRoot, { recursive: true });
    const sameVolume = devOf(deps.destRoot) === tmpDev;
    const second = preflight({ dbBytes: snap.bytes, crossVolumeBytes: cross, transcodeBytesByExt: transcode, packageCopyBytes: sameVolume ? 0 : cross, sameVolume }, { temp: free(made.dir), dest: free(deps.destRoot) });
    numbers.push(second.numbers);
    if (!second.ok) return (outcome = fail('DISK_SPACE', second.error));
    const clones: CloneOutcome[] = await clonePass(requests, made.dir, deps.clone ?? defaultClonePassDeps());
    if (run.aborted) return (outcome = fail('ABORTED', 'The app is quitting.'));

    // 6. B0 and the plan.
    let edit: EditJson | null = null;
    if (editXml) {
      run.child = runSasConvert(deps.sasConvertBin, editJsonArgs(made.dir));
      const r = await run.child.result;
      run.child = null;
      if (run.aborted) return (outcome = fail('ABORTED', 'The app is quitting.'));
      if (r.code !== 0) return (outcome = fail('EDIT_READ_FAILED', `The project's Edit could not be read: ${r.stderr.trim().slice(0, 400)}`));
      const parsed = JSON.parse(fs.readFileSync(path.join(made.dir, 'edit.json'), 'utf8')) as EditJson;
      if (parsed.schema !== 'edit-json/1') return (outcome = fail('EDIT_READ_FAILED', `edit.json is ${String(parsed.schema)}, not edit-json/1`));
      edit = parsed;
    }
    // S-559: the sampler sounds the Edit copy names: the same read-only clone pass (realpath to read, regular files only,
    // dataless never opened, COPYFILE_EXCL into <tmp>/files), its own file ids, after its own disk preflight.
    const zoneRequests = collectZoneRequests(edit, { userData: deps.userData });
    if (zoneRequests.length > 0) {
      let zoneCross = 0;
      for (const r of zoneRequests) {
        try {
          const st = fs.statSync(r.source);
          if (st.isFile() && st.dev !== tmpDev) zoneCross += st.size;
        } catch {
          /* reported by the clone pass */
        }
      }
      const third = preflight({ dbBytes: 0, crossVolumeBytes: zoneCross, transcodeBytesByExt: {}, packageCopyBytes: sameVolume ? 0 : zoneCross, sameVolume }, { temp: free(made.dir), dest: free(deps.destRoot) });
      numbers.push(third.numbers);
      if (!third.ok) return (outcome = fail('DISK_SPACE', third.error));
      clones.push(...(await clonePass(zoneRequests, made.dir, deps.clone ?? defaultClonePassDeps(), 'z')));
      if (run.aborted) return (outcome = fail('ABORTED', 'The app is quitting.'));
      requests.push(...zoneRequests); // their folders join protectedRoots below
    }
    // The second process scan, after every clone (it closes the window between the first scan and the copies).
    const again = await findOtherSas(scanDeps);
    if (again.length > 0) return (outcome = fail('OTHER_SAS_RUNNING', otherSasRefusal(again)));
    const protectedRoots = new Set<string>([deps.userData]);
    if (sasproj) protectedRoots.add(path.dirname(sasproj));
    for (const c of requests) {
      protectedRoots.add(path.dirname(c.source));
      try {
        protectedRoots.add(path.dirname(fs.realpathSync(c.source)));
      } catch {
        /* missing */
      }
    }
    const dir = made.dir;
    const built = buildConvertPlan({
      store,
      projectId,
      runId,
      snapshotSha,
      takenAt: (deps.now ?? ((): Date => new Date()))().toISOString(),
      edit,
      clones: new Map(clones.map((c) => [c.key, c])),
      instrumentView: deps.instrumentView(),
      protectedRoots: [...protectedRoots].filter((p) => path.isAbsolute(p)),
      // S-680 / S-685: large panel values (soundHistory) carry as the live app keeps them: their parts by convert.putData
      dataPut: true,
      fileHeader: (rel: string): AudioHeader | null => (/^files\/f\d+\.[a-z0-9]{1,8}$/.test(rel) ? audioFileHeader(path.join(dir, rel)) : null),
      readEditBlob: (rel: string): Buffer | null => {
        if (!/^edit-blobs\/[0-9a-f]{64}\.txt$/.test(rel)) return null;
        try {
          return fs.readFileSync(path.join(dir, rel));
        } catch {
          return null;
        }
      },
    });
    for (const f of planFiles(built)) writeExcl(made.dir, f.rel, f.bytes);

    // 7. stage B.
    const dest = freeDestination(deps.destRoot, copyName(project.name));
    // The core's scan record by its exact name (ADR 0012 Round 2 B1); absent: every external slot is dropped and reported.
    const scanRecord = deps.scanRecordPath && path.basename(deps.scanRecordPath) === 'plugin-scan.json' && fs.existsSync(deps.scanRecordPath) ? deps.scanRecordPath : null;
    run.child = runSasConvert(deps.sasConvertBin, planArgs(made.dir, dest, scanRecord, mode === 'dry-run'));
    const b = await run.child.result;
    run.child = null;
    if (run.aborted) return (outcome = fail('ABORTED', 'The app is quitting.'));
    let stageB: unknown = null;
    try {
      stageB = b.stdout.trim() ? (JSON.parse(b.stdout) as unknown) : null;
    } catch {
      stageB = null;
    }
    if (b.code !== 0) return (outcome = fail('COPY_FAILED', `The copy could not be made: ${b.stderr.trim().slice(0, 400)}`));
    outcome = { ok: true, mode, runId, dest, stageA: built.report, stageB, frozenTracks: built.frozenTracks, preflight: numbers, sweep, cleanup: 'removed' };
    return outcome;
  } catch (err: unknown) {
    outcome = fail('CONVERT_FAILED', err instanceof Error ? err.message : String(err));
    return outcome;
  } finally {
    try {
      store?.close();
    } catch {
      /* closed */
    }
    // R2-S4: the lock goes first (the child has exited: every child await above settled), then the folder.
    releaseConvertRunLock(token);
    if (live === run) live = null;
    if (run.dir) {
      const r = removeRunDir({ home: deps.home, uid: deps.uid }, run.dir);
      const cleanup = r.ok ? 'removed' : `left to the sweep: ${r.error}`;
      if (!r.ok) log(`run ${runId}: the temp folder was not removed (${r.error}); the next start's sweep takes it`);
      if (outcome) (outcome as { cleanup?: string }).cleanup = cleanup;
    }
  }
}

/** The quit hook (G9, R2-S1): bounded, never throws, never reorders v1's quit steps (it runs before them). */
export async function abortConvertRunForQuit(): Promise<void> {
  const run = live;
  if (!run) return;
  run.aborted = true;
  try {
    if (run.snapshot) await run.snapshot.abort();
    if (run.child) await run.child.abort();
  } catch (err: unknown) {
    console.warn(`[Convert] quit: ${err instanceof Error ? err.message : String(err)}`);
  }
  releaseConvertRunLock(run.token);
  if (live === run) live = null;
  if (run.dir) {
    const r = removeRunDir({ home: run.deps.home, uid: run.deps.uid }, run.dir);
    if (!r.ok) console.warn(`[Convert] quit: the temp folder is left to the next start's sweep (${r.error})`);
  }
}

/** Tests only. */
export function resetConvertRunForTests(): void {
  live = null;
}
