const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { regular, sha256 } = require('./rust-release-contract');
const { CODEC_PATH, checkHostCoversCore } = require('./linux-protocol-kinds');

const target = 'x86_64-unknown-linux-gnu';
const layout = { wireRevision: '4.0', childPageBytes: 16384, frameHeaderBytes: 24 };
// The plugin-host child the core pins (sas-host-child) enables summoner-sys's `editor` on every OS (on Linux its
// windows answer Unsupported), so its release build carries it.
const features = { 'summoner-host': ['release-loading'], summoner_sys: ['editor', 'release-loading', 'vst3'] };
const corePath = 'sas-core/x86_64/sas-core';
const buildIdPath = 'sas-core/x86_64/sas-core.build-id';
const hostPath = 'sas-core/x86_64/sas-host-child';
const commit = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;

function inventory(file, expected, name) {
  if (!file || !digest.test(expected || '')) throw new Error(`Missing ${name} inventory pin or input`);
  const bytes = regular(file);
  if (sha256(bytes) !== expected) throw new Error(`${name} inventory differs from selected SHA-256`);
  const result = JSON.parse(bytes.toString());
  if (result?.target !== target) throw new Error(`${name} inventory has wrong target`);
  return result;
}

function executable(file, expected, observed, name) {
  const bytes = regular(file);
  if (bytes.length < 20 || !bytes.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])) ||
      ![2, 3].includes(bytes.readUInt16LE(16)) || bytes.readUInt16LE(18) !== 62 ||
      !(fs.statSync(file).mode & 0o111) || expected?.machine !== 62 || observed?.machine !== 62) {
    throw new Error(`Expected executable Linux x86-64 ELF: ${name}`);
  }
  const hash = sha256(bytes);
  if (hash !== expected.sha256 || hash !== observed.sha256 || bytes.length !== observed.bytes) {
    throw new Error(`${name} bytes differ from selected inventory`);
  }
  return bytes;
}

/**
 * #526: the protocol table an inventory recorded (linux-protocol-kinds.js: summoner-proto's codec.rs at an exact
 * commit). Refused when absent, empty or malformed, or not from the codec source. Each dotted wire name must also be in
 * the binary's bytes, so the list cannot be swapped for another binary's (short undotted names such as `log` would
 * match anything, so the inventory pin alone guards them).
 */
function protocolKinds(build, bytes, name) {
  const protocol = build.protocol;
  const kinds = protocol && protocol.kinds;
  if (!protocol || protocol.source !== CODEC_PATH || !commit.test(protocol.commit || '') ||
      !digest.test(protocol.sourceSha256 || '') || !Array.isArray(kinds) || kinds.length === 0 ||
      !kinds.every(k => Array.isArray(k) && k.length === 2 && typeof k[0] === 'string' && Number.isInteger(k[1]))) {
    throw new Error(`Linux ${name} inventory lacks its protocol kinds`);
  }
  const absent = kinds.map(k => k[0]).filter(n => n.includes('.') && !bytes.includes(n));
  if (absent.length > 0) throw new Error(`Linux ${name} executable lacks protocol kinds its inventory lists: ${absent.join(', ')}`);
  return kinds;
}

function matchesInventory(selected, actual, name, keys) {
  if (!commit.test(selected.commit || '') || !digest.test(selected.lockSha256 || '') ||
      !keys.every(key => selected[key] === actual[key])) {
    throw new Error(`${name} source or lock differs from the selected revision`);
  }
}

/**
 * Validate prebuilt inputs for the explicit Linux tuple. The caller supplies the
 * independently reviewed selection. This plan neither stages files nor establishes
 * their provenance. A future writer must verify the hashes of the bytes it copies.
 */
function planLinuxCoreStage({ target: requested, studioCommit, selections, inputs = {} }) {
  const selected = selections?.['linux-x64'];
  if (requested !== 'linux-x64' || !selected || selected.target !== target) {
    throw new Error('Missing or unsupported Linux x64 target selection');
  }
  if (!commit.test(studioCommit || '') || selected.studioCommit !== studioCommit ||
      !isDeepStrictEqual(selected.layout, layout)) {
    throw new Error('Linux selection differs from the Studio revision or supported wire layout');
  }
  const { core, hostChild } = selected;
  if (core?.elf?.installedPath !== corePath || core?.buildIdPath !== buildIdPath ||
      hostChild?.elf?.installedPath !== hostPath) {
    throw new Error('Linux selection differs from the Studio resource layout');
  }
  const { coreBin, coreBuildId, hostBin } = inputs;
  const coreBuild = inventory(inputs.coreInventory, core?.inventorySha256, 'Core');
  const hostBuild = inventory(inputs.hostInventory, hostChild?.inventorySha256, 'Host');
  matchesInventory(core, coreBuild, 'Core', ['commit', 'lockSha256']);
  matchesInventory(hostChild, { ...hostBuild, commit: hostBuild.checkoutHead }, 'Host', ['commit', 'lockSha256']);
  if (!commit.test(hostChild.sourceTree || '') || hostBuild.sourceTree !== hostChild.sourceTree) {
    throw new Error('Host source tree differs from the selected revision');
  }
  if (core.profile !== 'production' || coreBuild.profile !== 'production') {
    throw new Error('Linux core must use the production profile');
  }
  if (hostBuild.kind !== 'summoner-linux-build-inventory' || hostChild.profile !== 'release' ||
      hostBuild.profile !== 'release' || hostBuild.devFence != null || hostChild.devFence != null ||
      !isDeepStrictEqual(hostBuild.cargoFeatures, features) ||
      !isDeepStrictEqual(hostChild.cargoFeatures, features)) {
    throw new Error('Linux host must use the shipped release-loading build without a dev fence');
  }
  const coreBytes = executable(coreBin, core.elf, coreBuild.elf, 'sas-core');
  const hostBytes = executable(hostBin, hostChild.elf, hostBuild.elf, 'sas-host-child');
  // #526: the host's protocol table covers the core's, every kind with the same code (a host from an older proto
  // fails at its first use of a newer kind, e.g. every hosted render refused without chain.finalizeRender). The core's
  // table is the one at its commit: a core whose inventory names another commit is refused.
  const coreKinds = protocolKinds(coreBuild, coreBytes, 'core');
  if (coreBuild.protocol.commit !== core.commit) throw new Error('Linux core protocol table is not from the core commit');
  const hostKinds = protocolKinds(hostBuild, hostBytes, 'host');
  // The host's table is from the child's sas-engine-core pin the selection names (hostChild.corePin), not just the
  // one its producer and the inventory pin vouch for.
  if (!commit.test(hostChild.corePin || '') || hostBuild.protocol.commit !== hostChild.corePin) {
    throw new Error('Linux host protocol table is not from the selected child core pin');
  }
  checkHostCoversCore(coreKinds, hostKinds);
  const sourceId = hostChild.elf.sourceId;
  if (!digest.test(sourceId || '') || hostBuild.elf.sourceId !== sourceId || !hostBytes.includes(sourceId)) {
    throw new Error('Linux host embedded source ID differs from selected inventory');
  }
  const sidecar = regular(coreBuildId);
  const id = sidecar.toString().trim();
  const idPattern = new RegExp(`^${core.commit.slice(0, 12)}-\\d{8}T\\d{6}Z$`);
  const sidecarHash = sha256(sidecar);
  if (!idPattern.test(id) || id !== core.buildId || id !== coreBuild.buildId ||
      sidecarHash !== core.buildIdSha256 || sidecarHash !== coreBuild.buildIdSha256 ||
      !coreBytes.includes(id) || !coreBytes.includes('sas-guard build: production') ||
      coreBytes.includes('sas-guard build: lab')) {
    throw new Error('Invalid Linux core production marker or build-ID sidecar');
  }

  const files = [
    { source: path.resolve(coreBin), path: corePath, mode: 0o755, sha256: core.elf.sha256 },
    { source: path.resolve(coreBuildId), path: buildIdPath, mode: 0o644, sha256: sidecarHash },
    { source: path.resolve(hostBin), path: hostPath, mode: 0o755, sha256: hostChild.elf.sha256 },
  ];
  return {
    kind: 'linux-core-stage-plan',
    target,
    studioCommit,
    layout: { ...layout },
    core: { commit: core.commit },
    hostChild: { commit: hostChild.commit },
    hashes: Object.fromEntries(files.map(file => [file.path, file.sha256])),
    files,
  };
}

module.exports = { planLinuxCoreStage };
