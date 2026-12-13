#!/usr/bin/env node
/**
 * Process checking utilities for defensive startup
 */

const { execSync, execFileSync } = require('child_process');
const path = require('path');

/**
 * Find processes by name pattern
 * @param {string} pattern - Regex to match against the process command line
 * @returns {Array} - Array of process info objects
 */
function findProcessesByPattern(pattern) {
  try {
    if (process.platform === 'win32') {
      // Get-CimInstance, not wmic: wmic is removed on Win11 24H2+ (same fix
      // as port-checker/rebuild-electron), and the patterns handed to this
      // function are JS regexes — WQL LIKE never matched them anyway.
      const psCmd =
        'Get-CimInstance Win32_Process | ' +
        'Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress';
      const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
        encoding: 'utf8',
        windowsHide: true,
      });
      if (!raw || !raw.trim()) return [];
      const parsed = JSON.parse(raw);
      const procs = Array.isArray(parsed) ? parsed : [parsed];
      const re = new RegExp(pattern);
      return procs
        .filter((p) => p && p.CommandLine && re.test(p.CommandLine))
        .filter((p) => p.ProcessId !== process.pid)
        .map((p) => ({
          pid: String(p.ProcessId),
          command: p.CommandLine,
          fullLine: `${p.ProcessId},${p.CommandLine}`,
        }));
    }

    const command = `ps aux | grep -E "${pattern}" | grep -v grep || true`;
    const result = execSync(command, { encoding: 'utf8' });
    if (!result.trim()) {
      return [];
    }

    const processes = [];
    const lines = result.trim().split('\n');
    for (const line of lines) {
      const parts = line.split(/\s+/);
      if (parts.length >= 2) {
        processes.push({
          pid: parts[1],
          command: parts.slice(10).join(' '),
          fullLine: line
        });
      }
    }
    return processes;
  } catch (error) {
    return [];
  }
}

/**
 * Check if Node processes are running specific scripts
 * @param {string} scriptPattern - Pattern to match in script path
 * @returns {Array} - Array of Node processes
 */
function findNodeProcesses(scriptPattern) {
  return findProcessesByPattern(`node.*${scriptPattern}`);
}

/**
 * Kill processes by PID
 * @param {Array|string} pids - Process ID(s) to kill
 * @returns {boolean} - True if successful
 */
function killProcesses(pids) {
  if (!pids || (Array.isArray(pids) && pids.length === 0)) {
    return true;
  }
  
  const pidArray = Array.isArray(pids) ? pids : [pids];
  
  try {
    if (process.platform === 'darwin' || process.platform === 'linux') {
      for (const pid of pidArray) {
        try {
          execSync(`kill -9 ${pid} 2>/dev/null || true`);
        } catch (e) {
          // Ignore errors for individual PIDs
        }
      }
    } else if (process.platform === 'win32') {
      for (const pid of pidArray) {
        try {
          execSync(`taskkill /F /PID ${pid}`, { windowsHide: true });
        } catch (e) {
          // Ignore errors for individual PIDs
        }
      }
    }
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Check if a specific command is available
 * @param {string} command - Command to check
 * @returns {boolean} - True if command exists
 */
function commandExists(command) {
  try {
    if (process.platform === 'win32') {
      execSync(`where ${command}`, { windowsHide: true });
    } else {
      execSync(`which ${command}`);
    }
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Get system resource info
 * @returns {Object} - System info
 */
function getSystemInfo() {
  const info = {
    platform: process.platform,
    node: process.version,
    memory: process.memoryUsage(),
    uptime: process.uptime()
  };
  
  try {
    // Get available memory
    if (process.platform === 'darwin') {
      const memInfo = execSync('vm_stat', { encoding: 'utf8' });
      const pageSize = parseInt(execSync('pagesize', { encoding: 'utf8' }));
      const freePages = parseInt(memInfo.match(/Pages free:\s+(\d+)/)[1]);
      info.freeMemory = freePages * pageSize;
    } else if (process.platform === 'linux') {
      const memInfo = execSync('free -b', { encoding: 'utf8' });
      const lines = memInfo.trim().split('\n');
      const memLine = lines[1].split(/\s+/);
      info.totalMemory = parseInt(memLine[1]);
      info.freeMemory = parseInt(memLine[3]);
    }
  } catch (error) {
    // Ignore errors in getting system info
  }
  
  return info;
}

module.exports = {
  findProcessesByPattern,
  findNodeProcesses,
  killProcesses,
  commandExists,
  getSystemInfo
};

// If run directly, show the dev environment
if (require.main === module) {
  console.log('=== Signals & Sorcery Dev Environment ===');
  
  console.log('\nSystem Info:');
  const sysInfo = getSystemInfo();
  console.log(`  Platform: ${sysInfo.platform}`);
  console.log(`  Node: ${sysInfo.node}`);
  console.log(`  Memory: ${Math.round(sysInfo.memory.heapUsed / 1024 / 1024)}MB used`);
}