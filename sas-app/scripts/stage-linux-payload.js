/**
 * Stage the reviewed Linux x64 payload (scripts/linux-payload.json) into resources/, and verify a stage.
 *
 *   node scripts/stage-linux-payload.js --from <dir>   # stage from a directory of prebuilt inputs
 *   node scripts/stage-linux-payload.js --check        # verify what is staged
 *
 * The input directory holds the payload's `inputs` (core ELF, its build-ID sidecar, the core and host
 * inventories, the host ELF) and each native's `input` path. Nothing is executed. The core and host pair
 * goes through plan-linux-core-stage.js unchanged; every other file must match its pinned SHA-256.
 * Each file is copied to a temporary name beside its destination, hashed again, then renamed into place,
 * so a stage is never left with bytes that differ from the selection. `assertLinuxStage` re-verifies the
 * whole stage (no missing, extra, linked or wrongly-moded file) and is what packaging calls.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { regular, sha256 } = require('./rust-release-contract');
const { planLinuxCoreStage } = require('./plan-linux-core-stage');

const APP_ROOT = path.resolve(__dirname, '..');
const RECORD = 'sas-core/x86_64/staged-from.json';
const ARCH_DIRS = ['sas-core', 'audio-tool', 'stem-splitter', 'ffmpeg'];

function loadPayload(file = path.join(__dirname, 'linux-payload.json')) {
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (payload?.schema !== 'sas-linux-payload/1') throw new Error('Unsupported Linux payload schema');
  return payload;
}

/** The selection names the reviewed Studio base; a build must descend from it. */
function assertDescendsFrom(appRoot, commit) {
  try {
    execFileSync('git', ['-C', appRoot, 'merge-base', '--is-ancestor', commit, 'HEAD'], { stdio: 'ignore' });
  } catch {
    throw new Error(`Studio HEAD does not descend from the reviewed base ${commit}`);
  }
}

function safeRelative(name) {
  const parts = name.split('/');
  if (parts.some(p => !/^[\w.-]+$/.test(p) || p === '.' || p === '..')) throw new Error(`Invalid payload path: ${name}`);
  return parts;
}

/** Every staged file the payload defines: path -> { sha256, mode }. */
function expectedFiles(payload) {
  const { core, hostChild } = payload.selection;
  const files = new Map([
    [core.elf.installedPath, { sha256: core.elf.sha256, mode: 0o755 }],
    [core.buildIdPath, { sha256: core.buildIdSha256, mode: 0o644 }],
    [hostChild.elf.installedPath, { sha256: hostChild.elf.sha256, mode: 0o755 }],
  ]);
  for (const n of payload.natives) {
    safeRelative(n.path);
    if (!/^[a-f0-9]{64}$/.test(n.sha256) || !['755', '644'].includes(n.mode)) throw new Error(`Invalid native pin: ${n.path}`);
    if (files.has(n.path)) throw new Error(`Duplicate payload path: ${n.path}`);
    files.set(n.path, { sha256: n.sha256, mode: parseInt(n.mode, 8) });
  }
  return files;
}

function copyVerified(source, destination, want, mode) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.staging-${process.pid}`);
  try {
    fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(temporary, mode);
    if (sha256(regular(temporary)) !== want) throw new Error(`Copied bytes differ from the pin: ${destination}`);
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Stage the payload from `from` into `<appRoot>/resources`. Returns the written record. */
function stageLinuxPayload({ from, appRoot = APP_ROOT, payload = loadPayload(), checkBase = assertDescendsFrom, platform = process.platform }) {
  // Staging replaces resources/{sas-core,audio-tool,stem-splitter,ffmpeg}: on any other OS that would remove its own stage.
  if (platform !== 'linux') throw new Error(`The Linux payload stages on Linux only (this is ${platform})`);
  if (typeof from !== 'string' || !path.isAbsolute(from)) throw new Error('--from must be an absolute directory');
  const { selection } = payload;
  checkBase(appRoot, selection.studioCommit);
  const inputs = Object.fromEntries(Object.entries(payload.inputs).map(([k, v]) => [k, path.join(from, ...safeRelative(v))]));
  const plan = planLinuxCoreStage({ target: 'linux-x64', studioCommit: selection.studioCommit, selections: { 'linux-x64': selection }, inputs });
  const want = expectedFiles(payload);
  const sources = new Map(plan.files.map(f => [f.path, f.source]));
  for (const n of payload.natives) {
    const source = path.join(from, ...safeRelative(n.input));
    if (sha256(regular(source)) !== n.sha256) throw new Error(`Input differs from the pinned SHA-256: ${n.input}`);
    sources.set(n.path, source);
  }
  const resources = path.join(appRoot, 'resources');
  for (const dir of ARCH_DIRS) fs.rmSync(path.join(resources, dir), { recursive: true, force: true });
  for (const [rel, { sha256: hash, mode }] of want) copyVerified(sources.get(rel), path.join(resources, ...rel.split('/')), hash, mode);
  const record = { schema: 'sas-linux-stage/1', studioCommit: selection.studioCommit, files: Object.fromEntries([...want].map(([p, f]) => [p, f.sha256])) };
  fs.writeFileSync(path.join(resources, ...RECORD.split('/')), JSON.stringify(record, null, 2) + '\n', { mode: 0o644 });
  assertLinuxStage({ appRoot, payload });
  return record;
}

function walk(root, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const name = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(root, name));
    else out.push(name);
  }
  return out;
}

/**
 * Verify a staged (or packaged) resources tree against the payload. `modes: false` skips the file-mode check, for a
 * tree whose modes came through an extraction (the caller checks them from the archive listing instead).
 */
function assertLinuxStage({ appRoot = APP_ROOT, resources = path.join(appRoot, 'resources'), payload = loadPayload(), modes = true } = {}) {
  const want = expectedFiles(payload);
  const allowed = new Set([...want.keys(), RECORD]);
  for (const dir of ARCH_DIRS) {
    const top = path.join(resources, dir);
    if (!fs.existsSync(top)) throw new Error(`Missing Linux payload directory: ${dir}`);
    for (const rel of walk(top)) {
      const name = `${dir}/${rel}`;
      if (!allowed.has(name)) throw new Error(`Unexpected file in the Linux payload: ${name}`);
    }
  }
  for (const [rel, { sha256: hash, mode }] of want) {
    const file = path.join(resources, ...rel.split('/'));
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`Linux payload file is missing or not a regular file: ${rel}`);
    if (modes && (stat.mode & 0o777) !== mode) throw new Error(`Linux payload file has mode ${(stat.mode & 0o777).toString(8)}, want ${mode.toString(8)}: ${rel}`);
    if (sha256(regular(file)) !== hash) throw new Error(`Linux payload file differs from the selection: ${rel}`);
  }
  const record = JSON.parse(fs.readFileSync(path.join(resources, ...RECORD.split('/')), 'utf8'));
  if (record?.studioCommit !== payload.selection.studioCommit ||
      JSON.stringify(record.files) !== JSON.stringify(Object.fromEntries([...want].map(([p, f]) => [p, f.sha256])))) {
    throw new Error('The stage record differs from the payload');
  }
  return [...want.keys()];
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--check' && args.length === 1) {
    console.log(`Linux payload verified: ${assertLinuxStage().length} files`);
  } else if (args[0] === '--from' && args.length === 2) {
    const record = stageLinuxPayload({ from: path.resolve(args[1]) });
    console.log(`Staged ${Object.keys(record.files).length} Linux payload files for ${record.studioCommit}`);
  } else {
    console.error('usage: stage-linux-payload.js --from <dir> | --check');
    process.exit(2);
  }
}

module.exports = { loadPayload, expectedFiles, stageLinuxPayload, assertLinuxStage, assertDescendsFrom, RECORD };
