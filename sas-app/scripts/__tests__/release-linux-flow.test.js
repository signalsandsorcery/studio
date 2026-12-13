/**
 * #561 PR 2: the Linux publication through the shared flow. Its tags in real git repositories (a bare origin and a
 * clone), the adapter's upload and manifest steps against doubles, release.js's order, the phase A bump, and the
 * publication check's Linux formats. Nothing leaves this machine.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { finalizePlatformTags } = require('../release-git-finalization');
const { linuxAdapter } = require('../release-linux-publication');
const { publishPlatform } = require('../release-platform');
const { ReleaseManager } = require('../release');
const { bumpForLinuxRelease } = require('../release-linux-bump');
const publication = require('../release-publication');

const ID = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'];
const run = (cwd, ...args) => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const FILES = ['sas-app/package.json', 'sas-app/package-lock.json'];
const ENGINE_A = 'a'.repeat(40);
const ENGINE_B = 'b'.repeat(40);

function writeVersion(dir, version) {
  fs.mkdirSync(path.join(dir, 'sas-app'), { recursive: true });
  fs.writeFileSync(path.join(dir, FILES[0]), JSON.stringify({ name: 'signals-and-sorcery', version }, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, FILES[1]), JSON.stringify({ name: 'signals-and-sorcery', version, packages: { '': { version } } }, null, 2) + '\n');
}

/** origin (bare) and a clone on main at 6.0.4; `releaseBranch` merges a phase A PR for 6.0.5 (no-ff, like GitHub). */
function repos(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'linux-tags-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  run(root, 'init', '--bare', '--initial-branch=main', origin);
  const app = path.join(root, 'app');
  run(root, 'clone', origin, app);
  // The repo's own identity: a CI runner has none, and release-linux-bump.js commits with the repo's git config.
  run(app, 'config', 'user.name', 'Fixture');
  run(app, 'config', 'user.email', 'fixture@example.invalid');
  run(app, 'config', 'commit.gpgsign', 'false');
  run(app, 'checkout', '-b', 'main');
  writeVersion(app, '6.0.4');
  fs.mkdirSync(path.join(app, 'sas-app', 'build'), { recursive: true });
  fs.writeFileSync(path.join(app, 'sas-app', 'build', 'rust-release-readiness.json'), JSON.stringify({ coreCommit: ENGINE_A }));
  run(app, 'add', '.');
  run(app, 'commit', '-m', 'base');
  run(app, 'push', 'origin', 'main');
  const releaseBranch = ({ subject = 'Release v6.0.5', extra = false } = {}) => {
    run(app, 'checkout', '-b', 'fixture/phase-a');
    writeVersion(app, '6.0.5');
    if (extra) fs.writeFileSync(path.join(app, 'sas-app', 'other.txt'), 'x');
    run(app, 'add', '.');
    run(app, 'commit', '-m', subject);
    fs.mkdirSync(path.join(app, 'sas-app', 'build', 'release-evidence'), { recursive: true });
    fs.writeFileSync(path.join(app, 'sas-app', 'build', 'release-evidence', 'linux-release.json'), '{}');
    run(app, 'add', '.');
    run(app, 'commit', '-m', 'the acceptance record');
    run(app, 'checkout', 'main');
    run(app, 'merge', '--no-ff', '-m', 'Merge pull request #1', 'fixture/phase-a');
    run(app, 'push', 'origin', 'main');
    return run(app, 'rev-parse', 'HEAD');
  };
  const remoteTag = tag => {
    const line = run(app, 'ls-remote', 'origin', `refs/tags/${tag}^{}`);
    return line ? line.split('\t')[0] : null;
  };
  return { root, origin, app, releaseBranch, remoteTag };
}

function tags(app, over = {}) {
  const asked = [];
  const p = finalizePlatformTags({
    repo: app, files: FILES, version: '6.0.5', platform: 'linux', published: over.published, record: over.record,
    enginePin: over.enginePin ?? ENGINE_A, leaderPin: over.leaderPin ?? (() => ENGINE_A), verifyOnly: over.verifyOnly ?? false,
    git: args => {
      try {
        return { code: 0, stdout: execFileSync('git', [...ID, ...args], { cwd: app, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
      } catch (e) {
        return { code: e.status ?? 1, stdout: e.stdout?.toString() ?? '', stderr: e.stderr?.toString() ?? '' };
      }
    },
    guard: () => undefined,
    confirm: async ask => { asked.push(ask); return over.approve ?? true; },
  });
  return { p, asked };
}

test('a first publication of a version tags vX.Y.Z at its release commit and vX.Y.Z-linux at the published commit', async t => {
  const r = repos(t);
  const published = r.releaseBranch();
  const release = run(r.app, 'log', '--format=%H', '--grep=^Release v6.0.5$', 'main');
  const { p, asked } = tags(r.app, { published });
  assert.deepEqual(await p, { status: 'remote', tags: ['v6.0.5', 'v6.0.5-linux'], commit: published });
  assert.deepEqual(asked, [{ tags: ['v6.0.5', 'v6.0.5-linux'], commit: published }]);
  assert.equal(r.remoteTag('v6.0.5'), release);
  assert.equal(r.remoteTag('v6.0.5-linux'), published);
  // a re-run finds both on origin, asks nothing and writes nothing
  const again = tags(r.app, { published });
  assert.equal((await again.p).status, 'remote');
  assert.deepEqual(again.asked, []);
});

test('the check before upload writes nothing; a declined push leaves local tags a re-run pushes', async t => {
  const r = repos(t);
  const published = r.releaseBranch();
  assert.equal((await tags(r.app, { published, verifyOnly: true }).p).status, 'checked');
  assert.equal(run(r.app, 'tag', '-l'), '');
  assert.equal((await tags(r.app, { published, approve: false }).p).status, 'local');
  assert.equal(run(r.app, 'tag', '-l'), 'v6.0.5\nv6.0.5-linux');
  assert.equal(r.remoteTag('v6.0.5'), null);
  assert.equal((await tags(r.app, { published }).p).status, 'remote');
  assert.equal(r.remoteTag('v6.0.5-linux'), published);
});

test('publishing a version linux already published, from another commit, is refused before anything is written', async t => {
  const r = repos(t);
  const published = r.releaseBranch();
  await tags(r.app, { published }).p;
  fs.writeFileSync(path.join(r.app, 'later.txt'), 'later');
  run(r.app, 'add', 'later.txt');
  run(r.app, 'commit', '-m', 'later');
  run(r.app, 'push', 'origin', 'main');
  const later = run(r.app, 'rev-parse', 'HEAD');
  for (const verifyOnly of [true, false]) {
    await assert.rejects(tags(r.app, { published: later, verifyOnly }).p, /v6\.0\.5-linux already names .*bump the version/);
  }
});

test('when mac published the version first, linux adds only its own tag, and only on the same engine', async t => {
  const r = repos(t);
  const published = r.releaseBranch();
  const release = run(r.app, 'log', '--format=%H', '--grep=^Release v6.0.5$', 'main');
  run(r.app, 'tag', '-a', 'v6.0.5', release, '-m', 'Release version 6.0.5');
  run(r.app, 'push', 'origin', 'refs/tags/v6.0.5');
  const pins = [];
  await assert.rejects(tags(r.app, { published, enginePin: ENGINE_B, leaderPin: c => { pins.push(c); return ENGINE_A; } }).p,
    new RegExp(`v6\\.0\\.5 was published with engine ${ENGINE_A}, this linux build carries ${ENGINE_B}: bump the version`));
  assert.deepEqual(pins, [release]);
  await assert.rejects(tags(r.app, { published, leaderPin: () => null }).p, /engine unknown/);
  const { p, asked } = tags(r.app, { published });
  assert.deepEqual(await p, { status: 'remote', tags: ['v6.0.5', 'v6.0.5-linux'], commit: published });
  assert.deepEqual(asked, [{ tags: ['v6.0.5-linux'], commit: published }]);
});

test('without a version-only "Release vX.Y.Z" commit on origin main there is no shared tag to make', async t => {
  for (const [shape, error] of [
    [{ subject: 'bump to 6.0.5' }, /Expected one commit titled "Release v6\.0\.5" on origin main .* found 0/],
    [{ extra: true }, /must be a single-parent commit that changes only/],
  ]) {
    const r = repos(t);
    const published = r.releaseBranch(shape);
    await assert.rejects(tags(r.app, { published, verifyOnly: true }).p, error);
    assert.equal(run(r.app, 'tag', '-l'), '');
  }
});

test('a published commit that is not on origin main, or not at the version, is refused', async t => {
  const r = repos(t);
  r.releaseBranch();
  fs.writeFileSync(path.join(r.app, 'local.txt'), 'local');
  run(r.app, 'add', 'local.txt');
  run(r.app, 'commit', '-m', 'unpushed');
  await assert.rejects(tags(r.app, { published: run(r.app, 'rev-parse', 'HEAD') }).p, /is not on origin main/);
  await assert.rejects(tags(r.app, { published: run(r.app, 'rev-parse', 'HEAD~2') }).p, /not at version 6\.0\.5/);
});

// #581: the platform tag names the commit that merged the record, not main's HEAD at publish time.
const RECORD = 'sas-app/build/release-evidence/linux-release.json';
const commitOn = (app, file, body, message, push = true) => {
  fs.mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
  fs.writeFileSync(path.join(app, file), body);
  run(app, 'add', file);
  run(app, 'commit', '-m', message);
  if (push) run(app, 'push', 'origin', 'main');
  return run(app, 'rev-parse', 'HEAD');
};

test('#581: with main past the record\'s merge, vX.Y.Z-linux names the merge (release.js end to end), not HEAD', async t => {
  const r = repos(t);
  const merge = r.releaseBranch();
  const release = run(r.app, 'log', '--format=%H', '--grep=^Release v6.0.5$', 'main');
  const head = commitOn(r.app, 'sas-app/later.txt', 'later code', 'later work on main');
  assert.notEqual(head, merge);
  const asked = [];
  const m = new ReleaseManager({ askGitPush: async question => { asked.push(question); return 'y'; } });
  m.packagePath = path.join(r.app, 'sas-app', 'package.json');
  m.guardReleaseFiles = () => undefined;
  const evidence = { acceptance: { target: { core: { commit: ENGINE_A } } } };
  assert.deepEqual(await m.linuxTags('6.0.5', evidence, true), { status: 'checked', tags: ['v6.0.5', 'v6.0.5-linux'], commit: merge });
  assert.equal(run(r.app, 'tag', '-l'), '');
  assert.deepEqual(await m.linuxTags('6.0.5', evidence), { status: 'remote', tags: ['v6.0.5', 'v6.0.5-linux'], commit: merge });
  assert.deepEqual(asked, [`Push v6.0.5 and v6.0.5-linux (at ${merge}) to origin? (y/N): `]);
  assert.equal(r.remoteTag('v6.0.5-linux'), merge);
  assert.equal(r.remoteTag('v6.0.5'), release);
  // a re-run after more commits still names the merge: nothing written, nothing asked
  commitOn(r.app, 'sas-app/later.txt', 'even later', 'more work');
  assert.equal((await m.linuxTags('6.0.5', evidence)).status, 'remote');
  assert.equal(asked.length, 1);
});

test('#581: when HEAD is the record\'s merge, the tags are as before', async t => {
  const r = repos(t);
  const merge = r.releaseBranch();
  assert.equal(run(r.app, 'rev-parse', 'HEAD'), merge);
  assert.deepEqual(await tags(r.app, { record: RECORD }).p, { status: 'remote', tags: ['v6.0.5', 'v6.0.5-linux'], commit: merge });
  assert.equal(r.remoteTag('v6.0.5-linux'), merge);
});

test('#581: a record changed after its merge is tagged at the newest commit that changed it', async t => {
  const r = repos(t);
  r.releaseBranch();
  const fixed = commitOn(r.app, RECORD, '{"fixed":true}', 'correct the record');
  commitOn(r.app, 'sas-app/later.txt', 'later code', 'later work on main');
  assert.deepEqual(await tags(r.app, { record: RECORD }).p, { status: 'remote', tags: ['v6.0.5', 'v6.0.5-linux'], commit: fixed });
  assert.equal(r.remoteTag('v6.0.5-linux'), fixed);
});

test('#581: a record not on origin main, or whose bytes differ from main\'s, is refused before any tag', async t => {
  const r = repos(t);
  r.releaseBranch();
  // checked-out bytes that differ from origin main's: an uncommitted edit, then an unpushed commit
  fs.writeFileSync(path.join(r.app, RECORD), '{"edited":true}');
  for (const verifyOnly of [true, false]) {
    await assert.rejects(tags(r.app, { record: RECORD, verifyOnly }).p, /linux-release\.json differs from origin main's/);
  }
  commitOn(r.app, RECORD, '{"edited":true}', 'unpushed record', false);
  await assert.rejects(tags(r.app, { record: RECORD }).p, /linux-release\.json differs from origin main's/);
  // removed from origin main, then committed again only locally
  run(r.app, 'rm', '-q', RECORD);
  run(r.app, 'commit', '-m', 'drop the record');
  run(r.app, 'push', 'origin', 'main');
  await assert.rejects(tags(r.app, { record: RECORD }).p, /linux-release\.json is not on origin main/);
  commitOn(r.app, RECORD, '{}', 'record only on local main', false);
  await assert.rejects(tags(r.app, { record: RECORD }).p, /linux-release\.json is not on origin main/);
  assert.equal(run(r.app, 'tag', '-l'), '');
  assert.equal(r.remoteTag('v6.0.5-linux'), null);
});

/** A prepared publication and a handoff whose bucket, public bytes and manifest store are doubles. */
function preparedLinux() {
  const bytes = { deb: Buffer.from('deb bytes'), appimage: Buffer.from('appimage bytes') };
  const entries = {};
  const artifacts = {};
  const snapshots = {};
  for (const format of ['deb', 'appimage']) {
    const sha256 = crypto.createHash('sha256').update(bytes[format]).digest('hex');
    entries[format] = { url: publication.canonicalArtifactUrl('6.0.5', 'docs-assets', 'linux', format), version: '6.0.5', sha256, bytes: bytes[format].length, size: '0.0 MB', date: '2026-12-03T00:00:00Z' };
    artifacts[format] = { basename: publication.canonicalArtifactBasename('6.0.5', 'linux', format) };
    snapshots[format] = `/snap/${format}`;
  }
  const events = [];
  let state = { generation: '1', doc: { latest: { version: '6.0.4' }, platforms: {
    mac: { arm64: { version: '6.0.1', url: 'mac' } }, windows: { x64: { version: '5.1.0', url: 'win' } },
  }, versions: [] } };
  const handoff = {
    runArtifactCommand: (cmd, args) => events.push(`${cmd} ${args[3]}`),
    request: async url => { events.push(`GET ${url}`); const f = url.endsWith('.deb') ? 'deb' : 'appimage'; return { ok: true, body: [bytes[f]] }; },
    store: {
      read: () => structuredClone(state),
      write: (generation, doc) => { events.push('manifest write'); state = { generation: String(Number(generation) + 1), doc: structuredClone(doc) }; },
    },
    seed: { latest: { version: '6.0.4' }, platforms: {}, versions: [] },
  };
  return { prepared: { snapshots, artifacts, entries }, handoff, events, state: () => state };
}

test('the Linux adapter uploads and checks both installers before the manifest names either, and writes only its keys', async () => {
  const f = preparedLinux();
  const before = structuredClone(f.state().doc.platforms);
  const order = [];
  const result = await publishPlatform(linuxAdapter(f.prepared, {
    bucket: 'docs-assets', handoff: f.handoff,
    beforeUpload: async () => order.push('sync'),
    docs: async uploads => order.push(`docs ${uploads.length}`),
    finalize: async () => { order.push('tags'); return { status: 'remote', tags: ['v6.0.5', 'v6.0.5-linux'] }; },
  }));
  assert.deepEqual(result.steps, ['beforeUpload', 'upload', 'manifest', 'docs', 'finalize']);
  assert.deepEqual(order, ['sync', 'docs 2', 'tags']);
  const deb = f.prepared.entries.deb.url;
  const app = f.prepared.entries.appimage.url;
  assert.deepEqual(f.events, [
    `gcloud gs://docs-assets/${path.basename(deb)}`, `GET ${deb}`,
    `gcloud gs://docs-assets/${path.basename(app)}`, `GET ${app}`,
    'manifest write', 'manifest write',
  ]);
  const doc = f.state().doc;
  assert.equal(doc.platforms.linux.x64.url, deb);
  assert.equal(doc.platforms.linux.x64AppImage.url, app);
  assert.deepEqual(doc.platforms.mac, before.mac);
  assert.deepEqual(doc.platforms.windows, before.windows);
});

test('a failed public byte check writes no manifest', async () => {
  const f = preparedLinux();
  f.handoff.request = async () => ({ ok: true, body: [Buffer.from('other bytes')] });
  await assert.rejects(publishPlatform(linuxAdapter(f.prepared, {
    bucket: 'docs-assets', handoff: f.handoff, docs: async () => assert.fail('docs'), finalize: async () => assert.fail('tags'),
  })), /Public download bytes differ/);
  assert.ok(!f.events.includes('manifest write'));
});

/** release.js's Linux path with every effect a double: what it calls, in order. */
function linuxRelease({ fail } = {}) {
  const calls = [];
  const step = (name, answer) => async (...args) => { calls.push(name); if (name === fail) throw new Error(`${name} failed`); return typeof answer === 'function' ? answer(...args) : answer; };
  const f = preparedLinux();
  const m = new ReleaseManager({ linuxPublication: {
    prepareLinuxPublication: step('prepare', () => ({ ...f.prepared, cleanup: async () => calls.push('cleanup') })),
    linuxAdapter: (prepared, deps) => ({
      platform: 'linux', keys: [['linux', 'x64'], ['linux', 'x64AppImage']],
      beforeUpload: deps.beforeUpload,
      upload: step('upload', [{ key: ['linux', 'x64'], entry: f.prepared.entries.deb, format: 'deb' }, { key: ['linux', 'x64AppImage'], entry: f.prepared.entries.appimage, format: 'appimage' }]),
      manifest: step('manifest', { writes: [{ base: {}, doc: { platforms: { linux: {} } } }] }),
      docs: deps.docs, finalize: deps.finalize,
    }),
  } });
  m.log = () => undefined;
  m.preflightGitRepo = step('preflight');
  m.git = (repo, args) => (calls.push(`git ${args.join(' ')}`), { code: 0, stdout: 'c'.repeat(40) + '\n', stderr: '' });
  m.syncDocsRepo = step('sync', true);
  m.deployLinuxDocs = step('docs');
  m.linuxTags = async (version, evidence, verifyOnly) => {
    calls.push(verifyOnly ? 'tags check' : 'tags');
    if ((verifyOnly ? 'tags check' : 'tags') === fail) throw new Error(`${fail} failed`);
    return { status: 'remote', tags: ['v6.0.5', 'v6.0.5-linux'] };
  };
  const handoff = { loadReviewedEvidence: step('evidence', { acceptance: { target: { core: { commit: ENGINE_A } } } }) };
  return { m, calls, run: () => m.publishLinuxRelease('/x/a.deb', '/x/b.AppImage', handoff) };
}

const LINUX_ORDER = ['preflight', 'preflight', 'evidence', 'tags check', 'prepare', 'sync', 'upload', 'manifest', 'docs', 'tags', 'cleanup'];

test('release.js on Linux: both repos, then the tag check, before anything is prepared or uploaded; tags last', async () => {
  const r = linuxRelease();
  await r.run();
  assert.deepEqual(r.calls, LINUX_ORDER);
});

for (const fail of ['tags check', 'prepare', 'sync', 'upload', 'manifest', 'docs', 'tags']) {
  test(`release.js on Linux: a failed ${fail} runs nothing after it (the snapshots are removed)`, async () => {
    const r = linuxRelease({ fail });
    await assert.rejects(r.run(), new RegExp(`${fail} failed`));
    const at = LINUX_ORDER.indexOf(fail);
    const cleanup = at > LINUX_ORDER.indexOf('prepare') ? ['cleanup'] : [];
    assert.deepEqual(r.calls, [...LINUX_ORDER.slice(0, at + 1), ...cleanup]);
  });
}

test('the phase A bump commits only the two version fields as "Release vX.Y.Z", never on main', async t => {
  const r = repos(t);
  const m = new ReleaseManager();
  m.log = () => undefined;
  m.packagePath = path.join(r.app, FILES[0]);
  assert.throws(() => bumpForLinuxRelease(m, 'patch'), /not on main/);
  run(r.app, 'checkout', '-b', 'fixture/next');
  fs.writeFileSync(path.join(r.app, 'unrelated.txt'), 'stays out');
  const { version, commit } = bumpForLinuxRelease(m, 'patch');
  assert.equal(version, '6.0.5');
  assert.equal(run(r.app, 'log', '-1', '--format=%s', commit), 'Release v6.0.5');
  assert.deepEqual(run(r.app, 'diff-tree', '--no-commit-id', '--name-only', '-r', commit).split('\n').sort(), [...FILES].sort());
  assert.ok(fs.existsSync(path.join(r.app, 'unrelated.txt')));
  writeVersion(r.app, '9.9.9');
  assert.throws(() => bumpForLinuxRelease(m, 'patch'), /uncommitted changes/);
  assert.throws(() => bumpForLinuxRelease(m, 'huge'), /Unknown bump type/);
});

test('the publication check reads the AppImage under linux.x64AppImage; other platforms are unchanged', () => {
  const entry = { version: '6.0.5', url: publication.canonicalArtifactUrl('6.0.5', 'docs-assets', 'linux', 'appimage'), sha256: 'a'.repeat(64), bytes: 5 };
  const doc = { latest: { version: '6.0.5' }, platforms: { linux: { x64AppImage: entry, x64: { ...entry, url: 'deb' } } } };
  assert.doesNotThrow(() => publication.assertManifest(doc, entry, 'linux', '6.0.5', false, 'appimage'));
  assert.throws(() => publication.assertManifest(doc, entry, 'linux', '6.0.5', false), /differs from release artifact/);
  const mac = { version: '6.0.5', url: publication.canonicalArtifactUrl('6.0.5', 'docs-assets', 'mac'), sha256: 'b'.repeat(64), bytes: 5 };
  assert.doesNotThrow(() => publication.assertManifest({ latest: { version: '6.0.5' }, platforms: { mac: { arm64: mac } } }, mac, 'mac'));
});
