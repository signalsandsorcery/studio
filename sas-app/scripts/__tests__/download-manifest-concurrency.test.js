const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const coordination = require('../release-manifest-coordination');
const publication = require('../release-publication');
const { studioDownloadMarkup } = require('./fixtures/studio-download-markup');

const manifest = 'src/.vuepress/public/downloads.json';
const original = {
  latest: { version: '6.0.0', date: '2026-11-01T00:00:00Z' },
  platforms: { mac: { x64: { version: '3.14.0', url: 'legacy-intel' } } },
  versions: [],
};

function entry(platform, version, stamp = 'a') {
  return {
    version, url: publication.canonicalArtifactUrl(version, 'fixture-bucket', platform),
    sha256: stamp.repeat(64), bytes: 166, size: '0.0 MB', date: '2026-11-30T00:00:00Z',
    releaseNotesUrl: publication.releaseNotesPageUrl(version),
  };
}

// Synchronous compare-and-replace is atomic for this local substitute. Independent
// asynchronous publishers are deliberately paused AFTER reading the same generation.
function storage(dir) {
  const file = path.join(dir, 'gcs.json');
  fs.writeFileSync(file, JSON.stringify({ generation: '0', doc: null }));
  let rejected = 0;
  const read = () => JSON.parse(fs.readFileSync(file));
  return {
    read, rejected: () => rejected,
    write(generation, doc) {
      if (read().generation !== generation) {
        rejected++;
        throw new coordination.Changed('fixture cloud precondition failed');
      }
      fs.writeFileSync(file, JSON.stringify({ generation: String(Number(generation) + 1), doc }));
    },
  };
}

function simultaneous(first, second) {
  let resume;
  let arrivals = 0;
  const barrier = new Promise(resolve => { resume = resolve; });
  return [first, second].map(reader => {
    let seen = false;
    return async () => {
      const snapshot = await reader();
      if (seen) return snapshot;
      seen = true;
      if (++arrivals === 2) resume();
      await barrier;
      return snapshot;
    };
  });
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-downloads-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' });
  const origin = path.join(root, 'origin.git');
  git(root, 'init', '--bare', '--initial-branch=main', origin);
  const config = clone => {
    git(clone, 'config', 'user.email', 'fixture@example.test');
    git(clone, 'config', 'user.name', 'Release Fixture');
    git(clone, 'config', 'commit.gpgsign', 'false');
  };
  const first = path.join(root, 'first-clone');
  git(root, 'clone', origin, first);
  config(first);
  fs.mkdirSync(path.dirname(path.join(first, manifest)), { recursive: true });
  fs.writeFileSync(path.join(first, manifest), JSON.stringify(original, null, 2));
  fs.writeFileSync(path.join(first, 'untouched'), 'preserve me');
  git(first, 'add', '--', manifest, 'untouched');
  git(first, 'commit', '-m', 'fixture initial docs');
  git(first, 'push', 'origin', 'main');
  const second = path.join(root, 'second-clone');
  git(root, 'clone', origin, second);
  config(second);
  const waits = [];
  const [docsA, docsB] = [first, second].map(clone => coordination.gitManifestDocs(clone, manifest, () => {}, async sha => {
    assert.match(sha, /^[a-f0-9]{40}$/);
    waits.push(sha);
  }));
  const readOrigin = () => git(origin, 'show', `main:${manifest}`);
  return { root, origin, first, second, git, waits, docsA, docsB, readOrigin, storage: storage(root) };
}

test('concurrent different-platform writers retain both artifacts and deploy the greatest version', async t => {
  const f = fixture(t);
  const mac = entry('mac', '6.0.11');
  const win = entry('windows', '6.0.2', 'b');
  const [readA, readB] = simultaneous(f.storage.read, f.storage.read);
  await Promise.all([
    coordination.uploadManifest({ ...f.storage, read: readA }, original, 'mac', mac),
    coordination.uploadManifest({ ...f.storage, read: readB }, original, 'windows', win),
  ]);
  assert.equal(f.storage.rejected(), 1, 'both publishers must attempt the same original generation');
  const [docsReadA, docsReadB] = simultaneous(f.docsA.read, f.docsB.read);
  let docsConflicts = 0;
  const writer = docs => async (sha, doc) => {
    try { return await docs.write(sha, doc); }
    catch (error) { if (error instanceof coordination.Changed) docsConflicts++; throw error; }
  };
  await Promise.all([
    coordination.synchronizeDocs(f.storage, { ...f.docsA, read: docsReadA, write: writer(f.docsA) }),
    coordination.synchronizeDocs(f.storage, { ...f.docsB, read: docsReadB, write: writer(f.docsB) }),
  ]);
  assert.equal(docsConflicts, 1, 'both docs clones must start from the same parent');
  const doc = JSON.parse(f.readOrigin());
  const cloud = f.storage.read();
  assert.equal(f.readOrigin(), JSON.stringify(cloud.doc, null, 2));
  assert.equal(doc.latest.version, mac.version);
  assert.deepEqual(doc.platforms.mac, { ...original.platforms.mac, arm64: mac });
  assert.deepEqual(doc.platforms.windows.x64, win);
  assert.deepEqual(doc.versions.map(row => row.version), ['6.0.11', '6.0.2']);
  assert.equal(doc.versions[0].downloads.mac.arm64, mac.url);
  assert.equal(doc.versions[1].downloads.windows.x64, win.url);
  // The VuePress hero selects platform URLs directly from these manifest fields.
  const links = ['mac', 'windows'].map(platform => doc.platforms[platform][publication.releaseArch(platform)].url);
  assert.deepEqual(links, [mac.url, win.url]);
  assert.equal(f.git(f.origin, 'show', 'main:untouched'), 'preserve me');
  const prior = cloud.generation;
  await coordination.uploadManifest(f.storage, doc, 'mac', mac);
  await coordination.synchronizeDocs(f.storage, f.docsB);
  assert.equal(f.storage.read().generation, prior);
  assert.equal(f.git(f.origin, 'rev-list', '--count', 'main').trim(), '2');
});

test('same-platform concurrent publications keep the newest and refuse different bytes for the same version', async t => {
  const f = fixture(t);
  const old = entry('mac', '6.0.2');
  const newer = entry('mac', '6.0.10', 'c');
  const [read, otherRead] = simultaneous(f.storage.read, f.storage.read);
  await Promise.all([
    coordination.uploadManifest({ ...f.storage, read }, original, 'mac', old),
    coordination.uploadManifest({ ...f.storage, read: otherRead }, original, 'mac', newer),
  ]);
  await coordination.synchronizeDocs(f.storage, f.docsA);
  const cloud = f.storage.read();
  assert.deepEqual(cloud.doc.platforms.mac.arm64, newer);
  assert.equal(cloud.doc.latest.version, '6.0.10');
  assert.ok(f.storage.rejected() > 0);
  await assert.rejects(coordination.uploadManifest(f.storage, original, 'mac', { ...newer, sha256: 'd'.repeat(64) }),
    /Conflicting artifact identity/);
  await assert.rejects(coordination.uploadManifest(f.storage, original, 'mac', { ...newer, releaseNotesUrl: null }),
    /Conflicting release notes identity/);
  assert.deepEqual(f.storage.read(), cloud);
  assert.equal(f.readOrigin(), JSON.stringify(cloud.doc, null, 2));
});

test('retry after an interrupted cloud-only publish projects the newer same-platform release', async t => {
  const f = fixture(t);
  const older = entry('mac', '6.0.2');
  const winner = entry('mac', '6.0.12', 'c');
  await coordination.uploadManifest(f.storage, original, 'mac', older);
  await assert.rejects(coordination.synchronizeDocs(f.storage, { ...f.docsA, write() { throw new Error('interrupted'); } }),
    /interrupted/);
  assert.deepEqual(JSON.parse(f.readOrigin()), original);
  await coordination.uploadManifest(f.storage, original, 'mac', winner);
  const oldRetry = await coordination.uploadManifest(f.storage, original, 'mac', older);
  assert.deepEqual(oldRetry.platforms.mac.arm64, winner);
  const current = await coordination.synchronizeDocs(f.storage, f.docsA);
  assert.deepEqual(current.doc.platforms.mac.arm64, winner);
  assert.equal(f.readOrigin(), JSON.stringify(f.storage.read().doc, null, 2));
  assert.equal(f.git(f.first, 'status', '--porcelain'), '');
});

test('managed deploy ordering and immutable note bytes span independent docs clones', async t => {
  const f = fixture(t);
  const files = ['src/release-notes/6.0.1.md', 'src/.vuepress/public/release-notes/RELEASE-NOTES-6.0.1.md'];
  const notes = Buffer.from('# 6.0.1 notes');
  const first = await f.docsA.publishNotes('6.0.1', files, notes);
  assert.deepEqual(f.waits, []);
  assert.equal(await f.docsB.publishNotes('6.0.1', files, notes), first);
  await assert.rejects(f.docsB.publishNotes('6.0.1', files, Buffer.from('changed')), /Different release notes/);
  const windows = entry('windows', '6.0.1');
  await coordination.uploadManifest(f.storage, original, 'windows', windows);
  const projected = await coordination.synchronizeDocs(f.storage, f.docsB);
  assert.notEqual(first, projected.sha);
  assert.deepEqual(f.waits, [first, first, first]);
  for (const file of files) assert.equal(f.git(f.origin, 'show', `main:${file}`), notes.toString());
});

test('GCS adapter pairs exact generation reads and writes and propagates other failures', async () => {
  const invocations = [];
  let generation = '444444444444444444';
  const store = coordination.gcsManifestStore('fixture-bucket', (binary, args) => {
    assert.equal(binary, 'gcloud');
    invocations.push(args);
    if (args[1] === 'objects') return generation;
    if (args[1] === 'cat') return JSON.stringify(original);
    if (args[1] === 'cp') throw new Error('HTTPError 412');
    throw new Error('unexpected invocation');
  });
  assert.equal(store.read().generation, generation, 'generation must not be rounded through Number');
  assert.equal(invocations[1].at(-1), `gs://fixture-bucket/downloads.json#${generation}`);
  assert.throws(() => store.write(generation, original), coordination.Changed);
  assert.ok(invocations[2].includes(`--if-generation-match=${generation}`));
  assert.ok(invocations[2].includes('--predefined-acl=publicRead'));
  assert.ok(invocations[2].includes('--cache-control=no-cache, max-age=0'));
  generation = '';
  assert.throws(() => store.read(), /Missing Cloud Storage object generation/);
  assert.throws(() => coordination.gcsManifestStore('fixture-bucket', () => {
    throw new Error('HTTPError 403');
  }).read(), /403/);
});

test('actual release upload-to-docs boundary proves a late newer winner after its publisher stops', async t => {
  const f = fixture(t);
  const { ReleaseManager } = require('../release');
  const contract = require('../rust-release-contract');
  const { createHash } = require('node:crypto');
  const originalReadiness = contract.assertReadiness, originalEvidence = contract.assertPublicationEvidence;
  const originalNotes = contract.releaseNotesForPublication, originalWorkflow = publication.waitForDocsDeploy;
  t.after(() => {
    contract.assertReadiness = originalReadiness;
    contract.assertPublicationEvidence = originalEvidence;
    contract.releaseNotesForPublication = originalNotes;
    publication.waitForDocsDeploy = originalWorkflow;
  });
  let gateCount = 0;
  contract.assertReadiness = () => ({});
  contract.assertPublicationEvidence = async () => { gateCount++; };
  contract.releaseNotesForPublication = () => null;
  const workflows = [];
  publication.waitForDocsDeploy = async sha => {
    assert.equal(sha, f.git(f.origin, 'rev-parse', 'main').trim());
    workflows.push(sha);
  };

  const win = entry('windows', '6.0.3');
  const linux = entry('linux', '6.0.4');
  const seed = coordination.manifestForRelease(coordination.manifestForRelease(original, 'windows', win), 'linux', linux);
  f.storage.write('0', seed);
  const bytes = Buffer.from('Fixture-only artifact from the surviving Mac release');
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const current = { ...entry('mac', '6.0.2'), sha256:checksum, bytes:bytes.length };
  const previous = entry('mac', '6.0.1', 'e');
  const seen = [];
  const readCloud = () => {
    const snapshot = f.storage.read();
    seen.push({ generation:snapshot.generation, version:snapshot.doc.platforms.mac.arm64.version });
    return Response.json(snapshot.doc, { headers:{ 'x-goog-generation':snapshot.generation } });
  };
  const manager = (clone, docs, request) => {
    const release = new ReleaseManager({ docsRepoPath:clone, manifestStore:f.storage, manifestDocs:docs, request });
    release.log = () => {};
    release.gcpBucket = 'fixture-bucket';
    return release;
  };
  const newer = manager(f.second,f.docsB,async url => {
    assert.equal(url,'https://storage.googleapis.com/fixture-bucket/downloads.json');
    return readCloud();
  });
  let advanced = false;
  let verifiedDownload = 0;
  const older = manager(f.first,f.docsA,async url => {
    if (url === 'https://storage.googleapis.com/fixture-bucket/downloads.json') {
      if (!advanced) {
        advanced = true;
        assert.deepEqual(f.storage.read().doc.platforms.mac.arm64, older.downloadPreview.entry);
        const remoteBefore = f.readOrigin();
        await newer.uploadDownloadsManifest(current.version);
        assert.equal(f.readOrigin(),remoteBefore, 'second publisher stopped before its docs stage');
      }
      return readCloud();
    }
    if (url === 'https://signalsandsorcery.com/downloads.json') return new Response(f.readOrigin());
    if (['https://signalsandsorcery.com/', 'https://signalsandsorcery.com/downloads/'].includes(url)) return new Response(studioDownloadMarkup(JSON.parse(f.readOrigin())));
    assert.equal(url,current.url);
    verifiedDownload++;
    return new Response(bytes);
  });
  for (const [publisher, artifact] of [[older,previous],[newer,current]]) {
    publisher.releaseNotesUrl = artifact.releaseNotesUrl;
    publisher.updateDownloadsJSON(artifact.version,[{ ...artifact, arch:'arm64' }],'mac',artifact.releaseNotesUrl);
  }

  await older.uploadDownloadsManifest(previous.version);
  assert.equal(gateCount,2);
  // The current winner must be verified, then explicitly reject the old publisher's success path.
  await assert.rejects(older.deployDocs(), /6\.0\.1 was superseded by verified 6\.0\.2 \(generation 3\)/);
  assert.equal(verifiedDownload,1);
  assert.equal(workflows.length,1);
  assert.deepEqual(older.manifestPublication.supersession, { generation:'3', winner:newer.downloadPreview.entry });
  assert.equal(f.readOrigin(), JSON.stringify(f.storage.read().doc,null,2));
  const observed = JSON.parse(f.readOrigin());
  assert.equal(observed.latest.version, linux.version);
  assert.deepEqual(observed.platforms.windows.x64,win);
  assert.deepEqual(observed.platforms.linux.x64,linux);
  assert.deepEqual(observed.platforms.mac.arm64,newer.downloadPreview.entry);
  assert.deepEqual(seen.map(item => item.generation), ['3','3','3']);
});

test('a newer public tuple must match its authenticated generation before recovery', async () => {
  const expected = entry('mac','6.0.1');
  const winner = entry('mac','6.0.2','f');
  const merged = coordination.manifestForRelease(original,'mac',expected);
  const doc = coordination.manifestForRelease(merged,'mac',winner);
  const base = { store:{ read: () => ({generation:'8',doc}) }, publicUrl:'https://fixture.invalid/downloads.json',
    platform:'mac', bucket:'fixture-bucket', merged, expected };
  const forged = structuredClone(doc);
  forged.platforms.mac.arm64.sha256 = '1'.repeat(64);
  await assert.rejects(coordination.verifyCloudView({
    ...base, request:async () => Response.json(forged,{ headers:{ 'x-goog-generation':'8' } }),
  }), /differs from its Storage generation/);
  await assert.rejects(coordination.verifyCloudView({
    ...base, request:async () => Response.json(doc),
  }), /no Storage generation/);
});


// #565: no docs-supersession recovery. When the previous managed publication's deploy failed, the next one stops with
// what to do, and pushes nothing.
test('a failed deploy of the previous managed docs publication stops the next one clearly, pushing nothing', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-deploy-failed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sh = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const origin = path.join(root, 'origin.git');
  sh(root, 'init', '--bare', '--initial-branch=main', origin);
  const docs = path.join(root, 'docs');
  sh(root, 'clone', origin, docs);
  sh(docs, 'checkout', '-B', 'main');
  fs.mkdirSync(path.join(docs, path.dirname(manifest)), { recursive: true });
  fs.writeFileSync(path.join(docs, manifest), JSON.stringify(original));
  sh(docs, 'add', '.');
  sh(docs, 'commit', '-m', 'Studio release publication: reconcile download links');
  sh(docs, 'push', 'origin', 'main');
  const previous = sh(docs, 'rev-parse', 'HEAD');
  const head = sh(origin, 'rev-parse', 'main');
  const waits = [];
  const failed = async sha => { waits.push(sha); throw new publication.DocsDeployError({ id: 77, conclusion: 'failure' }); };
  const store = coordination.gitManifestDocs(docs, manifest, () => undefined, failed);
  const current = store.read();
  await assert.rejects(store.write(current.sha, { ...original, latest: { version: '6.0.5', date: '2026-12-03T00:00:00Z' } }),
    new RegExp(`previous release publication ${previous} \\(run 77\\) ended failure\\. Re-run or fix that Deploy Docs run`));
  assert.deepEqual(waits, [previous]);
  assert.equal(sh(origin, 'rev-parse', 'main'), head);
  // anything other than a finished deploy failure (a timeout, the API) is passed on as it was
  const timeout = coordination.gitManifestDocs(docs, manifest, () => undefined, async () => { throw new Error('Timed out waiting'); });
  await assert.rejects(timeout.write(current.sha, original), /^Error: Timed out waiting$/);
});
