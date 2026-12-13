'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { withLinuxDebSnapshot } = require('./release-linux-deb-snapshot');

const packageName = 'signals-and-sorcery';
const architecture = 'amd64';
const target = 'linux-x64';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readReceipt(bytes, expectedSha256, label) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0 ||
      sha256(bytes) !== expectedSha256) {
    throw new Error(`Linux ${label} receipt bytes do not match the reviewed identity`);
  }

  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new Error(`Linux ${label} receipt is not valid UTF-8 JSON`, { cause: error });
  }
}

// The caller supplies independently reviewed identities and reads Debian control
// from the same immutable artifact snapshot it supplies here. This check has no
// I/O and does not establish review authenticity or perform desktop acceptance.
function verifyEvidence({ reviewed, artifactName, control, stageReceipt, installedReceipt }, measure) {
  const { version, studioCommit, bytes, sha256: expectedSha256,
    stageReceiptSha256, installedReceiptSha256 } = reviewed ?? {};
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
      typeof studioCommit !== 'string' || !/^[a-f0-9]{40}$/.test(studioCommit)) {
    throw new Error('Missing reviewed Linux release version or Studio commit');
  }

  const name = `${packageName}_${version}_${architecture}.deb`;
  if (artifactName !== name) {
    throw new Error('Unexpected Linux installer basename');
  }
  if (control?.Package !== packageName || control.Version !== version ||
      control.Architecture !== architecture) {
    throw new Error('Linux installer Debian control fields do not match the reviewed release');
  }
  const measured = measure();
  if (!measured || measured.bytes <= 0 || measured.bytes !== bytes || measured.sha256 !== expectedSha256) {
    throw new Error('Linux installer bytes do not match the reviewed size and SHA-256');
  }

  const stage = readReceipt(stageReceipt, stageReceiptSha256, 'stage');
  if (stage?.target !== target || stage.studioCommit !== studioCommit) {
    throw new Error('Linux stage receipt does not match the target and Studio commit');
  }

  const installed = readReceipt(installedReceipt, installedReceiptSha256, 'installed');
  const evidence = { target, studioCommit, package: packageName, version, architecture,
    name, bytes, sha256: expectedSha256, stageReceiptSha256 };
  if (!isDeepStrictEqual(installed, evidence)) {
    throw new Error('Linux installed receipt does not match the exact staged installer');
  }
  return { ...evidence, installedReceiptSha256 };
}

function verifyLinuxDebEvidence(input = {}) {
  const { artifactBytes } = input;
  return verifyEvidence(input, () => artifactBytes instanceof Uint8Array
    ? { bytes: artifactBytes.length, sha256: sha256(artifactBytes) }
    : null);
}

async function withVerifiedLinuxDebUpload(input, upload) {
  const allowed = ['sourceDir', 'scratchDir', 'artifactName', 'reviewed', 'stageReceipt', 'installedReceipt'];
  if (!input || Object.keys(input).some(key => !allowed.includes(key)) || typeof upload !== 'function') {
    throw new Error('Debian upload requires bound snapshot measurements');
  }
  const { reviewed, artifactName } = input;
  if (typeof reviewed?.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(reviewed.version) ||
      artifactName !== `${packageName}_${reviewed.version}_${architecture}.deb`) {
    throw new Error('Unexpected Linux installer basename or reviewed version');
  }
  return withLinuxDebSnapshot(input, async (measurement, source) => {
    const evidence = Object.freeze(verifyEvidence({ ...input, control: measurement.control }, () => measurement));
    let completed = false;
    async function* uploadBytes() {
      yield* source;
      completed = true;
    }
    const result = await upload(evidence, uploadBytes());
    if (!completed) throw new Error('Uploader did not consume the complete Debian snapshot');
    return result;
  });
}

module.exports = { verifyLinuxDebEvidence, withVerifiedLinuxDebUpload };
