/**
 * afterPack hook for electron-builder
 *
 * 1. Fixes the malformed Python3.framework structure created by PyInstaller
 *    inside the bundled stem-splitter binary. macOS code signing requires
 *    frameworks to have proper symlink structure:
 *    - Versions/Current -> Versions/X.Y (symlink)
 *    - Python3 -> Versions/Current/Python3 (symlink)
 *    - Resources -> Versions/Current/Resources (symlink)
 *
 *    PyInstaller creates actual directories instead of symlinks, causing
 *    "bundle format is ambiguous" errors during code signing.
 *
 * 2. Removes the non-matching architecture folders from arch-specific
 *    resource directories (sas-core, audio-tool, stem-splitter) to
 *    reduce bundle size — each build only needs its own architecture.
 */

const fs = require('fs');
const path = require('path');

/**
 * Fix a single Python3.framework to have proper symlink structure
 */
function fixFramework(frameworkPath) {
  console.log(`  Fixing framework: ${frameworkPath}`);

  const versionsPath = path.join(frameworkPath, 'Versions');
  const currentPath = path.join(versionsPath, 'Current');
  const version39Path = path.join(versionsPath, '3.9');

  // Check if we need to fix (Current is a directory, not a symlink)
  if (!fs.existsSync(currentPath)) {
    console.log(`    Skipping - no Current directory`);
    return;
  }

  const currentStat = fs.lstatSync(currentPath);
  if (currentStat.isSymbolicLink()) {
    console.log(`    Already fixed - Current is a symlink`);
    return;
  }

  // Current is a directory - we need to fix it
  console.log(`    Current is a directory, fixing structure...`);

  // If 3.9 doesn't exist but Current does, rename Current to 3.9
  if (!fs.existsSync(version39Path)) {
    console.log(`    Moving Current -> 3.9`);
    fs.renameSync(currentPath, version39Path);
  } else {
    // Both exist - remove Current directory (it's a duplicate)
    console.log(`    Removing duplicate Current directory`);
    fs.rmSync(currentPath, { recursive: true, force: true });
  }

  // Create Current as symlink to 3.9
  console.log(`    Creating symlink: Current -> 3.9`);
  fs.symlinkSync('3.9', currentPath);

  // Fix root-level symlinks
  const rootPython3 = path.join(frameworkPath, 'Python3');
  const rootResources = path.join(frameworkPath, 'Resources');

  // Fix Python3 at root
  if (fs.existsSync(rootPython3)) {
    const python3Stat = fs.lstatSync(rootPython3);
    if (!python3Stat.isSymbolicLink()) {
      console.log(`    Removing root Python3 file, creating symlink`);
      fs.rmSync(rootPython3);
      fs.symlinkSync('Versions/Current/Python3', rootPython3);
    }
  }

  // Fix Resources at root
  if (fs.existsSync(rootResources)) {
    const resourcesStat = fs.lstatSync(rootResources);
    if (!resourcesStat.isSymbolicLink()) {
      console.log(`    Removing root Resources dir, creating symlink`);
      fs.rmSync(rootResources, { recursive: true, force: true });
      fs.symlinkSync('Versions/Current/Resources', rootResources);
    }
  }

  console.log(`    Framework fixed successfully`);
}

/**
 * Recursively find all Python3.framework directories
 */
function findFrameworks(dir, frameworks = []) {
  if (!fs.existsSync(dir)) return frameworks;

  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);

    if (entry.name === 'Python3.framework' && entry.isDirectory()) {
      frameworks.push(fullPath);
    } else if (entry.isDirectory() && !entry.isSymbolicLink()) {
      // Don't follow symlinks to avoid infinite loops
      findFrameworks(fullPath, frameworks);
    }
  }

  return frameworks;
}

/**
 * Find the .app bundle inside the output directory
 */
function findAppBundle(outDir) {
  const entries = fs.readdirSync(outDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith('.app')) {
      return path.join(outDir, entry.name);
    }
  }
  return null;
}

/**
 * Locate the packed resources directory for ANY platform layout.
 * mac: <outDir>/<name>.app/Contents/Resources. Windows/Linux unpacked:
 * <outDir>/resources. The old .app-only lookup made this whole hook a no-op
 * on Windows — mac binaries (hundreds of MB) shipped inside the NSIS
 * installer and Resources/shared (required by the out-of-asar MCP server)
 * was never staged.
 */
function resolveResourcesDir(outDir) {
  const appBundle = findAppBundle(outDir);
  if (appBundle) {
    return { appBundle, resourcesDir: path.join(appBundle, 'Contents', 'Resources') };
  }
  const flat = path.join(outDir, 'resources');
  if (fs.existsSync(flat)) {
    return { appBundle: null, resourcesDir: flat };
  }
  return { appBundle: null, resourcesDir: null };
}

/**
 * Arch dirs staged under resources/{sas-core,audio-tool,stem-splitter}.
 * Naming matches shared/paths.ts getNativeBinaryArchDir: mac keeps bare arch
 * dirs, Windows uses the platform-qualified win32-x64.
 */
const KNOWN_ARCH_FOLDERS = ['arm64', 'x86_64', 'win32-x64'];

/**
 * Remove non-matching architecture folders from a resource directory
 * to reduce bundle size. Each build only needs its own architecture.
 */
function stripNonMatchingArch(resourcePath, label, targetFolder) {
  if (!fs.existsSync(resourcePath)) {
    console.log(`[afterPack] No ${label} directory found at: ${resourcePath}`);
    return;
  }

  const entries = fs.readdirSync(resourcePath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const folderName = entry.name;
      const folderPath = path.join(resourcePath, folderName);
      const isArchFolder = KNOWN_ARCH_FOLDERS.includes(folderName);

      if (isArchFolder && folderName !== targetFolder) {
        console.log(`[afterPack] Removing non-matching ${label} arch folder: ${folderName}`);
        try {
          fs.rmSync(folderPath, { recursive: true, force: true });
          console.log(`[afterPack] Removed ${label}/${folderName} (saved space)`);
        } catch (err) {
          console.error(`[afterPack] Failed to remove ${label}/${folderName}:`, err.message);
        }
      }
    }
  }
}

/**
 * Remove non-matching architecture folders from native-binary resource
 * directories to reduce bundle size. Each build only needs its own
 * architecture.
 */
function removeNonMatchingArchitectures(resourcesBase, targetFolder) {
  console.log(`[afterPack] Target arch folder: ${targetFolder}`);

  // Strip arch folders for each resource that uses arch-specific directories.
  // The engine core (sas-core + its plugin-host child; arm64 only). The release hook checks the
  // packed stage right after this (release-native-signing.js), so a strip that took the core would refuse.
  stripNonMatchingArch(path.join(resourcesBase, 'sas-core'), 'sas-core', targetFolder);
  // sas-audio-tool — a single Rust CLI (../sas-native-tools); no framework, no symlinks,
  // so the strip is a plain directory removal of the non-matching arch.
  stripNonMatchingArch(path.join(resourcesBase, 'audio-tool'), 'audio-tool', targetFolder);
  // ffmpeg (D-868, process_audio compress): one pinned static binary per arch, same shape.
  stripNonMatchingArch(path.join(resourcesBase, 'ffmpeg'), 'ffmpeg', targetFolder);
  // sas-stem-splitter — same shape as audio-tool post-Python-port (single
  // static binary per arch). The arch-agnostic models/ subdir is preserved
  // because it isn't named arm64/x86_64/win32-x64.
  stripNonMatchingArch(path.join(resourcesBase, 'stem-splitter'), 'stem-splitter', targetFolder);
}

/**
 * Copy shared directory to Resources for MCP server
 * The MCP server runs outside the asar and needs access to shared types
 */
function copySharedToResources(resourcesDir) {
  const sharedSrc = path.join(process.cwd(), 'dist', 'shared');
  const sharedDest = path.join(resourcesDir, 'shared');

  if (!fs.existsSync(sharedSrc)) {
    console.log('[afterPack] dist/shared not found, skipping shared copy');
    return;
  }

  console.log(`[afterPack] Copying dist/shared to Resources/shared for MCP server`);

  // Remove existing shared directory if it exists
  if (fs.existsSync(sharedDest)) {
    fs.rmSync(sharedDest, { recursive: true, force: true });
  }

  // Copy recursively
  copyDirRecursive(sharedSrc, sharedDest);
  console.log('[afterPack] Shared directory copied successfully');
}

/**
 * Recursively copy a directory
 */
function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * electron-builder afterPack hook
 */
exports.default = async function(context) {
  const outDir = context.appOutDir;
  const arch = context.arch; // 1 = x64, 3 = arm64 (Electron arch enum)
  const platformName = context.electronPlatformName || process.platform;

  // Convert Electron arch enum to string
  const archMap = { 1: 'x64', 3: 'arm64' };
  const targetArch = archMap[arch] || 'x64';
  const targetFolder =
    platformName === 'win32' ? 'win32-x64' : targetArch === 'arm64' ? 'arm64' : 'x86_64';

  console.log(`\n[afterPack] Processing ${outDir}`);
  console.log(`[afterPack] Platform ${platformName}, arch ${targetArch} (enum: ${arch})`);

  const { appBundle, resourcesDir } = resolveResourcesDir(outDir);
  if (!resourcesDir) {
    console.log('[afterPack] No resources directory found, skipping');
    return;
  }
  console.log(`[afterPack] Resources at: ${resourcesDir}`);

  // 1. Remove non-matching architecture folders from arch-specific resource
  //    dirs — on Windows this is what keeps the mac arm64/x86_64 binaries out
  //    of the NSIS installer.
  try {
    removeNonMatchingArchitectures(resourcesDir, targetFolder);
  } catch (error) {
    console.error('[afterPack] Error removing non-matching architectures:', error.message);
    // Non-fatal - continue with other fixes
  }

  // 2. Copy shared directory to Resources for MCP server — required on EVERY
  //    platform. The shared directory is in the asar for the main app, but
  //    the MCP server runs outside the asar and needs its own copy.
  try {
    copySharedToResources(resourcesDir);
  } catch (error) {
    console.error('[afterPack] Error copying shared directory:', error.message);
    throw error; // Fail the build if we can't copy shared
  }

  // 3. Every `file:` dependency's runtime entry (plugin SDK, plugins, the
  //    arranger contract's dist/index.cjs) must be in the packed app — their
  //    dists are gitignored build artifacts, and a missing one throws at
  //    require on first launch. Fatal, on every platform (S-070).
  require('./verify-packaged-deps').assertPackagedRuntimeDeps(resourcesDir, path.resolve(__dirname, '..'));

  // 3b. Native addons ship prebuilds for other targets (better-sqlite3, bufferutil, utf-8-validate): the package must
  //     carry only binaries for its own target (a darwin-x64 Mach-O fails the release verify; the others are dead
  //     weight that would be signed), and better-sqlite3 exactly its own prebuild, unpacked. Fatal.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const addons = require('./verify-packaged-deps');
  addons.assertBetterSqlite3Packaged(resourcesDir, platformName, targetArch);
  addons.assertNativeAddonsForTarget(resourcesDir, platformName, targetArch);

  // 4. Fix Python3.framework symlinks — mac-only (frameworks only exist
  //    inside a .app bundle; symlinkSync would also need privileges on
  //    Windows).
  if (!appBundle) {
    console.log('[afterPack] No .app bundle (non-mac build) — framework fix not applicable\n');
    return;
  }
  console.log(`[afterPack] Scanning for Python frameworks in: ${appBundle}`);

  // Find all Python3.framework directories inside the app bundle
  const frameworks = findFrameworks(appBundle);

  if (frameworks.length === 0) {
    console.log('[afterPack] No Python3.framework found, skipping');
    return;
  }

  console.log(`[afterPack] Found ${frameworks.length} framework(s) to fix`);

  for (const framework of frameworks) {
    try {
      fixFramework(framework);
    } catch (error) {
      console.error(`[afterPack] Error fixing ${framework}:`, error.message);
      throw error; // Fail the build if we can't fix the framework
    }
  }

  console.log('[afterPack] All frameworks fixed\n');
};

// Named exports for tests (exports.default is the electron-builder hook).
exports.resolveResourcesDir = resolveResourcesDir;
exports.stripNonMatchingArch = stripNonMatchingArch;
exports.removeNonMatchingArchitectures = removeNonMatchingArchitectures;
exports.KNOWN_ARCH_FOLDERS = KNOWN_ARCH_FOLDERS;
