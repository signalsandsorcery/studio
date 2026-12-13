'use strict';
// Join-v3: required descriptor; no environment-selected helper or compatibility fallback.
const RELATIVE = 'release-smoke/arm64/owned-process-metadata';
const KEYS = ['relativePath', 'schema', 'sha256', 'stageReceiptSha256'];
function descriptor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(KEYS) ||
      value.schema !== 1 || value.relativePath !== RELATIVE ||
      typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256) ||
      typeof value.stageReceiptSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.stageReceiptSha256)) {
    throw new Error('Missing/invalid join-v3 metadataHelper descriptor');
  }
  return Object.freeze({schema: 1, relativePath: RELATIVE, sha256: value.sha256, stageReceiptSha256: value.stageReceiptSha256});
}
function sameDescriptor(a, b) {
  return JSON.stringify(descriptor(a)) === JSON.stringify(descriptor(b));
}
module.exports = { descriptor, sameDescriptor };
