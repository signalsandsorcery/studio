const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { regular, sha256 } = require('./rust-release-contract');

const target = 'x86_64-pc-windows-msvc';
const layout = { wireRevision: '4.0', childPageBytes: 16384, frameHeaderBytes: 24 };
const corePath = 'sas-core/win32-x64/sas-core.exe';
const buildIdPath = 'sas-core/win32-x64/sas-core.exe.build-id';
const hostPath = 'sas-core/win32-x64/sas-host-child.exe';
const launcherPath = 'sas-core/win32-x64/sas-core-launch.exe';
const commit = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;

/**
 * An x86-64 PE32+ executable image (not a DLL): `MZ`, the `PE\0\0` signature at e_lfanew, machine 0x8664, the
 * executable-image characteristic set and the DLL one clear, the optional header's PE32+ magic.
 */
function isPeX64Executable(bytes) {
  if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return false;
  const pe = bytes.readUInt32LE(0x3c);
  if (pe + 26 > bytes.length || bytes.readUInt32LE(pe) !== 0x00004550) return false;
  const characteristics = bytes.readUInt16LE(pe + 22);
  return bytes.readUInt16LE(pe + 4) === 0x8664 && (characteristics & 0x0002) !== 0 &&
    (characteristics & 0x2000) === 0 && bytes.readUInt16LE(pe + 24) === 0x020b;
}

function executable(file, pinned, name) {
  const bytes = regular(file);
  if (!isPeX64Executable(bytes)) throw new Error(`Expected an x86-64 Windows executable: ${name}`);
  if (!digest.test(pinned?.sha256 || '') || sha256(bytes) !== pinned.sha256) {
    throw new Error(`${name} bytes differ from the selection`);
  }
  return bytes;
}

/**
 * Validate the prebuilt Windows core and plugin host against the reviewed selection. The core is a production build
 * (tools/build-production.sh) whose build-ID sidecar names it; the host is the public summoner-host the child builds
 * (tools/build-windows-host.sh: its pinned commit, release-loading, the floor equal to the core's). This plan neither
 * stages files nor establishes their provenance: the selection is reviewed, and the writer re-hashes what it copies.
 */
function planWindowsCoreStage({ target: requested, studioCommit, selections, inputs = {} }) {
  const selected = selections?.['win32-x64'];
  if (requested !== 'win32-x64' || !selected || selected.target !== target) {
    throw new Error('Missing or unsupported Windows x64 target selection');
  }
  if (!commit.test(studioCommit || '') || selected.studioCommit !== studioCommit ||
      !isDeepStrictEqual(selected.layout, layout)) {
    throw new Error('Windows selection differs from the Studio revision or supported wire layout');
  }
  const { core, hostChild, launcher } = selected;
  if (core?.pe?.installedPath !== corePath || core?.buildIdPath !== buildIdPath ||
      hostChild?.pe?.installedPath !== hostPath || launcher?.pe?.installedPath !== launcherPath) {
    throw new Error('Windows selection differs from the Studio resource layout');
  }
  if (!commit.test(core.commit || '') || core.profile !== 'production') {
    throw new Error('Windows core must be a production build of a named commit');
  }
  if (!commit.test(hostChild.commit || '') || !commit.test(hostChild.summonerCommit || '') ||
      hostChild.profile !== 'release' || !isDeepStrictEqual(hostChild.cargoFeatures, ['release-loading'])) {
    throw new Error('Windows host must be the shipped release-loading summoner-host of named commits');
  }
  // The engine owner's launcher (sas-engine-core crates/core-launch): built by tools/build-production.sh with the core,
  // from the same commit.
  if (launcher.commit !== core.commit) throw new Error('Windows launcher must come from the core commit');
  const { coreBin, coreBuildId, hostBin, launcherBin } = inputs;
  const launcherBytes = executable(launcherBin, launcher.pe, 'sas-core-launch.exe');
  if (launcherBytes.includes('sas-guard build:')) throw new Error('Windows launcher carries a guard build marker');
  const coreBytes = executable(coreBin, core.pe, 'sas-core.exe');
  const hostBytes = executable(hostBin, hostChild.pe, 'sas-host-child.exe');
  if (hostBytes.includes('sas-guard build: lab')) throw new Error('Windows host carries a lab guard');
  const sidecar = regular(coreBuildId);
  const id = sidecar.toString().trim();
  const idPattern = new RegExp(`^${core.commit.slice(0, 12)}-\\d{8}T\\d{6}Z$`);
  const sidecarHash = sha256(sidecar);
  if (!idPattern.test(id) || id !== core.buildId || sidecarHash !== core.buildIdSha256 ||
      !coreBytes.includes(id) || !coreBytes.includes('sas-guard build: production') ||
      coreBytes.includes('sas-guard build: lab')) {
    throw new Error('Invalid Windows core production marker or build-ID sidecar');
  }
  const files = [
    { source: path.resolve(coreBin), path: corePath, sha256: core.pe.sha256 },
    { source: path.resolve(coreBuildId), path: buildIdPath, sha256: sidecarHash },
    { source: path.resolve(hostBin), path: hostPath, sha256: hostChild.pe.sha256 },
    { source: path.resolve(launcherBin), path: launcherPath, sha256: launcher.pe.sha256 },
  ];
  return {
    kind: 'windows-core-stage-plan',
    target,
    studioCommit,
    layout: { ...layout },
    core: { commit: core.commit },
    hostChild: { commit: hostChild.commit, summonerCommit: hostChild.summonerCommit },
    hashes: Object.fromEntries(files.map(file => [file.path, file.sha256])),
    files,
  };
}

module.exports = { planWindowsCoreStage, isPeX64Executable, corePath, buildIdPath, hostPath, launcherPath };
