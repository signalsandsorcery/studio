#!/usr/bin/env node
/**
 * Port checking utilities for defensive startup
 */

const net = require('net');
const { execSync, execFileSync } = require('child_process');

/**
 * Loopback addresses a dev server can end up bound to.
 *
 * Probing only 127.0.0.1 is NOT enough. Vite binds `localhost`, which Node
 * resolves verbatim — on macOS that is ::1 first, so a live Vite holds
 * [::1]:5173 while 127.0.0.1:5173 stays bindable. An IPv4-only probe then
 * reports "available", every guard here waves the port through, and Vite
 * dies moments later with `Port 5173 is already in use` (strictPort: true),
 * taking the whole `concurrently -k` dev stack down with it.
 */
const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];

/**
 * Try to bind one host:port. Resolves only once the probe socket is fully
 * closed, so sequential probes can't collide with our own listener.
 * @param {number} port
 * @param {string} host
 * @returns {Promise<'in-use'|'free'|'unavailable'>}
 */
function probeBind(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();

    server.once('error', (err) => {
      // EADDRNOTAVAIL/EAFNOSUPPORT = this family isn't configured on the box
      // (e.g. IPv6 disabled). That is not a conflict.
      resolve(err.code === 'EADDRINUSE' ? 'in-use' : 'unavailable');
    });

    server.once('listening', () => {
      server.close(() => resolve('free'));
    });

    server.listen(port, host);
  });
}

/**
 * Check if a port is in use on ANY loopback family.
 * @param {number} port - Port to check
 * @returns {Promise<boolean>} - True if port is in use
 */
async function isPortInUse(port) {
  for (const host of LOOPBACK_HOSTS) {
    if ((await probeBind(port, host)) === 'in-use') {
      return true;
    }
  }
  return false;
}

/**
 * Does a netstat row's LOCAL address column carry exactly this port?
 * Exact matching matters: `findstr :5173` also hits `:51730` and
 * remote-address columns — and killProcessOnPort would then kill whatever
 * PID sat on that line.
 * @param {string} localColumn - e.g. `0.0.0.0:5173` or `[::1]:5173`
 * @param {number} port
 * @returns {boolean}
 */
function netstatLocalPortMatches(localColumn, port) {
  return localColumn.slice(localColumn.lastIndexOf(':') + 1) === String(port);
}

/**
 * Parse `netstat -ano` output into the PIDs LISTENING on an exact local
 * port. Exported for tests.
 * @param {string} output - raw `netstat -ano` output
 * @param {number} port
 * @returns {number[]}
 */
function parseNetstatListeners(output, port) {
  const pids = new Set();
  for (const line of String(output).split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // TCP rows: [proto, local, foreign, state, pid]. UDP rows have no state.
    if (parts.length < 5) continue;
    if (!/^TCP$/iu.test(parts[0])) continue;
    if (!/^LISTENING$/iu.test(parts[3])) continue;
    if (!netstatLocalPortMatches(parts[1], port)) continue;
    const pid = Number(parts[4]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

/**
 * Find what process is using a port
 * @param {number} port - Port to check
 * @returns {string|null} - Process info or null
 */
function findProcessUsingPort(port) {
  try {
    // On macOS, use lsof
    if (process.platform === 'darwin') {
      const result = execSync(`lsof -i :${port} -P -n | grep LISTEN || true`, {
        encoding: 'utf8'
      });
      return result.trim() || null;
    }
    
    // On Linux
    if (process.platform === 'linux') {
      const result = execSync(`ss -tlnp | grep :${port} || true`, {
        encoding: 'utf8'
      });
      return result.trim() || null;
    }
    
    // On Windows — filter in JS for an exact local-port match (see
    // netstatLocalPortMatches for why findstr substring matching is wrong).
    if (process.platform === 'win32') {
      const result = execSync('netstat -ano', {
        encoding: 'utf8',
        windowsHide: true
      });
      const lines = result.split(/\r?\n/).filter((line) => {
        const parts = line.trim().split(/\s+/);
        return parts.length >= 4 && /^(TCP|UDP)$/iu.test(parts[0]) &&
          netstatLocalPortMatches(parts[1], port);
      });
      return lines.join('\n').trim() || null;
    }

    return null;
  } catch (error) {
    return null;
  }
}

/**
 * List PIDs listening on a port (both IPv4 and IPv6 — `lsof -t` covers both).
 * @param {number} port
 * @returns {number[]}
 */
function findPidsOnPort(port) {
  if (process.platform === 'win32') {
    try {
      const result = execSync('netstat -ano', {
        encoding: 'utf8',
        windowsHide: true
      });
      return parseNetstatListeners(result, port);
    } catch {
      return [];
    }
  }

  try {
    const result = execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t 2>/dev/null || true`, {
      encoding: 'utf8'
    });
    return [...new Set(
      result.split('\n').map((l) => Number(l.trim())).filter((p) => Number.isInteger(p) && p > 0)
    )];
  } catch {
    return [];
  }
}

/**
 * Describe a PID: parent and full command line.
 * @param {number} pid
 * @returns {{pid: number, ppid: number, command: string}|null}
 */
function describePid(pid) {
  if (process.platform === 'win32') {
    return describePidWin32(pid);
  }

  try {
    const out = execSync(`ps -o ppid=,command= -p ${pid} 2>/dev/null || true`, {
      encoding: 'utf8'
    }).trim();
    if (!out) return null;
    const match = out.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) return null;
    return { pid, ppid: Number(match[1]), command: match[2].trim() };
  } catch {
    return null;
  }
}

/**
 * Windows describePid via CIM. `wmic` is deprecated and REMOVED by default on
 * Windows 11 24H2+ — when it threw, describePid returned null, every Vite
 * holder was classified "foreign", and preflight-dev permanently blocked
 * `npm run electron:dev`. Same Get-CimInstance approach as
 * scripts/rebuild-electron.js. Exported for tests (injectable exec).
 * @param {number} pid
 * @param {typeof execFileSync} [exec]
 * @returns {{pid: number, ppid: number, command: string}|null}
 */
function describePidWin32(pid, exec = execFileSync) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const psCmd =
    `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | ` +
    'Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress';
  try {
    // execFileSync (args array, no cmd.exe) so the quoting survives verbatim.
    const raw = exec('powershell.exe', ['-NoProfile', '-Command', psCmd], {
      encoding: 'utf8',
      windowsHide: true
    });
    if (!raw || !String(raw).trim()) return null;
    const parsed = JSON.parse(raw);
    const info = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!info) return null;
    const ppid = Number(info.ParentProcessId);
    return {
      pid,
      ppid: Number.isInteger(ppid) ? ppid : 0,
      command: String(info.CommandLine || '').trim()
    };
  } catch {
    return null;
  }
}

/**
 * Kill process using a port
 * @param {number} port - Port to free
 * @returns {boolean} - True if successful
 */
function killProcessOnPort(port) {
  try {
    if (process.platform === 'darwin' || process.platform === 'linux') {
      // Find PID and kill
      execSync(`lsof -ti :${port} | xargs kill -9 2>/dev/null || true`);
      return true;
    }
    
    if (process.platform === 'win32') {
      // Exact LISTENING-on-this-port PIDs only. The old findstr substring
      // match also hit remote-address columns and near-miss ports (:51730),
      // and would taskkill whatever PID sat on those lines.
      const result = execSync('netstat -ano', {
        encoding: 'utf8',
        windowsHide: true
      });
      for (const pid of parseNetstatListeners(result, port)) {
        execSync(`taskkill /F /PID ${pid}`, { windowsHide: true });
      }
      return true;
    }
    
    return false;
  } catch (error) {
    return false;
  }
}

/**
 * Wait for a port to become available
 * @param {number} port - Port to wait for
 * @param {number} timeout - Max wait time in ms
 * @returns {Promise<boolean>} - True if port became available
 */
async function waitForPortAvailable(port, timeout = 5000) {
  const startTime = Date.now();
  
  while (Date.now() - startTime < timeout) {
    if (!(await isPortInUse(port))) {
      return true;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  
  return false;
}

/**
 * Check multiple ports
 * @param {number[]} ports - Array of ports to check
 * @returns {Promise<Object>} - Status of each port
 */
async function checkPorts(ports) {
  const results = {};
  
  for (const port of ports) {
    const inUse = await isPortInUse(port);
    results[port] = {
      inUse,
      process: inUse ? findProcessUsingPort(port) : null
    };
  }
  
  return results;
}

module.exports = {
  isPortInUse,
  probeBind,
  LOOPBACK_HOSTS,
  findProcessUsingPort,
  findPidsOnPort,
  describePid,
  describePidWin32,
  parseNetstatListeners,
  killProcessOnPort,
  waitForPortAvailable,
  checkPorts
};

// If run directly, check ports from command line
if (require.main === module) {
  const ports = process.argv.slice(2).map(p => parseInt(p)).filter(p => !isNaN(p));
  
  if (ports.length === 0) {
    console.log('Usage: node port-checker.js <port1> [port2] ...');
    process.exit(1);
  }
  
  checkPorts(ports).then(results => {
    console.log('Port Status:');
    for (const [port, status] of Object.entries(results)) {
      if (status.inUse) {
        console.log(`  Port ${port}: IN USE`);
        if (status.process) {
          console.log(`    Process: ${status.process}`);
        }
      } else {
        console.log(`  Port ${port}: Available`);
      }
    }
  });
}