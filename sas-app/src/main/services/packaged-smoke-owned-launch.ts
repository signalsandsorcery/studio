/** Concrete inherited-sandbox core launch. Never attach, sweep foreign PIDs or detach a session. */
import * as fs from 'fs';
import { spawn, execFileSync, type ChildProcess } from 'child_process';
import type { ValidatedSmokeContract } from '../packaged-smoke-contract';
import type { SmokeLaunchIO, SmokeChild } from './packaged-smoke-lifecycle';
import { CORE_PROFILE } from './engine-profile';
import { coreRenderCacheDirUnder, ensureCoreRenderCacheDir } from './core-render-cache';
import { createOwnedMetadataInspector, processIncarnation, type SmokeProcessIdentity } from './owned-process-metadata';
export type { SmokeProcessIdentity } from './owned-process-metadata';

export interface OwnedLaunchSystem {
  spawn: typeof spawn;
  processes: () => readonly SmokeProcessIdentity[];
  listeners: (port: number) => readonly number[];
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  checkBinary: (binary: string) => void;
}
function refuse(): never { throw new Error('PACKAGED_SMOKE_OWNERSHIP_REFUSED'); }
/**
 * S-871 P12: the core's own render cache under the owned smoke home, made the way the ordinary core launch makes it
 * (audio-engine-manager: ensureCoreRenderCacheDir(coreRenderCacheDirUnder(home), home)) =
 * <runtime>/home/Library/Application Support/sas-core/render-cache-core. Never <userData>/render-cache (the C++ engine's
 * folder, which the core refuses, D-452); refused unless it is canonically inside the owned runtime.
 */
export function smokeCoreRenderCacheDir(home: string, runtime: string): string {
  const dir = ensureCoreRenderCacheDir(coreRenderCacheDirUnder(home, 'darwin'), home);
  if (!dir.startsWith(`${runtime}/home/`)) refuse();
  return dir;
}
function listeners(port: number): readonly number[] {
  try {
    const value = execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 1000, maxBuffer: 65536 });
    const ids = value.trim().split(/\s+/).filter(Boolean);
    if (!ids.every(id => /^[1-9][0-9]*$/.test(id))) return refuse();
    return [...new Set(ids.map(Number))];
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && error.status === 1 &&
        'stdout' in error && !String(error.stdout).trim() && 'stderr' in error && !String(error.stderr).trim()) return [];
    throw error;
  }
}
function system(validated: ValidatedSmokeContract, appPid: number): OwnedLaunchSystem {
  const c = validated.contract;
  return {
  spawn, processes: createOwnedMetadataInspector({ descriptor: c.metadataHelper, resources: `${c.app}/Contents/Resources`, appPid, appExecutable: c.executable, uid: c.claim.uid, home: c.paths.home, tmp: c.paths.tmp, cwd: c.runtime }), listeners, now: Date.now,
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  checkBinary(binary): void {
    const stat = fs.lstatSync(binary);
    if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(binary) !== binary || !(stat.mode & 0o111)) refuse();
  },
  };
}
const identity = processIncarnation;

export function ownedSmokeLaunchIO(validated: ValidatedSmokeContract, appPid: number, io: OwnedLaunchSystem = system(validated, appPid)): SmokeLaunchIO {
  const c = validated.contract;
  const owned = new Map<ChildProcess, string>();
  const priorGroup = new Map<ChildProcess, ReadonlySet<string>>();
  const alive = (child: SmokeChild): SmokeProcessIdentity | undefined => {
    if (owned.get(child.process) !== child.identity || child.process.exitCode !== null || child.process.signalCode !== null) return undefined;
    const rows = io.processes();
    const app = rows.find(row => row.pid === appPid);
    const core = rows.find(row => row.pid === child.process.pid);
    if (!app || !core || core.ppid !== appPid || core.pgid !== app.pgid || core.executable !== c.engine.executable || identity(core) !== child.identity) return undefined;
    return core;
  };
  const terminate = async (child: SmokeChild): Promise<void> => {
    if (owned.get(child.process) !== child.identity) refuse();
    if (child.process.exitCode !== null || child.process.signalCode !== null) throw new Error('PACKAGED_SMOKE_EXITED_CHILD_CLEANUP_UNVERIFIED');
    const core = alive(child);
    if (!core) refuse(); // never signal an uncertain or replacement process
    const descendants = new Set<number>([core.pid]);
    const rows = io.processes();
    for (let changed = true; changed;) {
      changed = false;
      for (const row of rows) if (descendants.has(row.ppid) && !descendants.has(row.pid)) { descendants.add(row.pid); changed = true; }
    }
    const captured = rows.filter(row => descendants.has(row.pid));
    let witnessedExit = false;
    const onExit = (): void => { witnessedExit = true; };
    child.process.once('exit', onExit);
    let uncertainDescendants = captured.some(row => row.pid !== core.pid);
    try {
    if (!child.process.kill('SIGKILL')) refuse();
    const until = io.now() + 1500;
    while (io.now() < until) {
      const current = io.processes();
      const baseline = priorGroup.get(child.process);
      // Ancestry can change after the parent exits. Incarnation cannot: keep watching captured
      // descendants even if reparented, and refuse unexplained late members of our owned group.
      const survivor = captured.some(old => current.some(row => identity(row) === identity(old)));
      const uncertainGroup = !baseline || current.some(row => row.pgid === core.pgid && !baseline.has(identity(row)));
      if (current.some(row => row.pgid === core.pgid && row.pid !== core.pid && !baseline?.has(identity(row)))) uncertainDescendants = true;
      // Group absence alone cannot prove an unwitnessed descendant exited rather than escaped.
      if (!survivor && !uncertainGroup && !uncertainDescendants && witnessedExit) {
        owned.delete(child.process); priorGroup.delete(child.process); return;
      }
      await io.sleep(25);
    }
    // Outer supervisor still owns the group; no false cleanup success and no foreign/orphan kill here.
    throw new Error('PACKAGED_SMOKE_OWNED_CLEANUP_INCOMPLETE');
    } finally { child.process.removeListener('exit', onExit); }
  };
  return {
    async assertPortsFree(ports): Promise<void> {
      for (const port of ports) {
        const owners = io.listeners(port);
        // Phase two: API/MCP may already belong to this app; core and fallback ports must be empty.
        if (owners.length && !((port === c.ports.api || port === c.ports.mcp) && owners.length === 1 && owners[0] === appPid)) refuse();
      }
    },
    async launch(binary, layout): Promise<SmokeChild> {
      if (binary !== c.engine.executable || layout !== validated.layout) refuse();
      io.checkBinary(binary);
      const before = io.processes();
      const app = before.find(row => row.pid === appPid);
      if (!app || app.executable !== c.executable) refuse();
      const settings = { bufferSize: 512, dummyDevice: true, masterMonitor: undefined, crashLogDir: c.paths.logs, coreBuild: 'production' as const, renderCacheDir: smokeCoreRenderCacheDir(c.paths.home, c.runtime) };
      const env = CORE_PROFILE.env({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', HOME: c.paths.home, CFFIXED_USER_HOME: c.paths.home, TMPDIR: c.paths.tmp }, settings);
      const child = io.spawn(binary, CORE_PROFILE.args(c.ports.engine, settings), { cwd: c.runtime, env, detached: false, shell: false, stdio: ['ignore', 'inherit', 'inherit'] });
      priorGroup.set(child, new Set(before.filter(row => row.pgid === app.pgid).map(identity)));
      let spawnError: Error | null = null;
      child.once('error', error => { spawnError = error; });
      const until = io.now() + 4000;
      let value: SmokeChild | null = null;
      try {
        while (io.now() < until) {
          if (spawnError || child.exitCode !== null || child.signalCode !== null) refuse();
          const record = io.processes().find(row => row.pid === child.pid);
          if (record) {
            if (record.ppid !== appPid || record.pgid !== app.pgid || record.executable !== binary) refuse();
            if (!value) { value = { process: child, identity: identity(record) }; owned.set(child, value.identity); }
            if (!alive(value)) refuse();
            const owners = io.listeners(c.ports.engine);
            if (owners.length === 1 && owners[0] === child.pid) return value;
            if (owners.length) refuse();
          }
          await io.sleep(25);
        }
        throw new Error('PACKAGED_SMOKE_OWNED_LAUNCH_TIMEOUT');
      } catch (error) {
        if (value) await terminate(value);
        else if (child.exitCode === null && child.signalCode === null) {
          // Only this freshly returned handle, not a discovered PID. Outer group supervision verifies cleanup.
          child.kill('SIGKILL');
          throw new Error('PACKAGED_SMOKE_UNVERIFIED_CHILD_CLEANUP');
        }
        throw error;
      }
    },
    ownsEndpoint(child, port): boolean {
      if (port !== c.ports.engine || !alive(child)) return false;
      const owners = io.listeners(port);
      return owners.length === 1 && owners[0] === child.process.pid;
    },
    terminate,
  };
}

/** Validate listeners after servers bind, without connecting to any endpoint. */
export async function waitForOwnedSmokeServers(validated: ValidatedSmokeContract, appPid: number, io: OwnedLaunchSystem = system(validated, appPid)): Promise<void> {
  const until = io.now() + 3000;
  while (io.now() < until) {
    const record = io.processes().find(row => row.pid === appPid);
    if (!record || record.executable !== validated.contract.executable) refuse();
    let complete = true;
    for (const port of [validated.contract.ports.api, validated.contract.ports.mcp]) {
      const owners = io.listeners(port);
      if (owners.length && (owners.length !== 1 || owners[0] !== appPid)) refuse();
      if (!owners.length) complete = false;
    }
    if (complete) return;
    await io.sleep(25);
  }
  throw new Error('PACKAGED_SMOKE_SERVER_BIND_TIMEOUT');
}
