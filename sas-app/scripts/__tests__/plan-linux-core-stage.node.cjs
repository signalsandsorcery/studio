const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { sha256 } = require('../rust-release-contract');
const { planLinuxCoreStage } = require('../plan-linux-core-stage');
const { readLinuxCoreBuildInventory } = require('../read-linux-core-build-inventory');
const { execFileSync } = require('node:child_process');
const { CODEC_PATH } = require('../linux-protocol-kinds');

const target = 'x86_64-unknown-linux-gnu';
const studioCommit = 'f'.repeat(40);
const layout = { wireRevision: '4.0', childPageBytes: 16384, frameHeaderBytes: 24 };
const corePath = 'sas-core/x86_64/sas-core';
const buildIdPath = 'sas-core/x86_64/sas-core.build-id';
const hostPath = 'sas-core/x86_64/sas-host-child';
// #526: the core's protocol table and a host table covering it (a superset: a host from a newer proto).
const CORE_KINDS = [['hello', 1], ['chain.load', 16], ['chain.finalizeRender', 36]];
const HOST_KINDS = [...CORE_KINDS, ['chain.prepareFresh', 37]];
const CODEC_SOURCE = [
  '//! fixture', 'pub mod kind {', '    /// `hello`.', '    pub const HELLO: u16 = 1;', '    pub const CHAIN_LOAD: u16 = 16;',
  '    pub const CHAIN_FINALIZE_RENDER: u16 = 36;', '}', '', '/// Every frame kind.',
  'pub const KINDS: &[(&str, u16)] = &[', '    ("hello", kind::HELLO),', '    ("chain.load", kind::CHAIN_LOAD),',
  '    ("chain.finalizeRender", kind::CHAIN_FINALIZE_RENDER),', '];', '',
].join('\n');
const protocol = (commit, kinds) => ({ source: CODEC_PATH, commit, sourceSha256: '6'.repeat(64), kinds: structuredClone(kinds) });

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-plan-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const inputs = Object.fromEntries(['coreBin', 'coreBuildId', 'hostBin', 'coreInventory', 'hostInventory']
    .map(name => [name, path.join(dir, name)]));
  const buildId = `${'1'.repeat(12)}-20261129T234847Z`;
  const sourceId = '3'.repeat(64);
  const elf = fs.readFileSync('/bin/true');
  const coreBytes = Buffer.concat([elf, Buffer.from(`\nsas-guard build: production\n${buildId}\nchain.loadchain.finalizeRender\n`)]);
  const hostBytes = Buffer.concat([elf, Buffer.from(`\n${sourceId}\nchain.loadchain.finalizeRenderchain.prepareFresh\n`)]);
  const sidecar = Buffer.from(buildId + '\n');
  fs.writeFileSync(inputs.coreBin, coreBytes, { mode: 0o755 });
  fs.writeFileSync(inputs.hostBin, hostBytes, { mode: 0o755 });
  fs.writeFileSync(inputs.coreBuildId, sidecar, { mode: 0o644 });
  const coreBuild = {
    target, commit: '1'.repeat(40), lockSha256: '4'.repeat(64), profile: 'production',
    buildId, buildIdSha256: sha256(sidecar),
    elf: { machine: 62, sha256: sha256(coreBytes), bytes: coreBytes.length },
    protocol: protocol('1'.repeat(40), CORE_KINDS),
  };
  const hostBuild = {
    kind: 'summoner-linux-build-inventory', target, profile: 'release', checkoutHead: '2'.repeat(40),
    sourceTree: '9'.repeat(40), lockSha256: '5'.repeat(64),
    cargoFeatures: { 'summoner-host': ['release-loading'], summoner_sys: ['editor', 'release-loading', 'vst3'] },
    elf: { machine: 62, sha256: sha256(hostBytes), bytes: hostBytes.length, sourceId, relativePath: 'summoner-host' },
    protocol: protocol('7'.repeat(40), HOST_KINDS),
  };
  const selected = {
    target, studioCommit, layout: { ...layout },
    core: { ...coreBuild, elf: { ...coreBuild.elf, installedPath: corePath }, buildIdPath },
    hostChild: {
      commit: hostBuild.checkoutHead, profile: hostBuild.profile, lockSha256: hostBuild.lockSha256,
      sourceTree: hostBuild.sourceTree, corePin: '7'.repeat(40), cargoFeatures: structuredClone(hostBuild.cargoFeatures),
      elf: { ...hostBuild.elf, installedPath: hostPath },
    },
  };
  function seal(inventory, role, file) {
    const json = JSON.stringify(inventory) + '\n';
    fs.writeFileSync(file, json);
    role.inventorySha256 = sha256(json);
  }
  const sealCore = () => seal(coreBuild, selected.core, inputs.coreInventory);
  const sealHost = () => seal(hostBuild, selected.hostChild, inputs.hostInventory);
  sealCore();
  sealHost();
  const args = { target: 'linux-x64', studioCommit, selections: { 'linux-x64': selected }, inputs };
  return { args, inputs, selected, coreBuild, hostBuild, sealCore, sealHost, dir };
}

test('returns the same exact planned files and does not stage or mint a receipt', t => {
  const f = fixture(t);
  const inventoryBefore = fs.readdirSync(f.dir).sort();
  const plan = planLinuxCoreStage(f.args);
  assert.deepEqual(plan, planLinuxCoreStage(f.args));
  assert.deepEqual(plan.files.map(({ path, mode }) => [path, mode]), [[corePath, 0o755], [buildIdPath, 0o644], [hostPath, 0o755]]);
  assert.deepEqual(Object.keys(plan.hashes), [corePath, buildIdPath, hostPath]);
  for (const file of plan.files) assert.equal(plan.hashes[file.path], sha256(fs.readFileSync(file.source)));
  assert.equal(plan.kind, 'linux-core-stage-plan');
  assert.ok(!('complete' in plan));
  assert.deepEqual(fs.readdirSync(f.dir).sort(), inventoryBefore);
});

test('accepts a host table that covers the core table and carries more (a newer proto)', t => {
  const f = fixture(t);
  assert.ok(f.hostBuild.protocol.kinds.length > f.coreBuild.protocol.kinds.length);
  assert.equal(planLinuxCoreStage(f.args).kind, 'linux-core-stage-plan');
});

const refusals = [
  ['wrong target', f => { f.args.target = 'darwin-arm64'; }, /target selection/],
  ['missing target entry', f => { f.args.selections = {}; }, /target selection/],
  ['wrong consumer revision', f => { f.args.studioCommit = '0'.repeat(40); }, /Studio revision/],
  ['wrong layout', f => { f.selected.layout.childPageBytes = 8192; }, /wire layout/],
  ['wrong installed path', f => { f.selected.core.elf.installedPath = 'elsewhere/sas-core'; }, /resource layout/],
  ['missing host inventory', f => { f.args.inputs.hostInventory = undefined; }, /Missing Host inventory/],
  ['changed inventory bytes', f => { fs.appendFileSync(f.inputs.hostInventory, ' '); }, /Host inventory differs/],
  ['incompatible core profile', f => { f.coreBuild.profile = 'lab'; f.sealCore(); }, /production profile/],
  ['dev-fenced host', f => { f.hostBuild.devFence = '/synthetic/lab'; f.sealHost(); }, /without a dev fence/],
  ['wrong host features', f => { f.hostBuild.cargoFeatures.summoner_sys.push('lab-deaths'); f.sealHost(); }, /release-loading/],
  ['wrong source tree', f => { f.hostBuild.sourceTree = '0'.repeat(40); f.sealHost(); }, /Host source tree/],
  ['wrong core lock', f => { f.coreBuild.lockSha256 = '0'.repeat(64); f.sealCore(); }, /Core source or lock/],
  ['wrong embedded host source ID', f => {
    f.hostBuild.elf.sourceId = f.selected.hostChild.elf.sourceId = '0'.repeat(64);
    f.sealHost();
  }, /embedded source ID/],
  ['changed executable bytes', f => { fs.appendFileSync(f.inputs.hostBin, 'changed'); }, /host-child bytes differ/],
  ['wrong machine despite aligned digests', f => {
    const bytes = fs.readFileSync(f.inputs.hostBin);
    bytes.writeUInt16LE(183, 18);
    fs.writeFileSync(f.inputs.hostBin, bytes);
    f.hostBuild.elf.sha256 = f.selected.hostChild.elf.sha256 = sha256(bytes);
    f.sealHost();
  }, /Linux x86-64 ELF/],
  ['different core build ID despite aligned sidecar digests', f => {
    const bytes = Buffer.from(`${'1'.repeat(12)}-20261129T123456Z\n`);
    fs.writeFileSync(f.inputs.coreBuildId, bytes);
    f.coreBuild.buildIdSha256 = f.selected.core.buildIdSha256 = sha256(bytes);
    f.coreBuild.buildId = f.selected.core.buildId = bytes.toString().trim();
    f.sealCore();
  }, /build-ID sidecar/],
  ['a core inventory without its protocol table', f => { delete f.coreBuild.protocol; f.sealCore(); },
    /Linux core inventory lacks its protocol kinds/],
  ['a host inventory with an empty protocol table', f => { f.hostBuild.protocol.kinds = []; f.sealHost(); },
    /Linux host inventory lacks its protocol kinds/],
  ['a protocol table not from the codec source', f => { f.hostBuild.protocol.source = 'src/lib.rs'; f.sealHost(); },
    /Linux host inventory lacks its protocol kinds/],
  ['a malformed protocol entry', f => { f.coreBuild.protocol.kinds.push(['chain.park', '34']); f.sealCore(); },
    /Linux core inventory lacks its protocol kinds/],
  ['a host table without a kind its core uses', f => {
    f.hostBuild.protocol.kinds = f.hostBuild.protocol.kinds.filter(k => k[0] !== 'chain.finalizeRender');
    f.sealHost();
  }, /Linux host lacks protocol kinds its core uses: chain\.finalizeRender/],
  ['a host table whose code for a kind differs from the core', f => {
    f.hostBuild.protocol.kinds = f.hostBuild.protocol.kinds.map(k => (k[0] === 'chain.load' ? ['chain.load', 17] : k));
    f.sealHost();
  }, /codes differ from its core's: chain\.load \(core 16, host 17\)/],
  ['a host table from another commit than the selected child core pin', f => {
    f.hostBuild.protocol.commit = '8'.repeat(40);
    f.sealHost();
  }, /not from the selected child core pin/],
  ['a selection without the child core pin', f => { delete f.selected.hostChild.corePin; },
    /not from the selected child core pin/],
  ['a core table from another commit', f => { f.coreBuild.protocol.commit = '8'.repeat(40); f.sealCore(); },
    /not from the core commit/],
  ['a listed kind its executable does not carry', f => {
    f.hostBuild.protocol.kinds.push(['chain.ghostKind', 99]);
    f.sealHost();
  }, /Linux host executable lacks protocol kinds its inventory lists: chain\.ghostKind/],
  ['missing sidecar after executable checks', f => {
    f.inputs.coreBuildId = path.join(f.dir, 'missing');
  }, /ENOENT/],
];
for (const [name, change, expected] of refusals) {
  test(`refuses ${name} without creating staging files`, t => {
    const f = fixture(t);
    change(f);
    const before = fs.readdirSync(f.dir).sort();
    assert.throws(() => planLinuxCoreStage(f.args), expected);
    assert.deepEqual(fs.readdirSync(f.dir).sort(), before);
  });
}

function coreBuildCapture(t) {
  const f = fixture(t);
  const checkout = path.join(f.dir, 'core');
  const targetDir = path.join(f.dir, 'target-production');
  const artifact = path.join(targetDir, 'release/sas-core');
  const sidecar = artifact + '.build-id';
  const cargoMessages = path.join(f.dir, 'cargo.jsonl');
  for (const dir of ['tools', 'crates/sas-core', 'crates/summoner-proto/src']) fs.mkdirSync(path.join(checkout, dir), { recursive: true });
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  const lock = 'synthetic cargo lock\n';
  const recipe = 'synthetic reviewed recipe\n';
  fs.writeFileSync(path.join(checkout, 'Cargo.lock'), lock);
  fs.writeFileSync(path.join(checkout, 'tools/build-production.sh'), recipe);
  const manifest = path.join(checkout, 'crates/sas-core/Cargo.toml');
  fs.writeFileSync(manifest, '[package]\nname = "sas-core"\n');
  // #526: the verifier reads the protocol table from codec.rs as committed at the captured commit (a real git commit).
  fs.writeFileSync(path.join(checkout, CODEC_PATH), CODEC_SOURCE);
  const git = (...a) => execFileSync('git', ['-C', checkout, '-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid',
    '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  const head = git('rev-parse', 'HEAD');
  const buildId = `${head.slice(0, 12)}-20261129T234847Z`;
  const exe = Buffer.concat([fs.readFileSync('/bin/true'),
    Buffer.from(`\n${buildId}\nsas-guard build: production (S-469 C-1 D-292, C-3 D-293)\nchain.loadchain.finalizeRender\n`)]);
  fs.writeFileSync(artifact, exe, { mode: 0o755 });
  fs.writeFileSync(sidecar, buildId + '\n');
  const expected = { commit: head, lockSha256: sha256(lock), recipeSha256: sha256(recipe) };
  const capture = {
    source: { ...expected, root: checkout, cleanBefore: true, cleanAfter: true },
    invocation: {
      rustcHost: target, targetDir, buildId,
      argv: ['cargo', 'build', '--release', '--locked', '--offline', '-p', 'sas-core', '--features', 'production',
        '--target-dir', targetDir, '--message-format=json-render-diagnostics'],
    },
    outputs: { elfSha256: sha256(exe), buildIdSha256: sha256(buildId + '\n') },
  };
  const artifactMessage = {
    reason: 'compiler-artifact',
    manifest_path: manifest,
    target: { name: 'sas-core', kind: ['bin'] },
    executable: artifact,
    profile: { opt_level: '3', debug_assertions: false, test: false },
    features: ['production'],
    fresh: false,
  };
  const finished = { reason: 'build-finished', success: true };
  function sealMessages() {
    const bytes = [artifactMessage, finished].map(event => JSON.stringify(event)).join('\n') + '\n';
    fs.writeFileSync(cargoMessages, bytes);
    capture.outputs.cargoMessagesSha256 = sha256(bytes);
  }
  sealMessages();
  return { ...f, artifact, sidecar, artifactMessage, finished, sealMessages, checkout, git,
    adapterArgs: { capture, expected, cargoMessages } };
}

test('uses same-run producer capture as the reviewed planner core input', t => {
  const f = coreBuildCapture(t);
  const inventory = readLinuxCoreBuildInventory(f.adapterArgs);
  assert.deepEqual(inventory, readLinuxCoreBuildInventory(f.adapterArgs));
  const json = JSON.stringify(inventory) + '\n';
  fs.writeFileSync(f.inputs.coreInventory, json);
  f.inputs.coreBin = f.artifact;
  f.inputs.coreBuildId = f.sidecar;
  const core = f.selected.core;
  f.selected.core = { ...core, ...inventory, inventorySha256: sha256(json),
    elf: { ...inventory.elf, installedPath: corePath } };
  assert.deepEqual(inventory.protocol.kinds, CORE_KINDS);
  assert.equal(inventory.protocol.commit, inventory.commit);
  assert.equal(inventory.protocol.sourceSha256, sha256(CODEC_SOURCE));
  const plan = planLinuxCoreStage(f.args);
  assert.equal(plan.hashes[corePath], inventory.elf.sha256);
  assert.equal(plan.hashes[buildIdPath], inventory.buildIdSha256);
  assert.ok(!('complete' in plan));
});

for (const [name, change, expected] of [
  ['stale sidecar', f => {
    const stale = `${'1'.repeat(12)}-20261129T123456Z\n`;
    fs.writeFileSync(f.sidecar, stale);
    f.adapterArgs.capture.outputs.buildIdSha256 = sha256(stale);
  }, /Build ID differs/],
  ['post-capture executable substitution', f => { fs.appendFileSync(f.artifact, 'different bytes'); }, /sas-core bytes differ/],
  ['artifact from a different Cargo output', f => {
    f.artifactMessage.executable = f.artifact + '.other';
    f.sealMessages();
  }, /fresh successful production/],
  ['missing recipe identity', f => { delete f.adapterArgs.capture.source.recipeSha256; }, /producer identity/],
  ['dirty source identity', f => { f.adapterArgs.capture.source.cleanAfter = false; }, /producer identity/],
  ['recipe changed on disk', f => {
    fs.appendFileSync(path.join(f.adapterArgs.capture.source.root, 'tools/build-production.sh'), '# changed');
  }, /producer script bytes differ/],
  ['a different build command', f => {
    f.adapterArgs.capture.invocation.argv.splice(3, 1);
  }, /Wrong guarded production invocation/],
  ['uncommitted Cargo run', f => { f.finished.success = false; f.sealMessages(); }, /fresh successful production/],
  ['reused Cargo artifact', f => { f.artifactMessage.fresh = true; f.sealMessages(); }, /fresh successful production/],
  ['lab Cargo features', f => { f.artifactMessage.features = []; f.sealMessages(); }, /fresh successful production/],
  ['a checkout whose HEAD is not the captured commit (source-commit mismatch)', f => {
    fs.writeFileSync(path.join(f.checkout, 'later.txt'), 'later\n');
    f.git('add', 'later.txt');
    f.git('commit', '-q', '-m', 'later');
  }, /source-commit mismatch/],
]) {
  test(`core capture refuses ${name}`, t => {
    const f = coreBuildCapture(t);
    change(f);
    assert.throws(() => readLinuxCoreBuildInventory(f.adapterArgs), expected);
  });
}
