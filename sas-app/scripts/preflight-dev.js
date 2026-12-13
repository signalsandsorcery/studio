#!/usr/bin/env node
/**
 * Preflight for `npm run electron:dev` — recover from a crashed previous run.
 *
 * WHY THIS EXISTS
 * ---------------
 * When a dev run dies hard (OOM, disk full, SIGKILL, closed terminal), the
 * `concurrently -k` supervisor never gets to reap its children. The Vite dev
 * server survives, reparented to PID 1, still holding port 5173. The next
 * `npm run electron:dev` then fails permanently:
 *
 *   error when starting dev server:
 *   Error: Port 5173 is already in use     <- vite.config.mts sets strictPort: true
 *
 * Vite exits 1, `concurrently -k` tears down the electron waiter with it, and
 * the user is stuck in a dead state that clearing disk space does NOT fix —
 * the orphan has to be reaped first. This preflight reaps it.
 *
 * SAFETY LINE (deliberate, do not "simplify" this away)
 * ----------------------------------------------------
 *   - Port 5173 (Vite) is AUTO-RECLAIMED, but only when the holder is a
 *     process belonging to THIS repo. Vite holds no user state; killing it
 *     costs a rebuild and nothing else. A foreign holder is never killed —
 *     we stop and report instead.
 *   - App ports (7654/7655/19100) are WARN-ONLY. Those are held by a running
 *     Electron instance that may have unsaved music work in it. We never kill
 *     that for you; we tell you it is there and what it will do.
 *   - Low disk WARNS, never blocks. Blocking on low disk would recreate the
 *     exact dead state this script exists to prevent.
 *
 * Escape hatch: SAS_SKIP_DEV_PREFLIGHT=1 skips everything.
 */

const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const {
  isPortInUse,
  findPidsOnPort,
  describePid,
  waitForPortAvailable
} = require('./utils/port-checker');

const PROJECT_ROOT = path.resolve(__dirname, '..');

/** Vite's port. strictPort: true, so a conflict here is fatal, not degraded. */
const VITE_PORT = 5173;

/**
 * Ports owned by the Electron main process. These self-heal by incrementing
 * (api-server.ts / simple-test-server.ts retry port+1), so a conflict is not
 * fatal — but it IS silently wrong: the `sas` CLI, Errantry and MCP clients
 * all target the fixed default and would talk to the ORPHAN, not the app you
 * just started. Worth a loud warning, not worth killing unsaved work over.
 */
const APP_PORTS = [
  { port: 7654, service: 'Test server (ENABLE_TEST_SERVER)' },
  { port: 7655, service: 'Agent API server (sas CLI / Errantry)' },
  { port: 19100, service: 'MCP server (SSE)' }
];

/** Warn under this much free space. The crash that motivated this hit 0. */
const LOW_DISK_GIB = 5;

const colors = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m'
};

function log(message, color = colors.reset) {
  console.log(`${color}${message}${colors.reset}`);
}

/** Platform-appropriate "inspect this port" one-liner for error hints. */
function inspectPortHint(port, platform = process.platform) {
  return platform === 'win32'
    ? `netstat -ano | findstr :${port}`
    : `lsof -nP -iTCP:${port} -sTCP:LISTEN`;
}

/** Platform-appropriate "kill these PIDs" one-liner for error hints. */
function killHint(pids, platform = process.platform) {
  const list = pids.length ? pids : ['<pid>'];
  return platform === 'win32'
    ? `taskkill /F ${list.map((p) => `/PID ${p}`).join(' ')}`
    : `kill ${list.join(' ')}`;
}

/** Lowercase + backslash-normalize for path substring matching on Windows
 *  (same canon as rebuild-electron.js): WMI command lines legitimately differ
 *  from path.resolve output in drive-letter case and separator style. */
function canonWin32(s) {
  return String(s ?? '').toLowerCase().replace(/\//g, '\\');
}

/**
 * Is this command line a dev process belonging to THIS checkout?
 *
 * Matching on the absolute project root is what keeps us from killing an
 * unrelated service that happens to sit on 5173 (another app's dev server,
 * a colleague's tunnel, a sibling checkout of this same repo).
 *
 * @param {string} command - full command line
 * @param {string} projectRoot - absolute path to this checkout
 * @param {NodeJS.Platform} [platform]
 * @returns {boolean}
 */
function isOwnedByThisRepo(command, projectRoot, platform = process.platform) {
  if (!command) return false;
  if (platform === 'win32') {
    // Case/separator-insensitive: `C:\Users\...` must match `c:/users/...` —
    // exact matching classified every Vite holder as "foreign" and blocked
    // electron:dev outright.
    return canonWin32(command).includes(canonWin32(projectRoot));
  }
  return command.includes(projectRoot);
}

/**
 * Walk up from a port holder collecting the supervisor chain that belongs to
 * this repo (vite <- npm run dev <- cross-env ...). Killing only the leaf
 * leaves those parents behind; on some npm versions they respawn or linger
 * and hold the terminal.
 *
 * @param {number} pid
 * @param {string} projectRoot
 * @param {(pid: number) => ({pid:number, ppid:number, command:string}|null)} describe
 * @param {NodeJS.Platform} [platform]
 * @returns {Array<{pid:number, ppid:number, command:string}>} leaf-first
 */
function collectRepoProcessChain(pid, projectRoot, describe = describePid, platform = process.platform) {
  const chain = [];
  const seen = new Set();
  let current = pid;

  while (Number.isInteger(current) && current > 1 && !seen.has(current)) {
    seen.add(current);
    const info = describe(current);
    if (!info || !isOwnedByThisRepo(info.command, projectRoot, platform)) break;
    chain.push(info);
    current = info.ppid;
  }

  return chain;
}

/**
 * Terminate PIDs politely, then forcibly. Leaf-first so supervisors don't
 * treat a dead child as a crash worth restarting.
 * @param {Array<{pid:number}>} procs
 */
function terminate(procs) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    for (const proc of procs) {
      try {
        process.kill(proc.pid, signal);
      } catch {
        // Already gone — that is the goal, not an error.
      }
    }
    if (signal === 'SIGTERM') {
      // Give SIGTERM a moment to land before escalating. Atomics.wait blocks
      // synchronously on every platform (`sleep` is not a Windows command).
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 750);
    }
  }
}

/**
 * Reclaim the Vite port when a previous run orphaned it.
 * @returns {Promise<boolean>} true if the port is usable now
 */
async function reclaimVitePort() {
  if (!(await isPortInUse(VITE_PORT))) {
    log(`  ✓ Port ${VITE_PORT} (Vite dev server) is free`, colors.green);
    return true;
  }

  log(`  ⚠️  Port ${VITE_PORT} (Vite dev server) is held by an existing process`, colors.yellow);

  const pids = findPidsOnPort(VITE_PORT);
  if (pids.length === 0) {
    log(`  ❌ Port ${VITE_PORT} is in use but no owning PID could be found.`, colors.red);
    log(`     Vite uses strictPort, so startup WILL fail. Investigate with:`, colors.dim);
    log(`       ${inspectPortHint(VITE_PORT)}`, colors.dim);
    return false;
  }

  const targets = [];
  const foreign = [];

  for (const pid of pids) {
    const chain = collectRepoProcessChain(pid, PROJECT_ROOT);
    if (chain.length === 0) {
      foreign.push(describePid(pid) || { pid, command: '(unknown process)' });
    } else {
      targets.push(...chain);
    }
  }

  if (foreign.length > 0) {
    log(`  ❌ Port ${VITE_PORT} is held by a process that is NOT part of this project:`, colors.red);
    for (const proc of foreign) {
      log(`       PID ${proc.pid}  ${proc.command}`, colors.dim);
    }
    log(`     Refusing to kill it. Free the port yourself, then retry:`, colors.yellow);
    log(`       ${killHint(foreign.map((p) => p.pid))}`, colors.dim);
    return false;
  }

  log(`  🧹 Reclaiming orphaned dev processes from a previous run:`, colors.cyan);
  for (const proc of targets) {
    const orphanNote = proc.ppid === 1 ? ' (orphaned — parent died)' : '';
    log(`       PID ${proc.pid}${orphanNote}  ${proc.command}`, colors.dim);
  }

  terminate(targets);

  const freed = await waitForPortAvailable(VITE_PORT, 5000);
  if (freed) {
    log(`  ✓ Port ${VITE_PORT} reclaimed`, colors.green);
    return true;
  }

  log(`  ❌ Port ${VITE_PORT} is still held after kill. Try manually:`, colors.red);
  log(`       npm run kill:ports`, colors.dim);
  return false;
}

/**
 * Warn about a still-running app instance holding the agent-facing ports.
 * Never kills — that process may hold unsaved work.
 */
async function warnOnAppPorts() {
  const busy = [];

  for (const { port, service } of APP_PORTS) {
    if (await isPortInUse(port)) {
      const pids = findPidsOnPort(port);
      busy.push({ port, service, pids });
    }
  }

  if (busy.length === 0) return;

  log('');
  log('  ⚠️  An existing app instance is holding agent-facing ports:', colors.yellow);
  for (const { port, service, pids } of busy) {
    log(`       ${port}  ${service}${pids.length ? `  (PID ${pids.join(', ')})` : ''}`, colors.dim);
  }
  log('     The new instance will fall back to the next free port, so the sas', colors.dim);
  log('     CLI, Errantry and MCP clients would still target the OLD one.', colors.dim);
  log('     Not killing it — it may hold unsaved work. Quit it first, or:', colors.dim);
  log(`       ${killHint(busy.flatMap((b) => b.pids))}`, colors.dim);
}

/**
 * Warn when free disk is low. Disk exhaustion is what kills a dev run hard
 * enough to orphan the port in the first place.
 */
function warnOnLowDisk() {
  try {
    let availGib;
    if (process.platform === 'win32') {
      // statfsSync exists since Node 18.15 — no shelling out needed.
      const s = fs.statfsSync(PROJECT_ROOT);
      availGib = (s.bavail * s.bsize) / 1024 / 1024 / 1024;
    } else {
      const out = execSync(`df -k "${PROJECT_ROOT}"`, { encoding: 'utf8' });
      const line = out.trim().split('\n').pop();
      const availKb = Number(line.trim().split(/\s+/)[3]);
      if (!Number.isFinite(availKb)) return;
      availGib = availKb / 1024 / 1024;
    }

    if (availGib < LOW_DISK_GIB) {
      log('');
      log(`  ⚠️  Low disk: ${availGib.toFixed(1)} GiB free`, colors.yellow);
      log('     Builds and the audio engine can die mid-run at this level,', colors.dim);
      log('     which is exactly what orphans the dev server. Free space soon.', colors.dim);
    }
  } catch {
    // Never let a diagnostic block startup.
  }
}

async function main() {
  if (process.env.SAS_SKIP_DEV_PREFLIGHT === '1') {
    return;
  }

  log('🔍 Dev preflight', colors.bright + colors.cyan);

  const ok = await reclaimVitePort();
  await warnOnAppPorts();
  warnOnLowDisk();

  if (!ok) {
    log('');
    log('❌ Preflight failed — startup would die on the port conflict.', colors.red);
    log('   Resolve the above, or bypass with SAS_SKIP_DEV_PREFLIGHT=1.', colors.dim);
    process.exit(1);
  }

  log('');
}

if (require.main === module) {
  main().catch((err) => {
    // A broken preflight must never be the reason the app won't start.
    log(`⚠️  Preflight error (continuing anyway): ${err.message}`, colors.yellow);
    process.exit(0);
  });
}

module.exports = {
  isOwnedByThisRepo,
  collectRepoProcessChain,
  inspectPortHint,
  killHint,
  VITE_PORT,
  APP_PORTS,
  LOW_DISK_GIB
};
