/**
 * Build-time resource verification script.
 *
 * Validates that all bundled resources (presets, audio engine, audio processor)
 * are present and valid before packaging. Exits non-zero on failure.
 *
 * Usage:
 *   npx ts-node scripts/verify-resources.ts
 *   VERIFY_STRICT_ARCH=true npx ts-node scripts/verify-resources.ts
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type CheckStatus = 'PASS' | 'FAIL' | 'WARN';

interface CheckResult {
  status: CheckStatus;
  message: string;
}

interface ManifestPreset {
  name: string;
  category: string;
}

interface Manifest {
  plugin: string;
  version: string;
  presets: ManifestPreset[];
}

interface ExtraResourceEntry {
  from: string;
  to: string;
  filter?: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PROJECT_ROOT = path.resolve(__dirname, '..');
const RESOURCES_DIR = path.join(PROJECT_ROOT, 'resources');

/** Every configured release resource is required. Trial diagnostics below are not the packaging gate. */
export const OPTIONAL_EXTRA_RESOURCES: readonly string[] = [];

/** sas-guard `profile::BUILD_MARKER` prefixes, compiled into each sas-core build (S-469 C-1). */
export const CORE_PRODUCTION_MARKER = 'sas-guard build: production';
export const CORE_LAB_MARKER = 'sas-guard build: lab';

// Mach-O magic numbers (big-endian representation of first 4 bytes)
const MACHO_MAGIC = {
  MH_MAGIC_64: 0xfeedfacf, // 64-bit
  MH_CIGAM_64: 0xcffaedfe, // 64-bit (reversed)
  MH_MAGIC: 0xfeedface, // 32-bit
  MH_CIGAM: 0xcefaedfe, // 32-bit (reversed)
  FAT_MAGIC: 0xcafebabe, // Universal
  FAT_CIGAM: 0xbebafeca, // Universal (reversed)
};

const MIN_BINARY_SIZE = 1_000_000; // 1 MB

// Mach-O CPU types
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

// PE (Windows) machine types
const PE_MACHINE_AMD64 = 0x8664;
const PE_MACHINE_ARM64 = 0xaa64;

/** Resources dir + expected PE machine for the Windows build host. */
const WIN_ARCH_DIR = 'win32-x64';

// ---------------------------------------------------------------------------
// Helpers (exported for testing)
// ---------------------------------------------------------------------------

export function isValidSemver(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version.trim());
}

export function isMachOBinary(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
    const magic = buf.readUInt32BE(0);
    return Object.values(MACHO_MAGIC).includes(magic);
  } catch {
    return false;
  }
}

/**
 * Read the CPU architecture from a Mach-O binary header.
 * Returns 'arm64', 'x86_64', 'universal', or null if not determinable.
 */
export function getMachOArch(filePath: string): string | null {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(8);
    fs.readSync(fd, buf, 0, 8, 0);
    fs.closeSync(fd);

    const magic = buf.readUInt32BE(0);
    let cputype: number;

    if (magic === MACHO_MAGIC.MH_CIGAM_64 || magic === MACHO_MAGIC.MH_CIGAM) {
      // File is little-endian (standard on macOS arm64/x86_64)
      cputype = buf.readUInt32LE(4);
    } else if (magic === MACHO_MAGIC.MH_MAGIC_64 || magic === MACHO_MAGIC.MH_MAGIC) {
      // File is big-endian
      cputype = buf.readUInt32BE(4);
    } else if (magic === MACHO_MAGIC.FAT_MAGIC || magic === MACHO_MAGIC.FAT_CIGAM) {
      return 'universal';
    } else {
      return null;
    }

    if (cputype === CPU_TYPE_ARM64) return 'arm64';
    if (cputype === CPU_TYPE_X86_64) return 'x86_64';
    return null;
  } catch {
    return null;
  }
}

export function parseManifest(content: string): Manifest | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'presets' in parsed &&
      Array.isArray((parsed as Manifest).presets)
    ) {
      return parsed as Manifest;
    }
    return null;
  } catch {
    return null;
  }
}

export function getUniqueCategories(presets: ManifestPreset[]): string[] {
  return [...new Set(presets.map((p: ManifestPreset) => p.category))].sort();
}

/** True when the first bytes are an MZ/PE executable header. */
export function isPEBinary(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(2);
    fs.readSync(fd, buf, 0, 2, 0);
    fs.closeSync(fd);
    return buf[0] === 0x4d && buf[1] === 0x5a; // 'MZ'
  } catch {
    return false;
  }
}

/**
 * Read the PE COFF machine field. Returns 'x64', 'arm64', or null when the
 * file is not a well-formed PE image.
 */
export function getPEMachine(filePath: string): string | null {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const lfanewBuf = Buffer.alloc(4);
      fs.readSync(fd, lfanewBuf, 0, 4, 0x3c);
      const peOffset = lfanewBuf.readUInt32LE(0);
      const header = Buffer.alloc(6);
      fs.readSync(fd, header, 0, 6, peOffset);
      if (header.readUInt32LE(0) !== 0x00004550) return null; // 'PE\0\0'
      const machine = header.readUInt16LE(4);
      if (machine === PE_MACHINE_AMD64) return 'x64';
      if (machine === PE_MACHINE_ARM64) return 'arm64';
      return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function getCurrentArch(): string {
  const arch = os.arch();
  return arch === 'arm64' ? 'arm64' : 'x86_64';
}

function getOtherArch(): string {
  return getCurrentArch() === 'arm64' ? 'x86_64' : 'arm64';
}

function formatSize(bytes: number): string {
  if (bytes >= 1_000_000) {
    return `${(bytes / 1_000_000).toFixed(1)} MB`;
  }
  if (bytes >= 1_000) {
    return `${(bytes / 1_000).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

// ---------------------------------------------------------------------------
// Check Functions (exported for testing)
// ---------------------------------------------------------------------------

export function checkPresets(): CheckResult[] {
  const results: CheckResult[] = [];
  const presetsDir = path.join(RESOURCES_DIR, 'synth-presets');
  const surgeDir = path.join(presetsDir, 'SurgeXT');

  // Check PRESET_VERSION
  const versionFile = path.join(presetsDir, 'PRESET_VERSION');
  if (!fs.existsSync(versionFile)) {
    results.push({ status: 'FAIL', message: 'PRESET_VERSION file missing' });
  } else {
    const version = fs.readFileSync(versionFile, 'utf-8').trim();
    if (isValidSemver(version)) {
      results.push({ status: 'PASS', message: `PRESET_VERSION valid semver: ${version}` });
    } else {
      results.push({ status: 'FAIL', message: `PRESET_VERSION invalid semver: "${version}"` });
    }
  }

  // Check manifest.json
  const manifestPath = path.join(surgeDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    results.push({ status: 'FAIL', message: 'SurgeXT/manifest.json missing' });
    return results;
  }

  const manifestContent = fs.readFileSync(manifestPath, 'utf-8');
  const manifest = parseManifest(manifestContent);
  if (!manifest) {
    results.push({ status: 'FAIL', message: 'SurgeXT/manifest.json is not valid JSON or missing presets array' });
    return results;
  }

  if (manifest.presets.length === 0) {
    results.push({ status: 'FAIL', message: 'SurgeXT/manifest.json has 0 presets' });
    return results;
  }

  const categories = getUniqueCategories(manifest.presets);
  results.push({
    status: 'PASS',
    message: `manifest.json: ${categories.length} categories, ${manifest.presets.length} presets`,
  });

  // Check category files
  const missingFiles: string[] = [];
  const invalidFiles: string[] = [];

  for (const cat of categories) {
    const catFile = path.join(surgeDir, `${cat}.json`);
    if (!fs.existsSync(catFile)) {
      missingFiles.push(cat);
      continue;
    }
    try {
      const catContent = fs.readFileSync(catFile, 'utf-8');
      const parsed: unknown = JSON.parse(catContent);
      // Category files are objects keyed by preset name (e.g. { "Preset_1": {...}, ... })
      if (typeof parsed !== 'object' || parsed === null || Object.keys(parsed).length === 0) {
        invalidFiles.push(cat);
      }
    } catch {
      invalidFiles.push(cat);
    }
  }

  if (missingFiles.length > 0) {
    results.push({ status: 'FAIL', message: `Missing category files: ${missingFiles.join(', ')}` });
  }
  if (invalidFiles.length > 0) {
    results.push({ status: 'FAIL', message: `Invalid category files: ${invalidFiles.join(', ')}` });
  }
  if (missingFiles.length === 0 && invalidFiles.length === 0) {
    results.push({ status: 'PASS', message: `Category files: All ${categories.length} present and valid` });
  }

  return results;
}

export function checkBinary(
  label: string,
  baseDir: string,
  binaryName: string,
  strictArch: boolean,
  minSize: number = MIN_BINARY_SIZE,
): CheckResult[] {
  const results: CheckResult[] = [];

  // Windows build host: one platform-qualified dir, PE-format validation.
  // (Cross-OS packaging isn't supported — each OS verifies its own binaries.)
  if (process.platform === 'win32') {
    const exeName = `${binaryName}.exe`;
    const binaryPath = path.join(baseDir, WIN_ARCH_DIR, exeName);
    if (!fs.existsSync(binaryPath)) {
      results.push({ status: 'FAIL', message: `${label}: ${WIN_ARCH_DIR}/${exeName} not found` });
      return results;
    }
    const stat = fs.statSync(binaryPath);
    if (!isPEBinary(binaryPath)) {
      results.push({ status: 'FAIL', message: `${label}: ${WIN_ARCH_DIR} binary is not a valid PE executable` });
      return results;
    }
    if (stat.size < minSize) {
      results.push({
        status: 'FAIL',
        message: `${label}: ${WIN_ARCH_DIR} binary too small (${formatSize(stat.size)}, expected >= ${formatSize(minSize)})`,
      });
      return results;
    }
    const machine = getPEMachine(binaryPath);
    if (machine !== 'x64') {
      results.push({
        status: 'FAIL',
        message: `${label}: ${WIN_ARCH_DIR} binary has WRONG machine type (actual: ${machine ?? 'unknown'})`,
      });
      return results;
    }
    results.push({
      status: 'PASS',
      message: `${label}: ${WIN_ARCH_DIR} binary: ${formatSize(stat.size)}, valid PE, machine: x64`,
    });
    return results;
  }

  const currentArch = getCurrentArch();
  const otherArch = getOtherArch();

  // Helper to validate a single arch-specific binary
  function checkArchBinary(archName: string, required: boolean): void {
    const binaryPath = path.join(baseDir, archName, binaryName);
    if (!fs.existsSync(binaryPath)) {
      results.push({
        status: required ? 'FAIL' : (strictArch ? 'FAIL' : 'WARN'),
        message: `${label}: ${archName} binary not found${!required && !strictArch ? ' (non-fatal in default mode)' : ''}`,
      });
      return;
    }

    const stat = fs.statSync(binaryPath);
    const isExec = (stat.mode & 0o111) !== 0;
    const isMachO = isMachOBinary(binaryPath);
    const sizeOk = stat.size >= minSize;

    if (!isExec) {
      results.push({ status: 'FAIL', message: `${label}: ${archName} binary is not executable` });
      return;
    }
    if (!isMachO) {
      const failOrWarn: CheckStatus = required || strictArch ? 'FAIL' : 'WARN';
      results.push({ status: failOrWarn, message: `${label}: ${archName} binary is not a valid Mach-O file` });
      return;
    }
    if (!sizeOk) {
      const failOrWarn: CheckStatus = required || strictArch ? 'FAIL' : 'WARN';
      results.push({
        status: failOrWarn,
        message: `${label}: ${archName} binary too small (${formatSize(stat.size)}, expected >= ${formatSize(minSize)})`,
      });
      return;
    }

    // Verify the binary's actual architecture matches the directory name
    const actualArch = getMachOArch(binaryPath);
    if (actualArch && actualArch !== 'universal' && actualArch !== archName) {
      results.push({
        status: 'FAIL',
        message: `${label}: ${archName} binary has WRONG architecture (actual: ${actualArch}). ` +
          `This causes "Bad CPU type" errors on ${archName} machines.`,
      });
      return;
    }

    const archSuffix = actualArch ? `, arch: ${actualArch}` : '';
    results.push({
      status: 'PASS',
      message: `${label}: ${archName} binary: ${formatSize(stat.size)}, valid Mach-O${archSuffix}`,
    });
  }

  // Check current architecture (always required)
  checkArchBinary(currentArch, true);

  // Check other architecture (required only in strict mode)
  checkArchBinary(otherArch, false);

  return results;
}

/**
 * S-481: which sas-core build a binary is, from the marker compiled into it (the bytes `tools/build-production.sh`
 * itself greps for). Null when it names neither or both.
 */
export function coreBinaryBuild(binaryPath: string): 'production' | 'lab' | null {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(binaryPath);
  } catch {
    return null;
  }
  const prod = bytes.includes(CORE_PRODUCTION_MARKER);
  const lab = bytes.includes(CORE_LAB_MARKER);
  if (prod === lab) return null;
  return prod ? 'production' : 'lab';
}

/** The production buildId shape (tools/build-production.sh `<12-hex commit>-<UTC stamp>`), as engine-identity.ts. */
export const CORE_PRODUCTION_BUILD_ID = /^[0-9a-f]{12}-\d{8}T\d{6}Z$/;

/** The env word that lets a staged engine core pass the dev check (doc 08 §5); the DMG gate itself is rust-release-contract.js (the old engine-core-ship-gate.js was deleted in P2). */
export const SHIP_ENGINE_CORE_ENV = 'SAS_SHIP_ENGINE_CORE';

/**
 * Every file named sas-core / sas-core.exe under `dir` (all arch dirs and the legacy root), and every symlink under
 * it (S-481 N9: a link would ship whatever it points to, e.g. a lab target; it is never marker-checked, so it FAILs).
 */
function findCoreBinaries(dir: string): { binaries: string[]; links: string[] } {
  const binaries: string[] = [];
  const links: string[] = [];
  const walk = (d: string, depth: number): void => {
    if (depth > 4) return;
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isSymbolicLink()) links.push(p);
      else if (entry.isDirectory()) walk(p, depth + 1);
      else if (entry.isFile() && (entry.name === 'sas-core' || entry.name === 'sas-core.exe')) binaries.push(p);
    }
  };
  walk(dir, 0);
  return { binaries: binaries.sort(), links: links.sort() };
}

/**
 * S-481 (doc 12 §1.2, K7; red team S4): the engine core under resources/sas-core/.
 *
 * - Not staged: a WARN (optional until G3).
 * - Staged: it would ship in the DMG (extraResources `**\/*`), so it FAILs unless `SAS_SHIP_ENGINE_CORE=1` says
 *   Steve gave the word (doc 08 §5: never before G3).
 * - Every `sas-core` file in the folder (every arch, the legacy root) must be a PRODUCTION build (a lab core in
 *   resources would ship, and a packaged app refuses it anyway), with a `<binary>.build-id` beside it whose id has
 *   the production shape AND is compiled into that binary (a stale id file beside another build FAILs).
 * - The host-arch binary must be a valid binary (`checkBinary`). The other arch is never required: Intel is retired,
 *   so VERIFY_STRICT_ARCH does not apply to the core (NIT 10).
 * - The plugin-host child (`sas-host-child`, the C2 swap; the trial path T0): {@link checkHostChild}.
 */
export function checkEngineCore(
  strictArch: boolean,
  resourcesDir: string = RESOURCES_DIR,
  env: NodeJS.ProcessEnv = process.env
): CheckResult[] {
  void strictArch; // the core is arm64-only (Intel retired): never the strict two-arch rule
  const results: CheckResult[] = [];
  const coreDir = path.join(resourcesDir, 'sas-core');
  if (!fs.existsSync(coreDir)) {
    results.push({
      status: 'WARN',
      message: "Engine core: resources/sas-core/ not staged (optional; staged only on Steve's word, doc 08 §5)",
    });
    return results;
  }

  if (env[SHIP_ENGINE_CORE_ENV] === '1') {
    results.push({ status: 'PASS', message: `Engine core: staged, and ${SHIP_ENGINE_CORE_ENV}=1 lets it ship` });
  } else {
    results.push({
      status: 'FAIL',
      message: `Engine core: resources/sas-core/ is staged and would ship; set ${SHIP_ENGINE_CORE_ENV}=1 only on Steve's word (doc 08 §5: never before G3)`,
    });
  }

  results.push(...checkBinary('Engine core', coreDir, 'sas-core', false));

  const { binaries, links } = findCoreBinaries(coreDir);
  for (const link of links) {
    results.push({
      status: 'FAIL',
      message: `Engine core: ${path.relative(coreDir, link)} is a symlink (stage a real production file; a link ships whatever it points to)`,
    });
  }
  for (const binary of binaries) {
    const rel = path.relative(coreDir, binary);
    const build = coreBinaryBuild(binary);
    if (build === 'production') {
      results.push({ status: 'PASS', message: `Engine core: ${rel} is a production build` });
    } else if (build === 'lab') {
      results.push({ status: 'FAIL', message: `Engine core: ${rel} is a LAB build (only a production core ships, doc 12 K7)` });
    } else {
      results.push({ status: 'FAIL', message: `Engine core: ${rel} names no sas-guard build marker` });
    }
    const idFile = `${binary}.build-id`;
    if (!fs.existsSync(idFile)) {
      results.push({ status: 'FAIL', message: `Engine core: ${rel}.build-id missing (tools/build-production.sh writes it)` });
      continue;
    }
    const id = fs.readFileSync(idFile, 'utf-8').trim();
    if (!CORE_PRODUCTION_BUILD_ID.test(id)) {
      results.push({ status: 'FAIL', message: `Engine core: ${rel}.build-id "${id}" is not a production build id` });
    } else if (!fs.readFileSync(binary).includes(id)) {
      results.push({ status: 'FAIL', message: `Engine core: ${rel} does not contain its build id ${id} (a stale .build-id?)` });
    } else {
      results.push({ status: 'PASS', message: `Engine core: ${rel} build id ${id}` });
    }
  }

  const archDir = process.platform === 'win32' ? WIN_ARCH_DIR : process.arch === 'arm64' ? 'arm64' : 'x86_64';
  results.push(...checkHostChild(path.join(coreDir, archDir), archDir));
  return results;
}

/** The shipped plugin-host child's name (sas-host-child, the C2 swap; it replaced the old `sas-plugin-host`). */
export const HOST_CHILD_NAME = 'sas-host-child';
/**
 * Its editor dylib, which must sit beside it (the shipped child resolves it there, never a build path), by the child's
 * own output name, newest first (#583): `libsummoner_editor.dylib`, or `libsas_hc_editor.dylib` from a pinned child that
 * predates the rename. Exactly one is staged.
 */
export const HOST_CHILD_EDITOR_DYLIBS = ['libsummoner_editor.dylib', 'libsas_hc_editor.dylib'] as const;
export const HOST_CHILD_EDITOR_DYLIB = HOST_CHILD_EDITOR_DYLIBS[0];

/**
 * T0 (the trial path): the plugin-host child beside the core.
 *
 * - Absent: a WARN (the core then runs without plugin hosting; the app passes `--plugin-host` only when it is staged).
 * - Present: it must have its editor dylib beside it, and it must be the SHIPPED build: no `<real home>/sas-lab` path
 *   compiled in (a lab child carries its lab root, `SAS_HOST_LAB_ROOT`; `tools/build-shipped.sh` checks the same).
 * - The old child's name `sas-plugin-host` staged there is a FAIL: nothing launches it any more.
 */
export function checkHostChild(
  archPath: string,
  archDir: string,
  labRoot: string = path.join(os.homedir(), 'sas-lab'),
  platform: NodeJS.Platform = process.platform
): CheckResult[] {
  const results: CheckResult[] = [];
  const exe = process.platform === 'win32' ? '.exe' : '';
  const child = path.join(archPath, `${HOST_CHILD_NAME}${exe}`);
  if (fs.existsSync(path.join(archPath, `sas-plugin-host${exe}`))) {
    results.push({ status: 'FAIL', message: `Engine core: the retired child sas-plugin-host is staged (${archDir}); stage ${HOST_CHILD_NAME}` });
  }
  if (!fs.existsSync(child)) {
    results.push({ status: 'WARN', message: `Engine core: plugin host child ${HOST_CHILD_NAME} not staged (${archDir}); the core runs without plugin hosting` });
    return results;
  }
  const bytes = fs.readFileSync(child);
  if (bytes.includes(labRoot)) {
    results.push({ status: 'FAIL', message: `Engine core: ${HOST_CHILD_NAME} names the lab path ${labRoot} (a lab build; stage the shipped one, tools/build-shipped.sh)` });
  } else {
    results.push({ status: 'PASS', message: `Engine core: plugin host child ${HOST_CHILD_NAME} present, no lab path in it (${archDir})` });
  }
  if (platform !== 'darwin') {
    // The editor dylib is macOS's (core-plugin-host-path.ts); the Linux child has its editor in-process.
  } else {
    const editors = HOST_CHILD_EDITOR_DYLIBS.filter((name) => fs.existsSync(path.join(archPath, name)));
    if (editors.length === 0) {
      results.push({ status: 'FAIL', message: `Engine core: ${HOST_CHILD_EDITOR_DYLIBS.join(' or ')} is not beside ${HOST_CHILD_NAME} (${archDir}); the child loads it from there` });
    } else if (editors.length > 1) {
      results.push({ status: 'FAIL', message: `Engine core: both ${editors.join(' and ')} are beside ${HOST_CHILD_NAME} (${archDir}); stage exactly one editor dylib` });
    } else {
      results.push({ status: 'PASS', message: `Engine core: ${editors[0]} beside the child (${archDir})` });
    }
  }
  return results;
}

// File-IO tools live under resources/audio-tool/ — see checkAudioTool below.

/**
 * Pure decision-helper for the preset-version-bump check. Given the booleans
 * derived from a `git diff <ref>...HEAD` run, returns the appropriate
 * CheckResult. Split from the git-running wrapper so the policy is unit
 * testable without spawning git.
 */
export function classifyPresetVersionBump(args: {
  presetsChanged: boolean;
  versionChanged: boolean;
}): CheckResult {
  const { presetsChanged, versionChanged } = args;
  if (!presetsChanged) {
    return {
      status: 'PASS',
      message: 'Preset content unchanged since previous release; no PRESET_VERSION bump needed',
    };
  }
  if (versionChanged) {
    return {
      status: 'PASS',
      message: 'Preset content changed and PRESET_VERSION was bumped',
    };
  }
  return {
    status: 'FAIL',
    message:
      'Preset content under resources/synth-presets/SurgeXT/ changed but PRESET_VERSION was NOT bumped — ' +
      'users will keep stale presets after upgrade. Bump resources/synth-presets/PRESET_VERSION.',
  };
}

/**
 * Check whether PRESET_VERSION was bumped to match preset content changes
 * since the given git ref. Use at release time (e.g. against the previous
 * release tag) to prevent shipping stale presets to users.
 *
 * Returns an array of CheckResult so callers can integrate with the standard
 * pass/fail/warn aggregation used elsewhere in this file.
 */
export function checkPresetVersionBumpSinceRef(ref: string): CheckResult[] {
  // By content, with the bundle found by its PRESET_VERSION file (not its folder name), so a rename of the
  // resource folder reads as unchanged and a content change still needs a bump.
  type PresetChanges = { presetsChanged: boolean; versionChanged: boolean };
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const bundles: { presetChangesSince: (ref: string, cwd: string) => PresetChanges } = require('./preset-bundle-ref');
  let changes: PresetChanges;
  try {
    changes = bundles.presetChangesSince(ref, PROJECT_ROOT);
  } catch (err) {
    return [{
      status: 'WARN',
      message: `PRESET_VERSION bump check skipped — preset comparison against "${ref}" failed: ${(err as Error).message}`,
    }];
  }

  const decision = classifyPresetVersionBump(changes);
  return [decision];
}

export function checkExtraResources(platform = process.platform, appRoot = PROJECT_ROOT): CheckResult[] {
  const results: CheckResult[] = [];
  const pkgPath = path.join(appRoot, 'package.json');

  if (!fs.existsSync(pkgPath)) {
    results.push({ status: 'FAIL', message: 'package.json not found' });
    return results;
  }

  const pkg: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  if (typeof pkg !== 'object' || pkg === null) {
    results.push({ status: 'FAIL', message: 'package.json is not a valid object' });
    return results;
  }

  const build = (pkg as Record<string, unknown>).build as Record<string, unknown> | undefined;
  const platformKeys: Partial<Record<NodeJS.Platform, string>> = { win32: 'win', darwin: 'mac', linux: 'linux' };
  const key = platformKeys[platform];
  const platformBuild = (key ? build?.[key] : undefined) as Record<string, unknown> | undefined;
  const commonResources = build?.extraResources;
  const platformResources = platformBuild?.extraResources;
  const extraResources: ExtraResourceEntry[] = [
    ...(Array.isArray(commonResources) ? commonResources : []),
    ...(Array.isArray(platformResources) ? platformResources : []),
  ];

  if (!Array.isArray(commonResources) && !Array.isArray(platformResources)) {
    results.push({ status: 'WARN', message: 'No build.extraResources found in package.json' });
    return results;
  }

  for (const entry of extraResources) {
    const fromPath = path.join(appRoot, entry.from);
    if (fs.existsSync(fromPath)) {
      results.push({ status: 'PASS', message: `extraResources "${entry.from}" → exists` });
    } else if (OPTIONAL_EXTRA_RESOURCES.includes(entry.from)) {
      results.push({ status: 'WARN', message: `extraResources "${entry.from}" → not staged (optional)` });
    } else {
      results.push({ status: 'FAIL', message: `extraResources "${entry.from}" → MISSING` });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

interface RunResult {
  passed: number;
  failed: number;
  warnings: number;
  total: number;
  success: boolean;
}

interface StemModelPin {
  model: string;
  file: string;
  sha256: string;
  bytes: number;
}

/** The weights every platform ships (scripts/stem-splitter-weights.json; D-871, D-884). */
export function stemModelPin(pinFile: string = path.join(__dirname, 'stem-splitter-weights.json')): StemModelPin {
  return JSON.parse(fs.readFileSync(pinFile, 'utf-8')) as StemModelPin;
}

/**
 * Verify the staged sas-stem-splitter binary + ggml model weights.
 *
 * Post-Python-port: a single statically-linked C++ binary (~1–5 MB) per arch that calls into demucs.cpp for
 * inference. Every platform runs htdemucs (D-871 Linux and Windows, D-884 macOS): one arch-agnostic ggml file at
 * resources/stem-splitter/models/htdemucs/, whose size and SHA-256 must be the pinned ones.
 */
export function checkStemSplitter(
  strictArch: boolean,
  resourcesDir: string = RESOURCES_DIR,
  pin: StemModelPin = stemModelPin()
): CheckResult[] {
  const results: CheckResult[] = [];
  const splitterDir = path.join(resourcesDir, 'stem-splitter');

  if (!fs.existsSync(splitterDir)) {
    results.push({
      status: 'WARN',
      message: 'Stem Splitter: resources/stem-splitter/ directory missing (run `npm run build:native:stem-splitter`)',
    });
    return results;
  }

  // Statically-linked C++ binary (~1–5 MB). Sanity-floor at 100 KB to catch
  // obvious build failures without flagging a small stripped binary.
  const MIN_SPLITTER_SIZE = 100 * 1024;
  results.push(...checkBinary('Stem Splitter', splitterDir, 'sas-stem-splitter', strictArch, MIN_SPLITTER_SIZE));

  const rel = `models/${pin.model}/${pin.file}`;
  const file = path.join(splitterDir, 'models', pin.model, pin.file);
  if (!fs.existsSync(file)) {
    results.push({
      status: 'WARN',
      message:
        `Stem Splitter: ${rel} missing — fetch via ` +
        `\`cd sas-stem-splitter && ./scripts/fetch_weights.sh ${pin.model}\`, then ` +
        '`npm run build:native:stem-splitter` to stage into resources/.',
    });
    return results;
  }
  const size = fs.statSync(file).size;
  const got = size === pin.bytes ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
  results.push(
    got === pin.sha256
      ? { status: 'PASS', message: `Stem Splitter: ${rel} matches the pinned SHA-256 (${formatSize(size)})` }
      : {
          status: 'FAIL',
          message:
            `Stem Splitter: ${rel} is not the pinned ${pin.model} weights (${size} bytes${got ? `, sha256 ${got}` : ''}; ` +
            `expected ${pin.bytes} bytes, sha256 ${pin.sha256}); re-fetch with fetch_weights.sh ${pin.model} and restage`,
        }
  );
  return results;
}

/**
 * Verify the staged sas-audio-tool binary. A single Rust binary built from
 * ../sas-native-tools (T4) — no _internal/ framework directory, so a simple
 * Mach-O + size + arch check is sufficient.
 */
export function checkAudioTool(strictArch: boolean): CheckResult[] {
  const results: CheckResult[] = [];
  const toolDir = path.join(RESOURCES_DIR, 'audio-tool');

  if (!fs.existsSync(toolDir)) {
    results.push({
      status: 'WARN',
      message: 'Audio Tool: resources/audio-tool/ directory missing (run `npm run build:native:tool`)',
    });
    return results;
  }

  // sas-audio-tool links only the system C library (no Python framework);
  // the Rust release build is ~2 MB — sanity-floor at 100 KB to still catch
  // obvious build failures.
  const MIN_TOOL_SIZE = 100 * 1024;
  results.push(...checkBinary('Audio Tool', toolDir, 'sas-audio-tool', strictArch, MIN_TOOL_SIZE));
  return results;
}

interface FfmpegPin {
  archDir: string;
  binary: string;
  binarySha256: string;
}

/** The scripts/ffmpeg-pins.json entry for this machine (darwin-arm64, linux-x64, win32-x64), or null. */
export function ffmpegPinFor(platform: string, arch: string, pinsFile: string = path.join(__dirname, 'ffmpeg-pins.json')): FfmpegPin | null {
  const pins = JSON.parse(fs.readFileSync(pinsFile, 'utf-8')) as { platforms?: Record<string, FfmpegPin> };
  return pins.platforms?.[`${platform}-${arch}`] ?? null;
}

/**
 * Verify the staged ffmpeg (D-868: process_audio's compress op). Beyond the format/arch/size checks, the bytes must be
 * the pinned build's (scripts/ffmpeg-pins.json): a stale or hand-copied ffmpeg fails.
 */
export function checkFfmpeg(strictArch: boolean, resourcesDir: string = RESOURCES_DIR, pin: FfmpegPin | null = ffmpegPinFor(process.platform, process.arch)): CheckResult[] {
  const dir = path.join(resourcesDir, 'ffmpeg');
  if (!fs.existsSync(dir)) {
    return [{ status: 'WARN', message: 'ffmpeg: resources/ffmpeg/ directory missing (run `node scripts/stage-ffmpeg.js`)' }];
  }
  const results = checkBinary('ffmpeg', dir, 'ffmpeg', strictArch, 10 * 1024 * 1024);
  if (!pin) {
    results.push({ status: 'WARN', message: `ffmpeg: no pinned build for ${process.platform}-${process.arch}` });
    return results;
  }
  const file = path.join(dir, pin.archDir, pin.binary);
  if (fs.existsSync(file)) {
    const got = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    results.push(
      got === pin.binarySha256
        ? { status: 'PASS', message: `ffmpeg: ${pin.archDir}/${pin.binary} matches the pinned SHA-256` }
        : { status: 'FAIL', message: `ffmpeg: ${pin.archDir}/${pin.binary} is not the pinned build (sha256 ${got}); restage with node scripts/stage-ffmpeg.js` }
    );
  }
  return results;
}

// ---------------------------------------------------------------------------
// #579 (D-872): the macOS minimum the app declares, and the natives it ships
// ---------------------------------------------------------------------------

const LC_VERSION_MIN_MACOSX = 0x24;
const LC_BUILD_VERSION = 0x32;
const PLATFORM_MACOS = 1;

/** A Mach-O `xxxx.yy.zz` version word as "major.minor" (".patch" only when not 0). */
function machOVersion(v: number): string {
  const major = v >>> 16;
  const minor = (v >>> 8) & 0xff;
  const patch = v & 0xff;
  return patch === 0 ? `${major}.${minor}` : `${major}.${minor}.${patch}`;
}

/** The macOS minimum (minos) of one thin little-endian 64-bit Mach-O image at `base` in `buf`, or null. */
function thinMinOs(buf: Buffer, base: number): string | null {
  if (buf.length < base + 32 || buf.readUInt32BE(base) !== MACHO_MAGIC.MH_CIGAM_64) return null;
  const ncmds = buf.readUInt32LE(base + 16);
  let at = base + 32;
  for (let i = 0; i < ncmds && at + 16 <= buf.length; i++) {
    const cmd = buf.readUInt32LE(at);
    const size = buf.readUInt32LE(at + 4);
    if (cmd === LC_BUILD_VERSION && buf.readUInt32LE(at + 8) === PLATFORM_MACOS) return machOVersion(buf.readUInt32LE(at + 12));
    if (cmd === LC_VERSION_MIN_MACOSX) return machOVersion(buf.readUInt32LE(at + 8));
    if (size < 8) return null;
    at += size;
  }
  return null;
}

/**
 * The macOS minimum a Mach-O binary was built for (its LC_BUILD_VERSION / LC_VERSION_MIN_MACOSX, what `vtool
 * -show-build` prints as minos), or null when it names none or is not a Mach-O. A universal binary answers for its
 * arm64 slice (the release is arm64-only).
 */
export function getMachOMinOs(filePath: string): string | null {
  try {
    const head = Buffer.alloc(8);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, head, 0, 8, 0);
      const magic = head.readUInt32BE(0);
      // The load commands sit right after the header; 64 KiB covers them for any binary we stage.
      const read = (offset: number): Buffer => {
        const buf = Buffer.alloc(64 * 1024);
        const n = fs.readSync(fd, buf, 0, buf.length, offset);
        return buf.subarray(0, n);
      };
      if (magic === MACHO_MAGIC.MH_CIGAM_64) return thinMinOs(read(0), 0);
      if (magic === MACHO_MAGIC.FAT_MAGIC) {
        const fat = read(0);
        const n = fat.readUInt32BE(4);
        for (let i = 0; i < n && 8 + i * 20 + 20 <= fat.length; i++) {
          const e = 8 + i * 20;
          if (fat.readUInt32BE(e) === CPU_TYPE_ARM64) return thinMinOs(read(fat.readUInt32BE(e + 8)), 0);
        }
      }
      return null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** -1, 0 or 1 as dotted version `a` is older than, equal to or newer than `b` ("13" == "13.0"). */
export function compareMacOsVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number(x) || 0);
  const pb = b.split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The resources folders whose Mach-O files ship (each one's binaries must start on the declared macOS). */
export const MAC_NATIVE_TREES = ['sas-core', 'audio-tool', 'stem-splitter', 'ffmpeg', 'release-smoke'];

function machOFilesUnder(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...machOFilesUnder(p));
    else if (entry.isFile() && isMachOBinary(p)) out.push(p);
  }
  return out;
}

/** package.json `build.mac.minimumSystemVersion`, or null when it declares none. */
export function declaredMacMinimum(packageJsonPath: string = path.join(PROJECT_ROOT, 'package.json')): string | null {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8')) as { build?: { mac?: { minimumSystemVersion?: unknown } } };
  const v = pkg.build?.mac?.minimumSystemVersion;
  return typeof v === 'string' && /^\d+(\.\d+){0,2}$/.test(v) ? v : null;
}

/** The installed Electron's own LSMinimumSystemVersion, or null when its app bundle is not downloaded. */
export function electronMacMinimum(projectRoot: string = PROJECT_ROOT): string | null {
  const plist = path.join(projectRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'Info.plist');
  if (!fs.existsSync(plist)) return null;
  const m = /<key>LSMinimumSystemVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(fs.readFileSync(plist, 'utf-8'));
  return m ? m[1].trim() : null;
}

/**
 * #579 (D-872): below the app's macOS minimum, macOS itself refuses to open it (its own dialog names the version);
 * the app cannot say more, because none of its code runs. So the minimum must be TRUE:
 *   - declared explicitly (package.json build.mac.minimumSystemVersion: electron-builder writes it into Info.plist);
 *   - not below Electron's own (a lower one lets macOS start an Electron that cannot run there);
 *   - not below any staged native's minos (a native needing a newer macOS would fail at its first spawn, deep in the
 *     app, with a loader error instead of macOS's dialog).
 */
export function checkMacMinimum(
  resourcesDir: string = RESOURCES_DIR,
  declared: string | null = declaredMacMinimum(),
  electron: string | null = electronMacMinimum(),
  platform: NodeJS.Platform = process.platform
): CheckResult[] {
  if (platform !== 'darwin') return [];
  if (!declared) {
    return [{ status: 'FAIL', message: 'macOS minimum: package.json build.mac.minimumSystemVersion is not set (the app\'s minimum must be declared, #579)' }];
  }
  const results: CheckResult[] = [];
  if (electron === null) {
    results.push({ status: 'WARN', message: `macOS minimum: Electron's app bundle is not downloaded; its own minimum is unchecked against the declared ${declared}` });
  } else if (compareMacOsVersions(declared, electron) < 0) {
    results.push({ status: 'FAIL', message: `macOS minimum: the declared ${declared} is below Electron's own ${electron}; macOS would open the app where Electron cannot run. Raise build.mac.minimumSystemVersion to ${electron}` });
  } else {
    results.push({ status: 'PASS', message: `macOS minimum: declared ${declared} (Electron's own: ${electron})` });
  }
  for (const tree of MAC_NATIVE_TREES) {
    for (const file of machOFilesUnder(path.join(resourcesDir, tree))) {
      const rel = path.relative(resourcesDir, file);
      const minos = getMachOMinOs(file);
      if (minos === null) {
        results.push({ status: 'WARN', message: `macOS minimum: ${rel} names no macOS minimum (unchecked)` });
      } else if (compareMacOsVersions(minos, declared) > 0) {
        results.push({ status: 'FAIL', message: `macOS minimum: ${rel} needs macOS ${minos}, newer than the app's declared ${declared}; on macOS ${declared} it would fail to start. Rebuild it for ${declared} (MACOSX_DEPLOYMENT_TARGET) or raise build.mac.minimumSystemVersion` });
      } else {
        results.push({ status: 'PASS', message: `macOS minimum: ${rel} needs macOS ${minos} (≤ ${declared})` });
      }
    }
  }
  return results;
}

/** Packaging uses the strict release contract even while development checks retain their trial diagnostics. */
export function checkRustReleaseContract(platform = process.platform, arch = process.arch): CheckResult[] {
  try {
    if (platform === 'win32') {
      if (arch !== 'x64') throw new Error('The Windows package is x64 only');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const windows: { assertWindowsStage: (options: { appRoot: string }) => string[] } = require('./stage-windows-payload');
      windows.assertWindowsStage({ appRoot: PROJECT_ROOT });
      return [{ status: 'PASS', message: 'Required Windows payload verified' }];
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { privateReleaseStep }: { privateReleaseStep: (name: string) => unknown } = require('./private-release-step');
    const contract = privateReleaseStep('rust-release-contract') as { assertReleaseResources: (root: string) => void } | null;
    if (!contract) return [{ status: 'WARN', message: 'Release checks skipped: they are not part of the public source' }];
    contract.assertReleaseResources(PROJECT_ROOT);
    return [{ status: 'PASS', message: 'Required Rust resources and cutover evidence verified' }];
  } catch (error) {
    return [{ status: 'FAIL', message: error instanceof Error ? error.message : String(error) }];
  }
}

export function runAllChecks(strictArch: boolean): RunResult {
  const sections: Array<{ name: string; results: CheckResult[] }> = [
    { name: 'Synth Presets', results: checkPresets() },
    { name: 'Rust Release Contract', results: checkRustReleaseContract() },
    { name: 'Audio Tool', results: checkAudioTool(strictArch) },
    { name: 'Stem Splitter', results: checkStemSplitter(strictArch) },
    { name: 'ffmpeg', results: checkFfmpeg(strictArch) },
    { name: 'macOS Minimum', results: checkMacMinimum() },
    { name: 'Extra Resources Config', results: checkExtraResources() },
  ];

  let passed = 0;
  let failed = 0;
  let warnings = 0;

  for (const section of sections) {
    console.log(`\n-- ${section.name} --`);
    for (const result of section.results) {
      const tag =
        result.status === 'PASS' ? '\x1b[32m[PASS]\x1b[0m' :
        result.status === 'FAIL' ? '\x1b[31m[FAIL]\x1b[0m' :
        '\x1b[33m[WARN]\x1b[0m';
      console.log(`  ${tag} ${result.message}`);

      if (result.status === 'PASS') passed++;
      else if (result.status === 'FAIL') failed++;
      else warnings++;
    }
  }

  const total = passed + failed + warnings;
  console.log(`\nResults: ${passed}/${total} passed, ${failed} failed, ${warnings} warnings`);

  if (failed > 0) {
    console.log('\x1b[31mResource verification FAILED.\x1b[0m');
  } else {
    console.log('\x1b[32mResource verification PASSED.\x1b[0m');
  }

  return { passed, failed, warnings, total, success: failed === 0 };
}

// Only run when executed directly
if (require.main === module) {
  const strictArch = process.env.VERIFY_STRICT_ARCH === 'true';
  if (strictArch) {
    console.log('Running in STRICT mode (both architectures required)');
  }
  const result = runAllChecks(strictArch);
  process.exit(result.success ? 0 : 1);
}
