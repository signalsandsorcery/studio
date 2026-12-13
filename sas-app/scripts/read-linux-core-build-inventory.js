const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { regular, sha256 } = require('./rust-release-contract');
const { protocolAtCommit } = require('./linux-protocol-kinds');

const target = 'x86_64-unknown-linux-gnu';
const commit = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const productionMarker = 'sas-guard build: production (S-469 C-1 D-292, C-3 D-293)';
const labMarker = 'sas-guard build: lab';

function verifiedRead(file, expected, label) {
  if (!digest.test(expected || '')) throw new Error(`Missing captured ${label} digest`);
  const bytes = regular(file);
  if (sha256(bytes) !== expected) throw new Error(`${label} bytes differ from this build capture`);
  return bytes;
}

/**
 * Convert a same-run capture from the guarded build into #311's core inventory.
 * A capture records evidence, not approval. It must come from the reviewed
 * producer that held the checkout and build directory throughout that run.
 */
function readLinuxCoreBuildInventory({ capture, expected, cargoMessages }) {
  const { source, invocation, outputs } = capture;
  if (!commit.test(expected?.commit || '') || !digest.test(expected?.lockSha256 || '') ||
      !digest.test(expected?.recipeSha256 || '') || source?.cleanBefore !== true || source.cleanAfter !== true ||
      source.commit !== expected.commit || source.lockSha256 !== expected.lockSha256 ||
      source.recipeSha256 !== expected.recipeSha256) {
    throw new Error('Missing or incompatible core source, lock or producer identity');
  }
  if (typeof source.root !== 'string' || !path.isAbsolute(source.root) ||
      typeof invocation?.targetDir !== 'string' || !path.isAbsolute(invocation.targetDir) ||
      invocation.rustcHost !== target) throw new Error('Expected a native Linux x86-64 core build');
  verifiedRead(path.join(source.root, 'Cargo.lock'), source.lockSha256, 'Cargo.lock');
  verifiedRead(path.join(source.root, 'tools/build-production.sh'), source.recipeSha256, 'producer script');

  const argv = [
    'cargo', 'build', '--release', '--locked', '--offline', '-p', 'sas-core', '--features', 'production',
    '--target-dir', invocation.targetDir, '--message-format=json-render-diagnostics',
  ];
  if (!isDeepStrictEqual(invocation.argv, argv)) throw new Error('Wrong guarded production invocation');
  const binary = path.join(invocation.targetDir, 'release/sas-core');
  const buildIdFile = binary + '.build-id';
  const manifest = path.join(source.root, 'crates/sas-core/Cargo.toml');
  const messages = verifiedRead(cargoMessages, outputs?.cargoMessagesSha256, 'Cargo messages');
  const events = messages.toString().trim().split('\n').map(line => JSON.parse(line));
  const completed = events.filter(event => event.reason === 'build-finished');
  const artifacts = events.filter(event => event.reason === 'compiler-artifact' &&
    event.manifest_path === manifest && event.target?.name === 'sas-core' && event.target.kind?.includes('bin'));
  const artifact = artifacts[0];
  if (completed.length !== 1 || completed[0] !== events.at(-1) || completed[0].success !== true ||
      artifacts.length !== 1 || artifact.executable !== binary || artifact.fresh !== false ||
      !Array.isArray(artifact.features) || !artifact.features.includes('production') || artifact.features.includes('lab-death') ||
      artifact.profile?.test !== false || artifact.profile.debug_assertions !== false ||
      !/^[123sz]$/.test(artifact.profile.opt_level || '')) {
    throw new Error('Cargo did not report a fresh successful production sas-core executable');
  }

  const bytes = verifiedRead(binary, outputs.elfSha256, 'sas-core');
  if (bytes.includes(labMarker) || !bytes.includes(productionMarker)) {
    throw new Error('Core executable does not carry the production guard');
  }
  const sidecar = verifiedRead(buildIdFile, outputs.buildIdSha256, 'sas-core.build-id');
  const buildId = invocation.buildId;
  if (typeof buildId !== 'string' ||
      !new RegExp(`^${source.commit.slice(0, 12)}-\\d{8}T\\d{6}Z$`).test(buildId) ||
      !sidecar.equals(Buffer.from(buildId + '\n')) || !bytes.includes(buildId)) {
    throw new Error('Build ID differs between the producer, sidecar and executable');
  }
  if (bytes.length < 20 || !bytes.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])) ||
      ![2, 3].includes(bytes.readUInt16LE(16)) || bytes.readUInt16LE(18) !== 62 ||
      !(fs.statSync(binary).mode & 0o111)) throw new Error('Expected a Linux x86-64 executable ELF');
  const programHeaders = execFileSync('readelf', ['--program-headers', '--wide', binary],
    { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (!programHeaders.includes('[Requesting program interpreter: /lib64/ld-linux-x86-64.so.2]')) {
    throw new Error('Core ELF does not declare the Linux x86-64 glibc loader');
  }

  // #526: the protocol table this core compiled in, from summoner-proto's codec.rs at the captured commit (git, never
  // the working tree; the checkout's HEAD must be that commit). The planner requires the host's table to cover it.
  const protocol = protocolAtCommit(source.root, source.commit);

  return {
    target,
    commit: source.commit,
    lockSha256: source.lockSha256,
    profile: 'production',
    buildId,
    buildIdSha256: outputs.buildIdSha256,
    elf: { machine: 62, sha256: outputs.elfSha256, bytes: bytes.length },
    protocol,
  };
}

module.exports = { readLinuxCoreBuildInventory };
