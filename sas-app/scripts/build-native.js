#!/usr/bin/env node

/**
 * Cross-platform entry point for building the native DSP tools
 * (sas-audio-tool, sas-stem-splitter) and staging them into resources/.
 * The audio tool is the Rust `../sas-native-tools` build on every platform
 * (scripts/build-native-tool.js); the stem splitter is still CMake.
 * The engine core is its own target (--core, below): never part of "all".
 *
 * macOS/Linux: delegates verbatim to scripts/build-native.sh (the canonical
 * mac pipeline — arch detection, legacy copy locations, weight staging).
 *
 * Windows: drives CMake directly for the stem splitter (the .sh is bash-only and
 * its output-layout assumptions are Mach-O specific) and build-native-tool.js
 * for the audio tool. Binaries land in
 *   resources/{audio-tool,stem-splitter}/win32-x64/<name>.exe
 * matching the app's `${platform}-${arch}` resource resolver.
 *
 * Usage mirrors build-native.sh:
 *   node scripts/build-native.js                  # build all (the stem splitter and the audio tool)
 *   node scripts/build-native.js --dry-run        # print what "all" (or the flags given) would build; build nothing (macOS/Linux)
 *   node scripts/build-native.js --tool           # audio tool only
 *   node scripts/build-native.js --stem-splitter  # stem splitter only
 *   node scripts/build-native.js --core           # the engine core + plugin-host child (dev tree only; never in "all")
 */

const { execSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PROJECT_DIR = path.resolve(__dirname, '..');
const PLATFORM_DIR = path.resolve(PROJECT_DIR, '..');

const args = process.argv.slice(2);

// The C++ engine is gone: its old flag is refused with the way to the engine core, on every platform.
if (args.includes('--engine')) {
  console.error('--engine: the C++ audio engine is retired. The engine core is its own target: npm run build:native:core');
  process.exit(1);
}

// T0 (the trial path, D-450): the engine core is its own target, never part of the default "build all", and it has
// one pipeline on every platform (scripts/build-native-core.js; macOS arm64 only).
if (args.includes('--core')) {
  if (args.some((a) => a !== '--core' && a !== '--dry-run')) {
    console.error('--core builds the engine core alone (with --dry-run at most); run the other targets separately');
    process.exit(1);
  }
  try {
    process.exit(require('./build-native-core').main(args));
  } catch (error) {
    console.error(`\nbuild:native:core FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (process.platform !== 'win32') {
  // Canonical mac/linux pipeline stays the single source of truth.
  const shellScript = path.join(__dirname, 'build-native.sh');
  const result = spawnSync('bash', [shellScript, ...args], {
    stdio: 'inherit',
    cwd: PROJECT_DIR,
  });
  process.exit(result.status === null ? 1 : result.status);
}

// ---------------------------------------------------------------------------
// Windows build path
// ---------------------------------------------------------------------------

const WIN_ARCH_DIR = 'win32-x64';
const BUILD_DIR = 'build-win32-x64';

const wantAll = args.length === 0;
const flags = new Set(args);
for (const flag of flags) {
  if (!['--tool', '--stem-splitter', '--help', '-h'].includes(flag)) {
    console.error(`Unknown option: ${flag} (use --help)`);
    process.exit(1);
  }
}
if (flags.has('--help') || flags.has('-h')) {
  console.log('Usage: node scripts/build-native.js [--stem-splitter] [--tool] | --core [--dry-run]');
  console.log('  No flags = build all. Pass one or more flags to be selective.');
  process.exit(0);
}

/** Run a command inheriting stdio; throws on failure. */
function run(command, cwd) {
  console.log(`> ${command}`);
  execSync(command, { stdio: 'inherit', cwd });
}

/**
 * Configure + build one CMake target and copy the produced .exe into the
 * app's resources dir. The subprojects' own POST_BUILD staging also does
 * this copy when sas-app is a sibling; the explicit copy here keeps the
 * script correct even if that staging is skipped.
 */
function buildCmakeTarget({ label, sourceDir, target, resourcesSubdir, extraConfigureArgs = '' }) {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`${label}: source directory not found at ${sourceDir}`);
  }

  console.log(`\nBuilding ${label} (${WIN_ARCH_DIR})...`);
  run(`cmake -B ${BUILD_DIR} -DCMAKE_BUILD_TYPE=Release ${extraConfigureArgs}`.trim(), sourceDir);
  run(`cmake --build ${BUILD_DIR} --config Release --target ${target} --parallel`, sourceDir);

  const builtBinary = path.join(sourceDir, BUILD_DIR, 'Release', `${target}.exe`);
  if (!fs.existsSync(builtBinary)) {
    throw new Error(`${label}: binary not found after build: ${builtBinary}`);
  }

  const destDir = path.join(PROJECT_DIR, 'resources', resourcesSubdir, WIN_ARCH_DIR);
  fs.mkdirSync(destDir, { recursive: true });
  const destBinary = path.join(destDir, `${target}.exe`);
  fs.copyFileSync(builtBinary, destBinary);
  console.log(`${label} built and copied to ${path.relative(PROJECT_DIR, destBinary)}`);
  return destBinary;
}

// D-871: Windows splits with htdemucs (one model, multi-core), as the app asks for it on every platform
// (stem-splitter-model.ts splitterModelFor); this part of the script runs on Windows only.
const STEM_MODEL = 'htdemucs';

function stageStemSplitterModels(splitterDir) {
  const weightsSrc = path.join(splitterDir, 'models', STEM_MODEL);
  if (!fs.existsSync(weightsSrc)) {
    console.log(`NOTE: No ${STEM_MODEL} weights found; stem splitting needs them at runtime.`);
    console.log('      Runtime inference requires separately approved model weights.');
    return;
  }
  const destModels = path.join(PROJECT_DIR, 'resources', 'stem-splitter', 'models', STEM_MODEL);
  fs.mkdirSync(path.dirname(destModels), { recursive: true });
  fs.cpSync(weightsSrc, destModels, { recursive: true });
  console.log(`Stem splitter weights staged to resources/stem-splitter/models/${STEM_MODEL}/`);
}

try {
  if (wantAll || flags.has('--stem-splitter')) {
    buildCmakeTarget({
      label: 'C++ stem splitter',
      sourceDir: path.join(PLATFORM_DIR, 'sas-stem-splitter'),
      target: 'sas-stem-splitter',
      resourcesSubdir: 'stem-splitter',
    });
    stageStemSplitterModels(path.join(PLATFORM_DIR, 'sas-stem-splitter'));
  }

  if (wantAll || flags.has('--tool')) {
    require('./build-native-tool').main([]);
  }

  console.log('\nNative build complete.');
} catch (error) {
  console.error(`\nNative build FAILED: ${error.message}`);
  process.exit(1);
}
