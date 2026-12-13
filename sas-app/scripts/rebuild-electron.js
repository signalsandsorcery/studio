#!/usr/bin/env node

/**
 * Cross-platform twin of the old `rebuild:electron` npm script line:
 *
 *   electron-rebuild -f && codesign --force --sign - <the better-sqlite3 .node the app loads>
 *
 * The ad-hoc codesign of the rebuilt better-sqlite3 .node is macOS-only
 * (unsigned native modules get killed by Gatekeeper there); Windows/Linux
 * need only the rebuild step. Same commands, same order, on macOS.
 *
 * Windows-only pre-step: sweep leftover dev-session processes BEFORE
 * rebuilding. Ctrl+C on Windows does not reliably reach `concurrently -k`'s
 * children, so vite / electron / the engine core routinely survive the
 * previous session and keep .node files (bufferutil, better-sqlite3) mapped —
 * and unlike POSIX, Windows refuses to unlink a mapped DLL, so electron-rebuild
 * dies with EPERM. Nothing legitimate can be running from this repo's
 * node_modules while rebuild:electron executes (it is the FIRST step of
 * electron:dev), so anything matching is by definition stale. macOS never hits
 * this class (POSIX allows unlinking open files) and skips the sweep entirely.
 */

const { execSync, execFileSync } = require('child_process');
const path = require('path');

const repoRoot = path.join(__dirname, '..');

const run = (command) => {
  console.log(`> ${command}`);
  execSync(command, { stdio: 'inherit', cwd: repoRoot });
};

/** Lowercase + backslash-normalize for substring matching on Windows. */
const canon = (s) => String(s ?? '').toLowerCase().replace(/\//g, '\\');

function sweepStaleDevProcessesWin32() {
  // execFileSync (args array, no cmd.exe) so the quoting inside the PS
  // one-liner survives verbatim.
  const psCmd =
    "Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('node.exe','electron.exe','sas-core.exe') } | " +
    'Select-Object ProcessId, Name, CommandLine | ConvertTo-Json -Compress';
  let raw;
  try {
    raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], { encoding: 'utf8' });
  } catch {
    return; // enumeration failing is non-fatal — rebuild proceeds and errors as before
  }
  if (!raw || !raw.trim()) return;

  let procs;
  try {
    const parsed = JSON.parse(raw);
    procs = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return;
  }

  const repo = canon(repoRoot);
  const stale = procs.filter((p) => {
    if (!p || typeof p.ProcessId !== 'number') return false;
    if (p.ProcessId === process.pid || p.ProcessId === process.ppid) return false;
    const cmd = canon(p.CommandLine);
    if (!cmd.includes(repo)) return false; // only OUR repo's processes, never a packaged install
    // node.exe must be running repo node_modules code (vite / concurrently /
    // cross-env / electron cli). This spares repo-local `node scripts/...`
    // invocations — including THIS script and the npm chain that spawned it.
    if (canon(p.Name) === 'node.exe' && !cmd.includes('node_modules')) return false;
    return true;
  });

  for (const p of stale) {
    const label = String(p.CommandLine ?? p.Name).slice(0, 110);
    try {
      execSync(`taskkill /PID ${p.ProcessId} /T /F`, { stdio: 'pipe' });
      console.log(`[rebuild-electron] Killed leftover dev process ${p.ProcessId}: ${label}`);
    } catch {
      console.warn(`[rebuild-electron] Could not kill PID ${p.ProcessId} (${label}) — continuing`);
    }
  }
  if (stale.length > 0) {
    // File handles release at process death; give the OS a beat to settle.
    execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 400']);
  }
}

if (process.platform === 'win32') {
  sweepStaleDevProcessesWin32();
}

try {
  run('electron-rebuild -f');
} catch (error) {
  console.error('\nelectron-rebuild failed.');
  console.error(
    'If the error above is EPERM/EBUSY on a .node file, a process is still\n' +
    'holding the native module and survived the automatic sweep. Find it with:\n' +
    '  Get-CimInstance Win32_Process -Filter "name=\'node.exe\'" | Select ProcessId, CommandLine\n' +
    '  Stop-Process -Id <pid> -Force\n'
  );
  process.exit(1);
}

// better-sqlite3 13 is N-API and ships prebuilds/<platform>-<arch>.node; a compiled build/Debug or build/Release binary
// (only when one was built on purpose) wins over the prebuild at load time. Sign whichever one the app will load.
function betterSqliteBinary() {
  const dir = path.join(repoRoot, 'node_modules', 'better-sqlite3');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const found = require('./better-sqlite3-binary').betterSqliteBinary(dir);
  if (!found) throw new Error(`No better-sqlite3 binary found in ${dir} (build/Debug, build/Release, prebuilds/)`);
  return path.relative(repoRoot, found);
}

if (process.platform === 'darwin') {
  run(`codesign --force --sign - "${betterSqliteBinary()}"`);
}
