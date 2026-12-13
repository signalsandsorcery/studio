#!/usr/bin/env node
/**
 * T0 (the trial path; Steve D-450 "Yes, dev tree only (Recommended)"): `npm run build:native:core`.
 *
 * Builds the PRODUCTION engine core and the SHIPPED plugin-host child from the lab repos and stages them into this dev
 * tree's `resources/sas-core/<arch>/`:
 *
 *   sas-core                 `tools/build-production.sh` of ~/sas-lab/sas-engine-core at the PUSHED `l2-package` tip
 *   sas-core.build-id        written by that script beside the binary (verify-resources checks it)
 *   sas-host-child           `tools/build-shipped.sh` of ~/sas-lab/sas-host-child (hardened, entitlements, no lab path):
 *                            its dist output `summoner-host`, installed under the child's name (as on Linux/Windows);
 *                            a pinned child that predates the rename writes `sas-host-child` itself (#583)
 *   libsummoner_editor.dylib beside the child, under the child's own output name (`libsas_hc_editor.dylib` from a
 *                            pre-rename child): the child dlopens it by that name (beside its executable, a name
 *                            compiled into it; it has no load command for it), so a rename would leave it with no editor
 *   staged-from.json         which commits these came from
 *
 * Each repo is built in its own detached worktree under ~/sas-lab/wt/app-stage-* (the lab checkouts and their branches
 * are never switched; a production build needs a clean tree). Nothing under ~/sas-platform is built; only the staged
 * files are written there, each unlinked first (a fresh inode, as build-native.sh does for the engine).
 *
 * Never part of `npm run build:native` (all): the core is staged only by this explicit target. A dev-staged core never
 * rides into a release: the release path (`--release`, releaseStage) restages from the readiness pin and
 * rust-release-contract.js (release.js, build-dmg-alt.sh, verify-resources) refuses anything else.
 *
 * Usage: node scripts/build-native.js --core [--dry-run]
 * Env: SAS_CORE_REPO, SAS_CORE_REF (default origin/l2-package), SAS_HOST_CHILD_REPO, SAS_HOST_CHILD_REF (default
 * origin/main), SAS_CORE_STAGE_ROOT (default ~/sas-lab/wt), SAS_CORE_NO_FETCH=1 (do not fetch an origin/<branch> ref
 * first). The build outputs (target-production, target.noindex) are gitignored in both repos, so a rerun's clean-tree
 * check passes.
 */

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PROJECT_DIR = path.resolve(__dirname, '..');

/**
 * #583: the two dist layouts the child's `tools/build-shipped.sh` writes (exactly two files), newest first: since the
 * rename `summoner-host` + `libsummoner_editor.dylib`; a pinned child that predates it (e.g. core b2542bea's pin)
 * `sas-host-child` + `libsas_hc_editor.dylib`. The host binary is always installed as `sas-host-child` (the name the
 * app passes to the core, core-plugin-host-path.ts), the way the Linux and Windows stagers install `summoner-host(.exe)`
 * (`hostBin` -> `hostChild`). The editor dylib keeps its output name: the child dlopens that name beside itself.
 */
const CHILD_LAYOUTS = [
  { host: 'summoner-host', editor: 'libsummoner_editor.dylib' },
  { host: 'sas-host-child', editor: 'libsas_hc_editor.dylib' },
];
const EDITOR_DYLIBS = CHILD_LAYOUTS.map((l) => l.editor);
const CORE_FILES = ['sas-core', 'sas-core.build-id'];

/** The files staged beside each other in resources/sas-core/<arch>/, in copy order (the post-rename layout). */
const STAGED_FILES = [...CORE_FILES, 'sas-host-child', EDITOR_DYLIBS[0]];

/**
 * The child's sources from its dist, keyed by installed name: { 'sas-host-child': <host>, <editor>: <editor> }. The dist
 * must hold exactly one known layout (new names first); a mixed or unknown set is refused, naming what it holds.
 * @param {string} childDist
 */
function childSources(childDist) {
  let held;
  try {
    held = fs.readdirSync(childDist).sort();
  } catch (err) {
    throw new Error(`the child's dist is missing: ${childDist} (${err instanceof Error ? err.message : String(err)})`);
  }
  for (const { host, editor } of CHILD_LAYOUTS) {
    if (held.length === 2 && [host, editor].every((n) => held.includes(n))) {
      return { 'sas-host-child': path.join(childDist, host), [editor]: path.join(childDist, editor) };
    }
  }
  const known = CHILD_LAYOUTS.map(({ host, editor }) => `${host} + ${editor}`).join(', or ');
  throw new Error(`the child's dist holds [${held.join(', ')}], not exactly one known layout (${known}): ${childDist}`);
}

/** The one editor dylib named in a source map; anything but the four staged files of one layout is refused. */
function editorOf(sources) {
  const names = Object.keys(sources);
  const editors = names.filter((n) => EDITOR_DYLIBS.includes(n));
  const rest = names.filter((n) => !EDITOR_DYLIBS.includes(n)).sort();
  if (editors.length !== 1 || rest.join('|') !== [...CORE_FILES, 'sas-host-child'].sort().join('|')) {
    throw new Error(`stage sources must be ${[...CORE_FILES, 'sas-host-child'].join(', ')} and one of ${EDITOR_DYLIBS.join(' / ')}, not [${names.join(', ')}]`);
  }
  return editors[0];
}

/**
 * Pure: the whole plan from the environment. Every path is absolute; nothing is run.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ home: string, platform: string, arch: string, projectDir: string }} host
 */
/** `origin/<branch>` names a remote-tracking ref to fetch first (S-549 NIT 4: "the pushed tip" is the remote's now). */
function fetchOf(ref, env) {
  if (env.SAS_CORE_NO_FETCH === '1') return null;
  const m = /^([A-Za-z0-9_.-]+)\/(.+)$/.exec(ref);
  return m && m[1] === 'origin' ? { remote: m[1], branch: m[2] } : null;
}

function planCoreStage(env, host) {
  const lab = path.join(host.home, 'sas-lab');
  const stageRoot = env.SAS_CORE_STAGE_ROOT || path.join(lab, 'wt');
  const core = {
    repo: env.SAS_CORE_REPO || path.join(lab, 'sas-engine-core'),
    ref: env.SAS_CORE_REF || 'origin/l2-package',
    worktree: path.join(stageRoot, 'app-stage-core'),
  };
  core.fetch = fetchOf(core.ref, env);
  const child = {
    repo: env.SAS_HOST_CHILD_REPO || path.join(lab, 'sas-host-child'),
    ref: env.SAS_HOST_CHILD_REF || 'origin/main',
    worktree: path.join(stageRoot, 'app-stage-host-child'),
  };
  child.fetch = fetchOf(child.ref, env);
  const archDir = host.arch === 'arm64' ? 'arm64' : 'x86_64';
  const coreTarget = path.join(core.worktree, 'target-production');
  const childDist = path.join(child.worktree, 'target.noindex', 'shipped', 'dist');
  return {
    supported: host.platform === 'darwin' && host.arch === 'arm64',
    core,
    child,
    destDir: path.join(host.projectDir, 'resources', 'sas-core', archDir),
    // The core's two files; the child's come from its dist after its build (childSources: which layout it wrote).
    sources: {
      'sas-core': path.join(coreTarget, 'release', 'sas-core'),
      'sas-core.build-id': path.join(coreTarget, 'release', 'sas-core.build-id'),
    },
    childDist,
    coreBuild: { cwd: core.worktree, cmd: 'bash', args: ['tools/build-production.sh'], env: { SAS_PRODUCTION_TARGET_DIR: coreTarget } },
    // build-shipped.sh needs the lab env (SAS_LAB_ROOT, its own HOME); it unsets SAS_LAB_ROOT for the build itself.
    childBuild: { cwd: child.worktree, cmd: 'bash', args: ['-c', '. tools/lab-env.sh && tools/build-shipped.sh'], env: {} },
  };
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf-8' }).trim();
}

/** A detached worktree of `ref` at `dir` (made once, then moved to the ref); refuses a dirty one. */
function checkoutDetached(repo, ref, dir, fetch) {
  if (fetch) {
    console.log(`> git -C ${repo} fetch ${fetch.remote} ${fetch.branch}`);
    git(repo, ['fetch', fetch.remote, fetch.branch]);
  }
  const sha = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    git(repo, ['worktree', 'add', '--detach', dir, sha]);
  } else {
    if (git(dir, ['status', '--porcelain']) !== '') throw new Error(`${dir} has local changes; a production build is from a commit only`);
    git(dir, ['checkout', '--detach', sha]);
  }
  return sha;
}

/** Whether git ignores `rel` in the worktree `dir` (`git check-ignore -q`: 0 = ignored, 1 = not; else an error). */
function gitIgnores(dir, rel) {
  const r = spawnSync('git', ['-C', dir, 'check-ignore', '-q', rel], { encoding: 'utf8' });
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  throw new Error(`git check-ignore failed in ${dir}: ${r.stderr || r.error?.message || r.status}`);
}

function run(step) {
  console.log(`> (${step.cwd}) ${step.cmd} ${step.args.join(' ')}`);
  execFileSync(step.cmd, step.args, { cwd: step.cwd, stdio: 'inherit', env: { ...process.env, ...step.env } });
}

/**
 * Copy the built files into destDir: each unlinked first (fresh inode), never through a symlink (verify-resources
 * FAILs a link: it would ship whatever it points to). Returns the staged paths.
 * @param {Record<string, string>} sources
 * @param {string} destDir
 */
function stageFiles(sources, destDir) {
  const order = [...CORE_FILES, 'sas-host-child', editorOf(sources)];
  for (const name of order) {
    if (!fs.existsSync(sources[name])) throw new Error(`${name} was not built: ${sources[name]}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  // Exactly one editor dylib beside the child: the other layout's, from an earlier stage, goes.
  for (const name of EDITOR_DYLIBS) fs.rmSync(path.join(destDir, name), { force: true });
  const staged = [];
  for (const name of order) {
    const dest = path.join(destDir, name);
    fs.rmSync(dest, { force: true });
    fs.copyFileSync(sources[name], dest);
    fs.chmodSync(dest, name.endsWith('.build-id') ? 0o644 : name.endsWith('.dylib') ? 0o644 : 0o755);
    staged.push(dest);
  }
  return staged;
}


/** Production release: select the child FROM the selected core, never from an independent moving tip. */
function releaseStage(env, host, deps = {}) {
  const contract = require('./rust-release-contract');
  const ready = contract.assertReadiness(host.projectDir);
  (deps.assertIdle || contract.assertAppIdle)();
  const runStep = deps.run || run;
  const checkout = deps.checkout || checkoutDetached;
  const plan = planCoreStage({ ...env, SAS_CORE_REF: ready.coreCommit }, host);
  if (!plan.supported) throw new Error('Rust release requires macOS arm64');
  contract.assertStagePath(host.projectDir, plan.destDir);
  // Invalidate an earlier receipt before doing anything that can fail. No interrupted run is publishable.
  fs.rmSync(path.join(plan.destDir, 'staged-from.json'), { force: true });
  const coreSha = checkout(plan.core.repo, ready.coreCommit, plan.core.worktree, null);
  if (coreSha !== ready.coreCommit) throw new Error('Core checkout differs from approved pin');
  // S-871 (jest-zero review NIT-1): the gate's target dir must be ignored by the approved core's .gitignore, or the
  // later build-production.sh clean-tree check fails only after the slow gate build. Fail fast here instead.
  // (target/release-gate holds the gate's DEBUG build: debug/sas-core.)
  if (!(deps.checkIgnored || gitIgnores)(plan.core.worktree, 'target/release-gate')) throw new Error(`The approved core does not gitignore target/release-gate (its .gitignore must ignore /target): ${plan.core.worktree}`);
  const pinPath = path.join(plan.core.worktree, 'tools/host-child.pin');
  const childSha = contract.parseChildPin(contract.regular(pinPath).toString());
  if (env.SAS_HOST_CHILD_REF && env.SAS_HOST_CHILD_REF !== childSha) throw new Error('Child override differs from core host-child.pin');
  const actualChild = checkout(plan.child.repo, childSha, plan.child.worktree, null);
  if (actualChild !== childSha) throw new Error('Child checkout differs from core pin');
  const cargoPath = path.join(plan.child.worktree, 'Cargo.toml');
  const childCoreCommit = contract.childCorePin(contract.regular(cargoPath).toString());
  // The resolved lock is the authority (member manifests, table forms, a path or fork of the core show only there).
  const childLock = path.join(plan.child.worktree, 'Cargo.lock');
  contract.assertChildLock(contract.regular(childLock).toString(), contract.childWorkspaceMembers(plan.child.worktree), childCoreCommit);
  // The core's contract compares the floors by their resolved source in both locks: the child's own lock is required.
  runStep({ cwd: plan.core.worktree, cmd: 'bash', args: ['tools/host-child-contract.sh', '--root', plan.core.worktree, '--child-lock', childLock, childCoreCommit], env: {} });
  // Gate the selected revision with the app's isolated Rust tier. It never runs the production binary.
  // S-901: under the core's gitignored /target, so the later build-production.sh clean-tree check still passes.
  const labTarget = path.join(plan.core.worktree, 'target', 'release-gate');
  runStep({ cwd: plan.core.worktree, cmd: 'cargo', args: ['build', '--locked', '--offline', '-p', 'sas-core', '--target-dir', labTarget], env: {} });
  runStep({ cwd: host.projectDir, cmd: process.execPath, args: ['scripts/run-core-tests-isolated.js', '--core-bin', path.join(labTarget, 'debug/sas-core'), '--port', '21841'], env: {} });
  runStep(plan.coreBuild);
  runStep(plan.childBuild);
  // build-shipped must not silently change the pinned dependency lock during compilation.
  runStep({ cwd: plan.child.worktree, cmd: 'git', args: ['diff', '--exit-code', 'HEAD', '--', 'Cargo.toml', 'Cargo.lock'], env: {} });
  const child = childSources(plan.childDist);
  const editor = editorOf({ ...plan.sources, ...child });
  const sources = { ...plan.sources, ...child, 'host-child.pin': pinPath, 'child-Cargo.toml': cargoPath,
    'host-child-contract.sh': path.join(plan.core.worktree, 'tools/host-child-contract.sh') };
  if (ready.importer === 'shipped') {
    runStep({ cwd: plan.core.worktree, cmd: 'cargo', args: ['build', '--release', '--locked', '--offline', '-p', 'sas-convert', '--target-dir', path.join(plan.core.worktree, 'target-production')], env: {} });
    sources['sas-convert'] = path.join(plan.core.worktree, 'target-production/release/sas-convert');
  }
  // A sibling temporary directory is promoted only after every byte, marker and pin validates.
  fs.mkdirSync(path.dirname(plan.destDir), { recursive: true });
  const temp = fs.mkdtempSync(path.join(path.dirname(plan.destDir), '.staging-'));
  try {
    const hashes = {};
    for (const [name, source] of Object.entries(sources)) {
      const bytes = contract.regular(source);
      fs.writeFileSync(path.join(temp, name), bytes, { mode: name === 'sas-core' || name === 'sas-host-child' || name === 'sas-convert' ? 0o755 : 0o644 });
      hashes[name] = contract.sha256(bytes);
    }
    const manifest = { schema: 1, complete: true, core: { commit: coreSha }, hostChild: { commit: childSha }, childCoreCommit, hashes };
    fs.writeFileSync(path.join(temp, 'staged-from.json'), JSON.stringify(manifest, null, 2) + '\n');
    contract.validateStage(temp, { ...ready, childCommit: childSha });
    const resolveEditor = deps.resolveEditor || (file => execFileSync(file, ['--editor-dylib-path'], { encoding: 'utf8' }).trim());
    const resolved = resolveEditor(path.join(temp, 'sas-host-child'));
    if (fs.realpathSync(resolved) !== fs.realpathSync(path.join(temp, editor))) throw new Error('Staged child does not resolve its colocated editor dylib');
    // Recheck the destination bytes after promotion too.
    fs.rmSync(plan.destDir, { recursive: true, force: true });
    fs.renameSync(temp, plan.destDir);
    contract.validateStage(plan.destDir, { ...ready, childCommit: childSha });
    return manifest;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
function main(argv) {
  if (argv.includes('--release')) {
    releaseStage(process.env, { home: os.homedir(), platform: process.platform, arch: process.arch, projectDir: PROJECT_DIR });
    return 0;
  }
  const dry = argv.includes('--dry-run');
  const plan = planCoreStage(process.env, { home: os.homedir(), platform: process.platform, arch: process.arch, projectDir: PROJECT_DIR });
  if (!plan.supported) {
    console.error('build:native:core: macOS arm64 only (the shipped release platform).');
    return 1;
  }
  if (dry) {
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }
  const coreSha = checkoutDetached(plan.core.repo, plan.core.ref, plan.core.worktree, plan.core.fetch);
  const childSha = checkoutDetached(plan.child.repo, plan.child.ref, plan.child.worktree, plan.child.fetch);
  run(plan.coreBuild);
  run(plan.childBuild);
  const sources = { ...plan.sources, ...childSources(plan.childDist) };
  const staged = stageFiles(sources, plan.destDir);
  // C2 row 13: the staged child resolves the dylib beside it, not a build path.
  const resolved = execFileSync(path.join(plan.destDir, 'sas-host-child'), ['--editor-dylib-path'], { encoding: 'utf-8' }).trim();
  const wantDylib = path.join(plan.destDir, editorOf(sources));
  if (fs.realpathSync(resolved) !== fs.realpathSync(wantDylib)) {
    throw new Error(`the staged child resolves its editor dylib as ${resolved}, not ${wantDylib}`);
  }
  fs.writeFileSync(
    path.join(plan.destDir, 'staged-from.json'),
    `${JSON.stringify({ core: { ref: plan.core.ref, commit: coreSha }, hostChild: { ref: plan.child.ref, commit: childSha }, stagedAt: new Date().toISOString() }, null, 2)}\n`
  );
  console.log(`\nEngine core staged (dev tree only; a release restages it from the readiness pin, --release):\n  ${staged.join('\n  ')}`);
  console.log('Before packaging, verify the staged resources in the producer workspace. The release contract requires a ready release stage.');
  return 0;
}

module.exports = { planCoreStage, stageFiles, childSources, STAGED_FILES, CHILD_LAYOUTS, EDITOR_DYLIBS, releaseStage, main };

if (require.main === module) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.error(`\nbuild:native:core FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
