#!/usr/bin/env node
/**
 * T4 (D-830, D-868): build the audio tool the app ships from the clean-room Rust workspace `../sas-native-tools`
 * (package `sas-native-audio-tool`, bin `sas-audio-tool`) and stage it at `resources/audio-tool/<arch>/sas-audio-tool`
 * (`.exe` on Windows), the path and name every spawn site already uses (AudioToolInstallerService.getBinaryPath).
 * It replaces the CMake build of the C++ `sas-audio-tool/` tree, which stays in the repo until a later step removes it.
 *
 * One pipeline on every platform: build-native.sh (--tool), build-native.js (Windows), build-local-test.sh and
 * release.js all call this script.
 *
 *   cargo build --release --locked -p sas-native-audio-tool --bin sas-audio-tool    (cwd ../sas-native-tools)
 *   copy <target>/release/sas-audio-tool -> resources/audio-tool/<arch>/            (a fresh inode, via rename)
 *   <staged> ping  -> must answer {"type":"ping","success":true,"status":"ok"}         (else the stage is removed)
 *
 * The target dir is $CARGO_TARGET_DIR when set, else ../sas-native-tools/target (gitignored there).
 *
 * Usage: node scripts/build-native-tool.js [--dry-run]
 */

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PROJECT_DIR = path.resolve(__dirname, '..');

/** The resources/audio-tool/<dir> the app resolves for this platform/arch (audio-tool-installer.ts, linux-payload.json). */
function archDir(platform, arch) {
  if (platform === 'win32') {
    if (arch !== 'x64') throw new Error(`audio tool: no Windows stage for arch ${arch} (only win32-x64)`);
    return 'win32-x64';
  }
  if (arch === 'arm64') return 'arm64';
  if (arch === 'x64') return 'x86_64';
  throw new Error(`audio tool: no stage for ${platform}/${arch}`);
}

/**
 * Pure: the build and stage plan. Nothing is run.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ platform: string, arch: string, projectDir: string }} host
 */
function planToolBuild(env, host) {
  const workspace = path.resolve(host.projectDir, '..', 'sas-native-tools');
  const exe = host.platform === 'win32' ? 'sas-audio-tool.exe' : 'sas-audio-tool';
  const targetDir = env.CARGO_TARGET_DIR ? path.resolve(env.CARGO_TARGET_DIR) : path.join(workspace, 'target');
  const dir = archDir(host.platform, host.arch);
  // Windows: every build-machine path remapped (the home, CARGO_HOME, the workspace, the target), so the shipped
  // binary's panic locations name no home (as the core's tools/build-production.sh does). macOS/Linux: unchanged.
  const home = host.home ?? require('os').homedir();
  const remap = host.platform === 'win32'
    ? [
      `--remap-path-prefix=${home}=~`,
      `--remap-path-prefix=${env.CARGO_HOME ? path.resolve(env.CARGO_HOME) : path.join(home, '.cargo')}=/cargo`,
      `--remap-path-prefix=${workspace}=/build`,
      `--remap-path-prefix=${targetDir}=/target`,
    ]
    : [];
  return {
    remap,
    workspace,
    cargoArgs: ['build', '--release', '--locked', '-p', 'sas-native-audio-tool', '--bin', 'sas-audio-tool'],
    builtBinary: path.join(targetDir, 'release', exe),
    archDir: dir,
    dest: path.join(host.projectDir, 'resources', 'audio-tool', dir, exe),
  };
}

/** Reads `<binary> ping` and refuses anything but the tool's ping envelope. */
function assertPings(binary, run = execFileSync) {
  let out;
  try {
    out = run(binary, ['ping'], { encoding: 'utf8', timeout: 10_000 });
  } catch (error) {
    throw new Error(`audio tool: the staged binary failed its ping (${error instanceof Error ? error.message : String(error)})`);
  }
  let reply = null;
  try {
    reply = JSON.parse(String(out).trim());
  } catch {
    // reported below
  }
  if (!reply || reply.type !== 'ping' || reply.success !== true || reply.status !== 'ok' || typeof reply.version !== 'string' || !reply.version) {
    throw new Error(`audio tool: the staged binary answered ping with ${JSON.stringify(String(out).trim()).slice(0, 200)}`);
  }
  return reply;
}

/**
 * Copy the built binary into the stage under a temp name, then rename over the old one (a fresh inode, never an
 * in-place overwrite of a binary a running app may have mapped), and ping it. A failed ping removes the stage.
 */
function stageTool(plan, run = execFileSync) {
  if (!fs.existsSync(plan.builtBinary) || !fs.statSync(plan.builtBinary).isFile()) {
    throw new Error(`audio tool: binary not found after the cargo build: ${plan.builtBinary}`);
  }
  fs.mkdirSync(path.dirname(plan.dest), { recursive: true });
  const tmp = `${plan.dest}.staging-${process.pid}`;
  fs.copyFileSync(plan.builtBinary, tmp);
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, plan.dest);
  try {
    return assertPings(plan.dest, run);
  } catch (error) {
    fs.rmSync(plan.dest, { force: true });
    throw error;
  }
}

function main(args, env = process.env, host = { platform: process.platform, arch: process.arch, projectDir: PROJECT_DIR }) {
  for (const a of args) {
    if (a !== '--dry-run') throw new Error(`build-native-tool: unknown option ${a}`);
  }
  const plan = planToolBuild(env, host);
  if (!fs.existsSync(path.join(plan.workspace, 'Cargo.toml'))) {
    throw new Error(`audio tool: the Rust workspace is missing: ${plan.workspace}`);
  }
  const rel = path.relative(host.projectDir, plan.dest);
  if (args.includes('--dry-run')) {
    console.log(`  would build: Rust audio tool (cargo ${plan.cargoArgs.join(' ')}, ../sas-native-tools) -> ${rel}`);
    return 0;
  }
  console.log(`Building the Rust audio tool (${plan.archDir})...`);
  const cargoEnv = plan.remap.length > 0 ? { ...env, CARGO_ENCODED_RUSTFLAGS: plan.remap.join(String.fromCharCode(0x1f)) } : env;
  const r = spawnSync('cargo', plan.cargoArgs, { cwd: plan.workspace, stdio: 'inherit', env: cargoEnv });
  if (r.error) throw new Error(`audio tool: cargo could not start (${r.error.message}); install the Rust toolchain (rustup)`);
  if (r.status !== 0) throw new Error(`audio tool: cargo build failed (exit ${r.status === null ? 'signal' : r.status})`);
  const reply = stageTool(plan);
  console.log(`Audio tool ${reply.version} built and staged to ${rel}`);
  return 0;
}

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    console.error(`\nbuild:native:tool FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

module.exports = { archDir, planToolBuild, assertPings, stageTool, main };
