'use strict';
// External, pre-Electron confinement. No effects on import. See release-smoke-bootstrap.md.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const plan = require('./live-electron/core-proof-plan');
const { profileFor, portsFor, smokeAppArgs } = require('./release-smoke-policy');
const { protocol } = require('./release-smoke-supervisor-protocol');
const { descriptor, sameDescriptor } = require('./release-smoke-helper-descriptor');
const pythonToolchain = require('./release-smoke-python-identity');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function requireThat(ok, message) { if (!ok) throw new Error(message); }
function inside(file, root) { return file !== root && plan.isWithin(file, root); }
function canonical(file) {
  const resolved = path.resolve(file);
  requireThat(fs.realpathSync(resolved) === resolved, `Noncanonical/symlink path: ${file}`);
  return resolved;
}
function privateAncestors(directory, uid = process.getuid()) {
  requireThat(path.isAbsolute(directory) && path.resolve(directory) === directory &&
    (inside(directory, '/private/tmp') || inside(directory, '/private/var/folders')), 'Unsafe scratch ancestry');
  let current = '/';
  for (const part of directory.split('/').filter(Boolean)) {
    current = path.join(current, part);
    const st = fs.lstatSync(current);
    requireThat(st.isDirectory() && !st.isSymbolicLink(), `Scratch ancestor is not a real directory: ${current}`);
    if (['/private', '/private/var', '/private/var/folders', '/private/tmp'].includes(current)) {
      requireThat(st.uid === 0 && (current === '/private/tmp' ? !!(st.mode & 0o1000) : !(st.mode & 0o022)), 'Untrusted system scratch anchor');
    } else if (st.uid === 0) {
      requireThat(!(st.mode & 0o022), 'Writable system scratch ancestor');
    } else {
      requireThat(st.uid === uid && (st.mode & 0o077) === 0, `Scratch ancestor must be privately owned: ${current}`);
    }
  }
  const st = fs.lstatSync(directory);
  requireThat(st.uid === uid && (st.mode & 0o077) === 0, 'Scratch leaf must be privately owned');
}
// S-871 #155: the release smoke's scratch parent. Canonical (realpath) and /private/tmp by default, never os.tmpdir():
// on macOS os.tmpdir() is /var/folders/<xx>/<id>/T, a symlinked spelling that privateAncestors refuses ("Unsafe scratch
// ancestry"), and even canonical (/private/var/folders/...) its per-user parent /private/var/folders/<xx>/<id> is 0755, so
// it is refused again ("must be privately owned"). /private/tmp is the anchor prepare() already claims its runtime under.
const SMOKE_SCRATCH_BASE = '/private/tmp';
function smokeScratchParent(base = SMOKE_SCRATCH_BASE) { return fs.realpathSync(base); }
/**
 * A fresh private (0700) scratch dir under the canonical parent, ancestry-checked before it is returned: a random
 * mkdtemp suffix, or with `exact` the caller's own unpredictable name (created exclusively). Refused dirs are removed.
 */
function smokeScratch(prefix, { base = SMOKE_SCRATCH_BASE, exact = false } = {}) {
  requireThat(typeof prefix === 'string' && /^[\w.-]+$/.test(prefix), 'Scratch prefix must be a plain name');
  const parent = smokeScratchParent(base);
  let dir;
  if (exact) { dir = path.join(parent, prefix); fs.mkdirSync(dir, { mode: 0o700 }); } else dir = fs.mkdtempSync(path.join(parent, prefix));
  try { privateAncestors(dir); } catch (e) { fs.rmdirSync(dir); throw e; }
  return dir;
}
function prepare({ app, report, home, api, realHome, artifact, validateMetadata = require('./process-metadata-artifact').validate }) {
  requireThat(path.isAbsolute(home || ''), 'Scratch HOME must be absolute');
  privateAncestors(path.dirname(home)); privateAncestors(home);
  const scratch = canonical(path.dirname(home));
  requireThat(inside(scratch, '/private/tmp') || inside(scratch, '/private/var/folders'), 'Scratch must be a temporary directory');
  requireThat(!plan.scratchViolation(scratch, realHome), 'Unsafe scratch root');
  requireThat(canonical(home) === path.join(scratch, 'home'), 'Expected scratch/home');
  requireThat(fs.readdirSync(home).length === 0, 'Caller HOME must be fresh');
  requireThat(path.resolve(report) === path.join(scratch, 'report.json') && !fs.existsSync(report), 'Report must be fresh scratch/report.json');
  requireThat(!plan.isWithin(path.resolve(artifact), realHome + '/Desktop') && !plan.isWithin(path.resolve(artifact), realHome + '/Library'), 'Protected artifact path');
  app = canonical(app); artifact = canonical(artifact);
  requireThat(app.endsWith('.app') && inside(app, path.join(scratch, 'image')), 'Expected mounted candidate under scratch/image');
  requireThat(!plan.isWithin(artifact, realHome + '/Desktop') && !plan.isWithin(artifact, realHome + '/Library'), 'Protected artifact path');
  const executable = canonical(path.join(app, 'Contents/MacOS/Signals & Sorcery'));
  requireThat(fs.statSync(executable).isFile(), 'Missing packaged executable');
  requireThat(api === 21843, 'Packaged smoke requires exact API port 21843');
  const ports = portsFor(api);
  const metadataHelper = descriptor(validateMetadata(path.resolve(__dirname, '..'), path.join(app, 'Contents/Resources'), true));
  // Claim an exclusive empty root first; never accept/reuse a caller-supplied runtime.
  const token = crypto.randomBytes(16).toString('hex');
  const runtime = `/private/tmp/sas-packaged-smoke-${token}`;
  const control = `/private/tmp/sas-smoke-control-${token}`;
  fs.mkdirSync(runtime, { mode: 0o700 });
  const rootStat = fs.lstatSync(runtime);
  requireThat(!rootStat.isSymbolicLink() && rootStat.isDirectory() && rootStat.uid === process.getuid() &&
    (rootStat.mode & 0o777) === 0o700 && canonical(runtime) === runtime && fs.readdirSync(runtime).length === 0, 'Fresh owned 0700 root claim failed');
  fs.mkdirSync(control, { mode: 0o700 });
  const nestedHome = path.join(runtime, 'home');
  const appData = path.join(nestedHome, 'Library/Application Support');
  const userData = path.join(appData, 'signals-and-sorcery');
  const paths = { home: nestedHome, appData, userData, logs: path.join(userData, 'logs'),
    projects: path.join(userData, 'projects'), cache: path.join(userData, 'render-cache'), tmp: path.join(runtime, 'tmp') };
  const initialDirectories = ['home', 'home/Library', 'home/Library/Application Support',
    'home/Library/Application Support/signals-and-sorcery',
    'home/Library/Application Support/signals-and-sorcery/logs',
    'home/Library/Application Support/signals-and-sorcery/projects',
    'home/Library/Application Support/signals-and-sorcery/render-cache', 'tmp'];
  for (const relative of initialDirectories) fs.mkdirSync(path.join(runtime, relative), { mode: 0o700 });
  const contract = { schema: 1, kind: 'sas-packaged-smoke', nonce: crypto.randomBytes(32).toString('hex'),
    metadataHelper, app, executable, runtime, control, paths, ports, ack: path.join(control, 'bootstrap-ready.json'),
    auth: { scheme: 'hmac-sha256-connection-v1', key: crypto.randomBytes(32).toString('hex') },
    claim: { uid: rootStat.uid, launcherPid: process.pid, dev: rootStat.dev, ino: rootStat.ino, rootWasEmpty: true, initialDirectories },
    engine: { kind: 'core', selection: 'default', executable: path.join(app, 'Contents/Resources/sas-core/arm64/sas-core') },
    policy: { noInstalledPlugins: true, noLegacyEngine: true, dummyDevice: true, loopbackOnly: true, noPortFallback: true } };
  const contractFile = path.join(control, 'bootstrap-contract.json');
  fs.writeFileSync(contractFile, JSON.stringify(contract, null, 2), { flag: 'wx', mode: 0o400 });
  const supervisor = path.join(control, 'supervisor.py');
  fs.writeFileSync(supervisor, fs.readFileSync(path.join(__dirname, 'release-smoke-supervisor.py')), { flag: 'wx', mode: 0o400 });
  const profile = path.join(control, 'confinement.sb');
  fs.writeFileSync(profile, profileFor({ runtime, control, realHome, ports }), { flag: 'wx', mode: 0o400 });
  const env = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', NODE_ENV: 'production',
    HOME: paths.home, CFFIXED_USER_HOME: paths.home, TMPDIR: paths.tmp,
    ELECTRON_USER_DATA_PATH: paths.userData, SAS_REQUIRE_ISOLATED_HOME: '1',
    SAS_PACKAGED_SMOKE: '1', SAS_PACKAGED_SMOKE_ROOT: runtime, SAS_PACKAGED_SMOKE_CONTRACT: contractFile,
    SAS_AUDIO_ENGINE_PORT: String(ports.engine), SAS_API_PORT: String(ports.api), SAS_NATIVE_MCP_PORT: String(ports.mcp),
    SAS_ENGINE_DUMMY_DEVICE: '1', DISABLE_ANALYTICS: 'true',
    SAS_TRIAL_NO_CORE_PLUGIN_SCAN: '1',
  };
  return { contract, contractFile, profile, env, artifact, report, runtime, control, executable, supervisor };
}

async function reservePorts(ports, makeServer = () => net.createServer()) {
  const held = [];
  const release = async () => { await Promise.all(held.splice(0).map(s => new Promise(resolve => s.close(resolve)))); };
  try {
    for (const port of Object.values(plan.portsToCheck(ports))) {
      for (const host of ['127.0.0.1', '::1']) {
        const server = makeServer();
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen({ port, host, exclusive: true, ipv6Only: host === '::1' }, resolve);
        });
        held.push(server);
      }
    }
    return release;
  } catch (e) { await release(); throw new Error(`Reserved/occupied port refusal: ${e.message}`); }
}
function processTable(run = execFileSync) {
  const output = run('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,lstart=,comm='], { encoding: 'utf8', timeout: 3000 });
  const rows = new Map();
  for (const line of output.split('\n').filter(l => l.trim())) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/.exec(line);
    requireThat(m, 'Cannot parse process ownership');
    rows.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), lstart: m[4], comm: m[5] });
  }
  return rows;
}
function listenerPids(port, run = execFileSync) {
  try { return run('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 3000 }).trim().split(/\s+/).filter(Boolean).map(Number); }
  catch (e) { if (e.status === 1 && !String(e.stdout || '').trim() && !String(e.stderr || '').trim()) return []; throw e; }
}
// S-871 P12: the supervisor's interpreter and its kernel identity. /usr/bin/python3 is the CLT xcrun shim: it adds
// SDKROOT/CPATH/LIBRARY_PATH/MANPATH to the env the app inherits (the app's contract refuses unreviewed env keys), and its
// sys.executable (CLT usr/bin/python3) never equals the kernel's exec path. So the supervisor is started by the reviewed,
// hash-pinned launcher itself (release-smoke-python-identity.json, verified before every spawn), and ownership is exact
// string equality, no path resolution: the kernel's exec path (ps comm) is the pinned Python.app executable the launcher
// execs in the same pid, and the supervisor's own sys.executable is the pinned launcher. Anything else refuses.
function supervisorExecutableMatches(comm, reported, identity) {
  return typeof comm === 'string' && typeof reported === 'string' &&
    comm === identity.executable.path && reported === identity.launcher.path;
}
function launch(session, { spawnProcess = spawn, table = processTable, listeners = listenerPids, sleep = pause,
  python = () => pythonToolchain.verify() } = {}) {
  // Refuse before any spawn if the reviewed interpreter chain drifted (hash, owner, mode).
  const pythonIdentity = python();
  const fd = fs.openSync(path.join(session.control, 'process.log'), 'wx', 0o600);
  let child;
  // D-690: smokeAppArgs adds the smoke-only Chromium switch (--no-sandbox) as an APP argument, after the executable,
  // inside the unchanged outer profile. Never an argument of sandbox-exec or the supervisor.
  // S-871 P12: -B (interpreter flag, not env): with HOME = the owned runtime home, CLT Python writes its bytecode cache to
  // home/Library/Caches/com.apple.python before the app starts, and the app's readSmokeContract refuses any directory
  // beyond the reviewed initial layout. The controls set PYTHONDONTWRITEBYTECODE=1; the smoke cannot, because the app
  // inherits the supervisor's env and its contract allows only the reviewed keys.
  try { child = spawnProcess('/usr/bin/sandbox-exec', ['-f', session.profile, pythonIdentity.launcher.path, '-B', session.supervisor,
    session.contract.nonce, session.executable, ...smokeAppArgs(session.contract.paths)], {
    env: session.env, cwd: session.runtime, detached: true, stdio: ['pipe', fd, fd, 'pipe'], shell: false,
  }); } finally { fs.closeSync(fd); }
  let failure; let root; let appPid; let stopped = false; let buffer = '';
  const messages = new Map();
  const channelProtocol = protocol(session.contract.nonce, child.pid);
  child.on('error', e => { failure = e; });
  child.stdin.on('error', e => { failure = e; });
  child.stdio[3].on('data', bytes => {
    try {
      buffer += bytes; requireThat(buffer.length < 16384, 'Supervisor channel oversized');
      while (buffer.includes('\n')) {
        const end = buffer.indexOf('\n'); const m = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        channelProtocol.accept(m);
        messages.set(m.kind, m);
      }
    } catch (e) { failure = e; }
  });
  async function wait(kind, signal) {
    for (let i = 0; i < 100; i++) {
      signal?.throwIfAborted(); if (failure) throw failure;
      if (messages.has(kind)) return messages.get(kind);
      requireThat(child.exitCode === null && child.signalCode === null, 'Supervisor exited before acknowledgement');
      await sleep(100);
    }
    throw new Error('Supervisor handshake timeout');
  }
  return {
    child,
    get appExit() { return channelProtocol.appExit; },
    assertRunning() {
      if (failure) throw failure;
      requireThat(!channelProtocol.appExit, `Supervised app exited: returnCode=${channelProtocol.appExit?.returnCode}`);
      requireThat(child.exitCode === null && child.signalCode === null, 'Supervisor exited');
    },
    async ready(signal) {
      const m = await wait('ready', signal); const row = table().get(child.pid);
      requireThat(row && row.ppid === process.pid && row.pgid === child.pid && m.pgid === child.pid && m.sid === child.pid && supervisorExecutableMatches(row.comm, m.executable, pythonIdentity), 'Supervisor ownership mismatch');
      root = { ...row }; signal?.throwIfAborted();
      child.stdin.write(`START ${session.contract.nonce}\n`);
      appPid = (await wait('started', signal)).appPid;
      requireThat(Number.isSafeInteger(appPid) && appPid > 1 && appPid !== child.pid, 'Invalid supervised app PID');
      this.assertRunning();
    },
    assertIdentity(ack) {
      if (failure) throw failure;
      requireThat(!channelProtocol.appExit, 'Supervised app exited');
      const rows = table(), leader = rows.get(child.pid), app = rows.get(appPid), core = rows.get(ack.corePid);
      requireThat(root && leader && leader.lstart === root.lstart && leader.comm === root.comm && leader.pgid === child.pid, 'Supervisor identity lost');
      requireThat(ack.pid === appPid && app && app.pgid === child.pid && app.comm === session.executable, 'No owned packaged app');
      requireThat(core && core.pgid === child.pid && core.comm === session.contract.engine.executable, 'No owned packaged core');
      for (const [port, pid] of [[session.contract.ports.api, appPid], [session.contract.ports.engine, core.pid], [session.contract.ports.mcp, appPid]]) {
        const owners = [...new Set(listeners(port))]; requireThat(owners.length === 1 && owners[0] === pid, 'Port owner mismatch');
      }
      requireThat(![...rows.values()].some(r => r.pgid === child.pid && /sas-audio-engine|sas-plugin-host/.test(r.comm)), 'Legacy process present');
    },
    async stop() {
      if (stopped) return;
      // No SIGSTOP + fallible inspection, no external PID/group signalling. The live supervisor
      // kills its own kernel group via its private control pipe even if all app discovery failed.
      if (!child.stdin.destroyed) child.stdin.end(`STOP ${session.contract.nonce}\n`);
      for (let i = 0; i < 100; i++) {
        if (child.exitCode !== null || child.signalCode !== null) {
          const rows = table(); // inspection failure refuses success, but STOP has already run
          const leader = rows.get(child.pid);
          const reused = root && leader && (leader.lstart !== root.lstart || leader.comm !== root.comm);
          const remain = [...rows.values()].filter(r => r.pgid === child.pid);
          requireThat(reused || remain.length === 0, 'Owned group survived supervisor exit');
          stopped = true; return;
        }
        await sleep(100);
      }
      throw new Error('Supervisor cleanup incomplete; no passing receipt');
    },
  };
}
function validateAck(ack, c) {
  requireThat(ack?.schema === 1 && ack.nonce === c.nonce && ack.status === 'ready' && ack.packaged === true, 'Missing/stale packaged bootstrap acknowledgement');
  requireThat(sameDescriptor(ack.metadataHelper, c.metadataHelper), 'Bootstrap metadata helper mismatch');
  requireThat(ack.engine?.kind === 'core' && ack.engine.selection === 'default' && ack.engine.executable === c.engine.executable, 'Default Rust bootstrap not proved');
  requireThat(Number.isSafeInteger(ack.pid) && ack.pid > 1 && Number.isSafeInteger(ack.corePid) && ack.corePid > 1 && ack.corePid !== ack.pid, 'Invalid bootstrap PIDs');
  for (const [key, value] of Object.entries(c.paths)) requireThat(ack.paths?.[key] === value, `Bootstrap path mismatch: ${key}`);
  for (const [key, value] of Object.entries(c.ports)) requireThat(ack.ports?.[key] === value, `Bootstrap port mismatch: ${key}`);
  for (const [key, value] of Object.entries(c.policy)) requireThat(ack.policy?.[key] === value, `Bootstrap policy not enforced: ${key}`);
}
module.exports = { supervisorExecutableMatches, SMOKE_SCRATCH_BASE, smokeScratchParent, smokeScratch, privateAncestors, requireThat, inside, canonical, portsFor, profileFor, prepare, reservePorts, processTable, listenerPids, launch, validateAck };
