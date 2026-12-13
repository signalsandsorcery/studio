/**
 * Stage the reviewed Windows x64 payload (scripts/windows-payload.json) into resources/, and verify a stage.
 *
 *   node scripts/stage-windows-payload.js --from <dir>   # stage from a directory of prebuilt inputs
 *   node scripts/stage-windows-payload.js --check        # verify what is staged
 *
 * The input directory holds the payload's `inputs` (the production core, its build-ID sidecar, the plugin host) and
 * each native's `input` path. Nothing is executed. The core and host pair goes through plan-windows-core-stage.js;
 * every other file must match its pinned SHA-256. Each file is copied to a temporary name beside its destination,
 * hashed again, then renamed into place. Only the `win32-x64` folders are replaced (a checkout's other arch folders
 * are left alone). `assertWindowsStage` re-verifies the whole stage (no missing, extra or linked file) and is what
 * packaging calls.
 */
const fs = require('node:fs');
const path = require('node:path');
const { regular, sha256 } = require('./rust-release-contract');
const { planWindowsCoreStage } = require('./plan-windows-core-stage');
const { assertDescendsFrom } = require('./stage-linux-payload');

const APP_ROOT = path.resolve(__dirname, '..');
const ARCH = 'win32-x64';
const RECORD = `sas-core/${ARCH}/staged-from.json`;

function loadPayload(file = path.join(__dirname, 'windows-payload.json')) {
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (payload?.schema !== 'sas-windows-payload/1') throw new Error('Unsupported Windows payload schema');
  return payload;
}

function safeRelative(name) {
  const parts = name.split('/');
  if (parts.some(p => !/^[\w.-]+$/.test(p) || p === '.' || p === '..')) throw new Error(`Invalid payload path: ${name}`);
  return parts;
}

/** The top folders the stage owns: `<dir>/win32-x64` for each payload path. */
/** The folders a stage owns that are not per-arch: the stem splitter's model weights (the app reads them from
 * resources/stem-splitter/models/<model>, as on every platform). */
const SHARED_DIRS = ['stem-splitter/models'];

function archDirs(files) {
  const dirs = new Set();
  for (const rel of files.keys()) {
    const parts = safeRelative(rel);
    const shared = SHARED_DIRS.find(d => rel.startsWith(`${d}/`));
    if (shared) {
      if (parts.length < 3) throw new Error(`Windows payload path outside a ${ARCH} folder: ${rel}`);
      dirs.add(shared);
      continue;
    }
    if (parts.length < 3 || parts[1] !== ARCH) throw new Error(`Windows payload path outside a ${ARCH} folder: ${rel}`);
    dirs.add(`${parts[0]}/${ARCH}`);
  }
  return [...dirs].sort();
}

/** Every staged file the payload defines: path -> sha256. */
function expectedFiles(payload) {
  const { core, hostChild, launcher } = payload.selection;
  const files = new Map([
    [core.pe.installedPath, core.pe.sha256],
    [core.buildIdPath, core.buildIdSha256],
    [hostChild.pe.installedPath, hostChild.pe.sha256],
    [launcher.pe.installedPath, launcher.pe.sha256],
  ]);
  for (const n of payload.natives) {
    safeRelative(n.path);
    if (!/^[a-f0-9]{64}$/.test(n.sha256)) throw new Error(`Invalid native pin: ${n.path}`);
    if (files.has(n.path)) throw new Error(`Duplicate payload path: ${n.path}`);
    files.set(n.path, n.sha256);
  }
  archDirs(files);
  return files;
}

function copyVerified(source, destination, want) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.staging-${process.pid}`);
  try {
    fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
    if (sha256(regular(temporary)) !== want) throw new Error(`Copied bytes differ from the pin: ${destination}`);
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Stage the payload from `from` into `<appRoot>/resources`. Returns the written record. */
function stageWindowsPayload({ from, appRoot = APP_ROOT, payload = loadPayload(), checkBase = assertDescendsFrom, platform = process.platform }) {
  if (platform !== 'win32') throw new Error(`The Windows payload stages on Windows only (this is ${platform})`);
  if (typeof from !== 'string' || !path.isAbsolute(from)) throw new Error('--from must be an absolute directory');
  const { selection } = payload;
  checkBase(appRoot, selection.studioCommit);
  const inputs = Object.fromEntries(Object.entries(payload.inputs).map(([k, v]) => [k, path.join(from, ...safeRelative(v))]));
  const plan = planWindowsCoreStage({ target: 'win32-x64', studioCommit: selection.studioCommit, selections: { 'win32-x64': selection }, inputs });
  const want = expectedFiles(payload);
  const sources = new Map(plan.files.map(f => [f.path, f.source]));
  for (const n of payload.natives) {
    const source = path.join(from, ...safeRelative(n.input));
    if (sha256(regular(source)) !== n.sha256) throw new Error(`Input differs from the pinned SHA-256: ${n.input}`);
    sources.set(n.path, source);
  }
  const resources = path.join(appRoot, 'resources');
  for (const dir of archDirs(want)) fs.rmSync(path.join(resources, ...dir.split('/')), { recursive: true, force: true });
  for (const [rel, hash] of want) copyVerified(sources.get(rel), path.join(resources, ...rel.split('/')), hash);
  const record = { schema: 'sas-windows-stage/1', studioCommit: selection.studioCommit, files: Object.fromEntries(want) };
  fs.writeFileSync(path.join(resources, ...RECORD.split('/')), JSON.stringify(record, null, 2) + '\n');
  assertWindowsStage({ appRoot, payload });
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

/** Verify a staged (or packaged) resources tree against the payload. */
function assertWindowsStage({ appRoot = APP_ROOT, resources = path.join(appRoot, 'resources'), payload = loadPayload() } = {}) {
  const want = expectedFiles(payload);
  const allowed = new Set([...want.keys(), RECORD]);
  for (const dir of archDirs(want)) {
    const top = path.join(resources, ...dir.split('/'));
    if (!fs.existsSync(top)) throw new Error(`Missing Windows payload directory: ${dir}`);
    for (const rel of walk(top)) {
      const name = `${dir}/${rel}`;
      if (!allowed.has(name)) throw new Error(`Unexpected file in the Windows payload: ${name}`);
    }
  }
  for (const [rel, hash] of want) {
    const file = path.join(resources, ...rel.split('/'));
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`Windows payload file is missing or not a regular file: ${rel}`);
    if (sha256(regular(file)) !== hash) throw new Error(`Windows payload file differs from the selection: ${rel}`);
  }
  const record = JSON.parse(fs.readFileSync(path.join(resources, ...RECORD.split('/')), 'utf8'));
  if (record?.studioCommit !== payload.selection.studioCommit ||
      JSON.stringify(record.files) !== JSON.stringify(Object.fromEntries(want))) {
    throw new Error('The stage record differs from the payload');
  }
  return [...want.keys()];
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--check' && args.length === 1) {
    console.log(`Windows payload verified: ${assertWindowsStage().length} files`);
  } else if (args[0] === '--from' && args.length === 2) {
    const record = stageWindowsPayload({ from: path.resolve(args[1]) });
    console.log(`Staged ${Object.keys(record.files).length} Windows payload files for ${record.studioCommit}`);
  } else {
    console.error('usage: stage-windows-payload.js --from <dir> | --check');
    process.exit(2);
  }
}

module.exports = { loadPayload, expectedFiles, stageWindowsPayload, assertWindowsStage, RECORD };
