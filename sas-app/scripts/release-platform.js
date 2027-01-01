/**
 * #561: one publication flow for every platform. A platform's adapter builds and proves its own installers; this core
 * runs the publication steps they all share, in one order, with the same refusals:
 *
 *   beforeUpload  (optional) what must be live before any byte is uploaded (mac: the release notes); a failure here
 *                 uploads nothing, and the adapter's `recoverBeforeUpload` says how to retry
 *   upload        each installer, create-only, then its public bytes checked; one entry per key
 *   manifest      the bucket's downloads.json (the one installed apps poll), one conditional write per key
 *   docs          the docs repo's projection of that manifest, its deploy, the public page checked
 *   afterDocs     (optional) what the adapter checks once everything is live
 *   finalize      the version commit and tags
 *   source        each entry's source link, which names a tag that finalize pushed, leads to that version (S-1330)
 *
 * Nothing runs past a failed step: no manifest without every upload, no docs without the manifest, no tag without the
 * docs. One platform's publication never changes another platform's entries in the bucket's manifest (checked on
 * every write the manifest step reports).
 */

const publication = require('./release-publication');

const PLATFORMS = new Set(['mac', 'linux', 'windows']);
const REQUIRED = ['upload', 'manifest', 'docs', 'finalize'];
const OPTIONAL = ['beforeUpload', 'afterDocs', 'recoverBeforeUpload'];

/** The adapter's shape, checked before any step runs. */
function assertAdapter(adapter) {
  if (!adapter || !PLATFORMS.has(adapter.platform)) throw new Error(`Unknown release platform: ${adapter?.platform}`);
  const keys = adapter.keys;
  if (!Array.isArray(keys) || keys.length === 0) throw new Error(`${adapter.platform}: an adapter names at least one manifest key`);
  const seen = new Set();
  for (const key of keys) {
    if (!Array.isArray(key) || key.length !== 2 || key[0] !== adapter.platform || typeof key[1] !== 'string' || key[1] === '') {
      throw new Error(`${adapter.platform}: manifest key ${JSON.stringify(key)} is not one of its own`);
    }
    if (seen.has(key[1])) throw new Error(`${adapter.platform}: manifest key ${key[1]} is named twice`);
    seen.add(key[1]);
  }
  for (const step of REQUIRED) {
    if (typeof adapter[step] !== 'function') throw new Error(`${adapter.platform}: the adapter has no ${step} step`);
  }
  for (const step of OPTIONAL) {
    if (adapter[step] !== undefined && typeof adapter[step] !== 'function') throw new Error(`${adapter.platform}: ${step} is not a step`);
  }
}

const keyName = ([platform, arch]) => `${platform}.${arch}`;

/** The upload step's answer: exactly one entry per adapter key, each an object. */
function assertUploads(adapter, uploads) {
  if (!Array.isArray(uploads)) throw new Error(`${adapter.platform}: the upload step returned no uploads`);
  const wanted = new Set(adapter.keys.map(keyName));
  const got = new Set();
  for (const upload of uploads) {
    const name = Array.isArray(upload?.key) ? keyName(upload.key) : null;
    if (!name || !wanted.has(name)) throw new Error(`${adapter.platform}: an upload for ${name ?? 'no key'} is not one of its keys`);
    if (got.has(name)) throw new Error(`${adapter.platform}: two uploads for ${name}`);
    if (!upload.entry || typeof upload.entry !== 'object') throw new Error(`${adapter.platform}: the upload for ${name} has no entry`);
    got.add(name);
  }
  const missing = [...wanted].filter(name => !got.has(name));
  if (missing.length > 0) throw new Error(`${adapter.platform}: no upload for ${missing.join(', ')}`);
}

/** The uploads, each entry that says its version with the link to that version's source (GPL-3.0: S-1330). */
function withSource(platform, uploads) {
  return uploads.map(upload => (upload.entry.version
    ? { ...upload, entry: { ...upload.entry, sourceUrl: publication.releaseSourceUrl(upload.entry.version, platform) } }
    : upload));
}

/**
 * One manifest write leaves every entry that is not one of `keys` as it was in `base` (the manifest the write was
 * computed from). Throws naming the first entry it changed.
 */
function assertOwnKeysOnly(base, doc, keys) {
  const own = new Set(keys.map(keyName));
  const platforms = new Set([...Object.keys(base?.platforms ?? {}), ...Object.keys(doc?.platforms ?? {})]);
  for (const platform of platforms) {
    const before = base?.platforms?.[platform] ?? {};
    const after = doc?.platforms?.[platform] ?? {};
    for (const arch of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (own.has(`${platform}.${arch}`)) continue;
      if (JSON.stringify(before[arch]) !== JSON.stringify(after[arch])) {
        throw new Error(`The manifest write changed ${platform}.${arch}, which is not this publication's`);
      }
    }
  }
}

/**
 * Run the shared publication steps for one platform's adapter. Returns the uploads, the manifest step's answer and
 * the finalize step's answer, with the steps in the order they ran.
 */
async function publishPlatform(adapter, { verifySource = publication.verifyReleaseSource } = {}) {
  assertAdapter(adapter);
  const steps = [];
  const run = async (name, ...args) => {
    const result = await adapter[name](...args);
    steps.push(name);
    return result;
  };

  if (adapter.beforeUpload) {
    try {
      await run('beforeUpload');
    } catch (error) {
      if (adapter.recoverBeforeUpload) adapter.recoverBeforeUpload(error);
      throw error;
    }
  }
  const uploaded = await run('upload');
  assertUploads(adapter, uploaded);
  const uploads = withSource(adapter.platform, uploaded);
  const manifest = await run('manifest', uploads);
  const writes = manifest?.writes;
  if (!Array.isArray(writes) || writes.length === 0) throw new Error(`${adapter.platform}: the manifest step reported no write`);
  for (const write of writes) assertOwnKeysOnly(write.base, write.doc, adapter.keys);
  await run('docs', uploads);
  if (adapter.afterDocs) await run('afterDocs');
  const release = await run('finalize');
  for (const version of new Set(uploads.filter(u => u.entry.sourceUrl).map(u => u.entry.version))) {
    // A push that was declined or skipped leaves no tag to read: say so at once.
    const pushed = ['local', 'skipped'].includes(release?.status) ? { attempts: 1 } : {};
    await verifySource(version, adapter.platform, pushed);
  }
  return { uploads, manifest, release, steps };
}

module.exports = { publishPlatform, assertAdapter, assertUploads, assertOwnKeysOnly, PLATFORMS };
