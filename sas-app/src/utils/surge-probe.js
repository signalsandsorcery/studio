/**
 * surge-probe.js - Check if Surge XT is installed on macOS
 * Returns 0 if installed, 1 if missing
 */

const { existsSync, readFileSync } = require('fs');
const { join } = require('path');
const os = require('os');

const HOME = os.homedir();

// Default macOS plugin folders (system + user)
const SEARCH_DIRS = [
  '/Library/Audio/Plug-Ins/VST3',
  '/Library/Audio/Plug-Ins/Components',
  '/Library/Audio/Plug-Ins/CLAP',
  join(HOME, 'Library/Audio/Plug-Ins/VST3'),
  join(HOME, 'Library/Audio/Plug-Ins/Components'),
  join(HOME, 'Library/Audio/Plug-Ins/CLAP')
];

// Candidates we accept as proof of Surge XT installation
const CANDIDATES = [
  'Surge XT.vst3',
  'Surge XT.component',
  'Surge XT.clap'
];

/**
 * Check if any candidate file exists in a directory
 */
function matchCandidate(dir) {
  return CANDIDATES.find(c => existsSync(join(dir, c)));
}

/**
 * Parse REAPER's ini file for custom VST paths
 */
function getReaperExtraDirs() {
  const ini = join(HOME, 'Library/Application Support/REAPER/reaper.ini');
  if (!existsSync(ini)) return [];
  
  try {
    const txt = readFileSync(ini, 'utf8');
    const line = txt.split('\n').find(l => l.startsWith('vstpath64='));
    return line ? line.replace('vstpath64=', '')
                     .split(';')
                     .filter(Boolean) : [];
  } catch (e) {
    console.error('Error reading reaper.ini:', e.message);
    return [];
  }
}

/**
 * Check if Surge XT is installed
 */
function isInstalled() {
  const dirs = [...SEARCH_DIRS, ...getReaperExtraDirs()];
  
  for (const dir of dirs) {
    try {
      const found = matchCandidate(dir);
      if (found) {
        console.log(`Found Surge XT: ${join(dir, found)}`);
        return true;
      }
    } catch (e) {
      // Directory might not exist or be accessible
      continue;
    }
  }
  
  return false;
}

/**
 * Get detailed installation info
 */
function getInstallationInfo() {
  const dirs = [...SEARCH_DIRS, ...getReaperExtraDirs()];
  const installations = [];
  
  for (const dir of dirs) {
    try {
      const found = matchCandidate(dir);
      if (found) {
        installations.push({
          path: join(dir, found),
          type: found.split('.').pop(),
          directory: dir
        });
      }
    } catch (e) {
      continue;
    }
  }
  
  return {
    installed: installations.length > 0,
    installations,
    searchedDirs: dirs
  };
}

// If run directly (not imported)
if (require.main === module) {
  if (process.argv.includes('--verbose')) {
    const info = getInstallationInfo();
    console.log(JSON.stringify(info, null, 2));
    process.exit(info.installed ? 0 : 1);
  } else {
    process.exit(isInstalled() ? 0 : 1);
  }
}

// Export for use as module
module.exports = {
  isInstalled,
  getInstallationInfo,
  SEARCH_DIRS,
  CANDIDATES
};