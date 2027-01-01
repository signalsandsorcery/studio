/**
 * #561: the shared publication flow (release-platform.js) and its macOS adapter (release-platform-mac.js). The bucket,
 * docs and git are doubles; nothing is uploaded.
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const coordination = require('../release-manifest-coordination');
const publication = require('../release-publication');
const { publishPlatform: publish, assertAdapter, assertOwnKeysOnly } = require('../release-platform');
const { macAdapter } = require('../release-platform-mac');

/** No test asks GitHub for a tag: `verified` keeps what the flow wanted checked. */
const verified = [];
const publishPlatform = (a, options) => publish(a, { verifySource: async (...args) => { verified.push(args); }, ...options });

const STEPS = ['beforeUpload', 'upload', 'manifest', 'docs', 'afterDocs', 'finalize'];

/** A recording adapter; `fail` names the step that throws, `over` replaces parts. */
function adapter({ platform = 'linux', keys = [['linux', 'x64'], ['linux', 'x64AppImage']], fail = null, over = {} } = {}) {
  const events = [];
  const step = (name, answer) => async (...args) => {
    events.push(name);
    if (name === fail) throw new Error(`${name} failed`);
    return typeof answer === 'function' ? answer(...args) : answer;
  };
  const a = {
    platform, keys,
    beforeUpload: step('beforeUpload'),
    recoverBeforeUpload: () => events.push('recoverBeforeUpload'),
    upload: step('upload', () => keys.map(key => ({ key, entry: { version: '6.0.5' } }))),
    manifest: step('manifest', { writes: [{ base: doc(), doc: doc() }] }),
    docs: step('docs'),
    afterDocs: step('afterDocs'),
    finalize: step('finalize', { status: 'remote' }),
    ...over,
  };
  return { a, events };
}

function doc(platforms = {}) {
  return { latest: { version: '6.0.4' }, platforms: { mac: { arm64: { version: '6.0.4' } }, windows: { x64: { version: '6.0.4' } }, ...platforms }, versions: [] };
}

test('the steps run once each, in the shared order', async () => {
  const { a, events } = adapter();
  const r = await publishPlatform(a);
  assert.deepEqual(events, STEPS);
  assert.deepEqual(r.steps, STEPS);
  assert.deepEqual(r.release, { status: 'remote' });
});

for (const fail of STEPS) {
  test(`a failed ${fail} runs nothing after it`, async () => {
    const { a, events } = adapter({ fail });
    await assert.rejects(publishPlatform(a), new RegExp(`${fail} failed`));
    const at = STEPS.indexOf(fail);
    assert.deepEqual(events.filter(e => e !== 'recoverBeforeUpload'), STEPS.slice(0, at + 1));
    assert.equal(events.includes('recoverBeforeUpload'), fail === 'beforeUpload');
  });
}

test('the optional steps may be absent', async () => {
  const { a, events } = adapter({ over: { beforeUpload: undefined, afterDocs: undefined, recoverBeforeUpload: undefined } });
  await publishPlatform(a);
  assert.deepEqual(events, ['upload', 'manifest', 'docs', 'finalize']);
});

test('an adapter must be its platform\'s, with its own keys and every required step', () => {
  const ok = adapter().a;
  assert.doesNotThrow(() => assertAdapter(ok));
  assert.throws(() => assertAdapter({ ...ok, platform: 'beos' }), /Unknown release platform/);
  assert.throws(() => assertAdapter({ ...ok, keys: [] }), /at least one manifest key/);
  assert.throws(() => assertAdapter({ ...ok, keys: [['mac', 'arm64']] }), /not one of its own/);
  assert.throws(() => assertAdapter({ ...ok, keys: [['linux', 'x64'], ['linux', 'x64']] }), /named twice/);
  for (const step of ['upload', 'manifest', 'docs', 'finalize']) {
    assert.throws(() => assertAdapter({ ...ok, [step]: undefined }), new RegExp(`no ${step} step`));
  }
  assert.throws(() => assertAdapter({ ...ok, afterDocs: 'yes' }), /afterDocs is not a step/);
});

test('the uploads must be exactly one per key: a missing, foreign or doubled upload stops before the manifest', async () => {
  const cases = [
    [keys => keys.slice(1), /no upload for linux.x64/],
    [keys => [...keys, ['mac', 'arm64']], /mac.arm64 is not one of its keys/],
    [keys => [...keys, keys[0]], /two uploads for linux.x64/],
  ];
  for (const [shape, error] of cases) {
    const { a, events } = adapter();
    a.upload = async () => shape(a.keys).map(key => ({ key, entry: {} }));
    await assert.rejects(publishPlatform(a), error);
    assert.ok(!events.includes('manifest'));
  }
  const { a } = adapter();
  a.upload = async () => a.keys.map(key => ({ key }));
  await assert.rejects(publishPlatform(a), /has no entry/);
});

test('a manifest step that reports no write stops before the docs', async () => {
  for (const answer of [undefined, {}, { writes: [] }]) {
    const { a, events } = adapter({ over: {} });
    a.manifest = async () => answer;
    await assert.rejects(publishPlatform(a), /reported no write/);
    assert.ok(!events.includes('docs'));
  }
});

// One platform's publication never changes another's entries: mac, linux and windows, each against the others.
for (const [platform, keys] of [['mac', [['mac', 'arm64']]], ['linux', [['linux', 'x64'], ['linux', 'x64AppImage']]], ['windows', [['windows', 'x64']]]]) {
  test(`a ${platform} manifest write that changes another platform's entry stops before the docs`, async () => {
    const others = [['mac', 'arm64'], ['windows', 'x64'], ['linux', 'x64'], ['linux', 'x64AppImage']].filter(([p]) => p !== platform);
    for (const [p, arch] of others) {
      const base = doc({ linux: { x64: { version: '6.0.4' }, x64AppImage: { version: '6.0.4' } } });
      const changed = structuredClone(base);
      changed.platforms[p][arch] = { version: '9.9.9' };
      const { a, events } = adapter({ platform, keys });
      a.manifest = async () => ({ writes: [{ base, doc: changed }] });
      await assert.rejects(publishPlatform(a), new RegExp(`changed ${p}.${arch}`));
      assert.ok(!events.includes('docs'));
      // its own keys may change, and a new platform's entry from nowhere is a change too
      const own = structuredClone(base);
      for (const [, k] of keys) own.platforms[platform][k] = { version: '6.0.5' };
      assert.doesNotThrow(() => assertOwnKeysOnly(base, own, keys));
    }
    assert.throws(() => assertOwnKeysOnly(doc(), doc({ solaris: { sparc: {} } }), keys), /solaris.sparc/);
  });
}

test('uploadManifestWithBase answers the same manifest as uploadManifest, and the base it merged', async () => {
  const entry = {
    version: '6.0.5', url: publication.canonicalArtifactUrl('6.0.5', 'fixture-bucket', 'mac'), sha256: 'a'.repeat(64),
    bytes: 166, size: '0.0 MB', date: '2026-12-03T00:00:00Z',
  };
  const seed = { latest: { version: '6.0.4', date: '2026-12-01T00:00:00Z' }, platforms: { windows: { x64: { version: '6.0.4', url: 'w' } } }, versions: [] };
  const memory = () => {
    let state = { generation: '0', doc: null };
    return { read: () => structuredClone(state), write: (generation, doc) => { state = { generation: String(Number(generation) + 1), doc: structuredClone(doc) }; } };
  };
  const plain = await coordination.uploadManifest(memory(), seed, 'mac', entry);
  const { base, doc: withBase } = await coordination.uploadManifestWithBase(memory(), seed, 'mac', entry);
  assert.deepEqual(withBase, plain);
  assert.deepEqual(base.platforms.windows, seed.platforms.windows);
  assert.doesNotThrow(() => assertOwnKeysOnly(base, withBase, [['mac', 'arm64']]));
});

/** A release manager double that records the calls the mac adapter makes. */
function manager({ fail = null } = {}) {
  const calls = [];
  const rec = (name, answer) => async (...args) => {
    calls.push(name);
    if (name === fail) throw new Error(`${name} failed`);
    return typeof answer === 'function' ? answer(...args) : answer;
  };
  const sync = (name, answer) => (...args) => {
    calls.push(name);
    if (name === fail) throw new Error(`${name} failed`);
    return typeof answer === 'function' ? answer(...args) : answer;
  };
  const m = {
    calls,
    log: () => undefined,
    syncDocsRepo: rec('syncDocsRepo', true),
    publishReleaseNotes: rec('publishReleaseNotes', { pageUrl: 'https://signalsandsorcery.com/release-notes/6.0.5.html' }),
    logRecoveryBeforeUpload: sync('logRecoveryBeforeUpload'),
    uploadToGCP: rec('uploadToGCP', (artifact) => ({ arch: 'arm64', url: `u/${artifact}` })),
    updateDownloadsJSON: sync('updateDownloadsJSON', (version, results, platform, notes) => {
      m.seenManifest = { version, results, platform, notes };
    }),
    verifyLocalDownloadsManifest: sync('verifyLocalDownloadsManifest'),
    uploadDownloadsManifest: rec('uploadDownloadsManifest', () => {
      m.manifestPublication = { writes: [{ base: doc(), doc: doc() }] };
    }),
    deployDocs: rec('deployDocs'),
    verifyVersionConsistency: sync('verifyVersionConsistency', { ok: true }),
    commitAndTag: rec('commitAndTag', { status: 'remote', tag: 'v6.0.5' }),
  };
  return m;
}

const MAC_ORDER = ['syncDocsRepo', 'publishReleaseNotes', 'uploadToGCP', 'updateDownloadsJSON', 'verifyLocalDownloadsManifest',
  'uploadDownloadsManifest', 'deployDocs', 'verifyVersionConsistency', 'commitAndTag'];

test('mac: the release manager\'s steps run in the order release.js ran them, with key mac.arm64 only', async () => {
  const m = manager();
  const a = macAdapter(m, { version: '6.0.5', artifacts: ['x.dmg'], publishCurrent: false });
  assert.deepEqual(a.keys, [['mac', 'arm64']]);
  const r = await publishPlatform(a);
  assert.deepEqual(m.calls, MAC_ORDER);
  assert.deepEqual(r.uploads, [{ key: ['mac', 'arm64'], entry: { arch: 'arm64', url: 'u/x.dmg', version: '6.0.5', sourceUrl: publication.releaseSourceUrl('6.0.5', 'mac') } }]);
  assert.deepEqual(m.seenManifest, { version: '6.0.5', results: [{ arch: 'arm64', url: 'u/x.dmg', version: '6.0.5', sourceUrl: publication.releaseSourceUrl('6.0.5', 'mac') }], platform: 'mac', notes: 'https://signalsandsorcery.com/release-notes/6.0.5.html' });
  assert.deepEqual(r.release, { status: 'remote', tag: 'v6.0.5' });
});

for (const fail of MAC_ORDER.filter(s => s !== 'verifyVersionConsistency')) {
  test(`mac: a failed ${fail} runs nothing after it`, async () => {
    const m = manager({ fail });
    await assert.rejects(publishPlatform(macAdapter(m, { version: '6.0.5', artifacts: ['x.dmg'], publishCurrent: true })), new RegExp(`${fail} failed`));
    const before = MAC_ORDER.slice(0, MAC_ORDER.indexOf(fail) + 1);
    const recovery = ['syncDocsRepo', 'publishReleaseNotes'].includes(fail) ? ['logRecoveryBeforeUpload'] : [];
    assert.deepEqual(m.calls, [...before, ...recovery]);
  });
}

test('mac: the recovery advice says whether the version was bumped', async () => {
  for (const publishCurrent of [true, false]) {
    const m = manager({ fail: 'publishReleaseNotes' });
    let bumped;
    m.logRecoveryBeforeUpload = (version, b) => { bumped = b; };
    await assert.rejects(publishPlatform(macAdapter(m, { version: '6.0.5', artifacts: ['x.dmg'], publishCurrent })));
    assert.equal(bumped, !publishCurrent);
  }
});

test('mac: a false docs sync, a null upload, two DMGs or a failed post-check publish nothing further', async () => {
  let m = manager();
  m.syncDocsRepo = async () => false;
  await assert.rejects(publishPlatform(macAdapter(m, { version: '6.0.5', artifacts: ['x.dmg'] })), /docs sync did not complete/);
  m = manager();
  m.uploadToGCP = async () => null;
  await assert.rejects(publishPlatform(macAdapter(m, { version: '6.0.5', artifacts: ['x.dmg'] })), /upload did not complete/);
  assert.ok(!m.calls.includes('updateDownloadsJSON'));
  m = manager();
  await assert.rejects(publishPlatform(macAdapter(m, { version: '6.0.5', artifacts: ['x.dmg', 'y.dmg'] })), /Exactly one arm64 upload/);
  assert.ok(!m.calls.includes('updateDownloadsJSON'));
  m = manager();
  m.verifyVersionConsistency = () => ({ ok: false, errors: ['drift'] });
  await assert.rejects(publishPlatform(macAdapter(m, { version: '6.0.5', artifacts: ['x.dmg'] })), /Post-release version consistency check failed/);
  assert.ok(!m.calls.includes('commitAndTag'));
});

test('mac: no release notes leaves the notes URL null', async () => {
  const m = manager();
  m.publishReleaseNotes = async () => null;
  await publishPlatform(macAdapter(m, { version: '6.0.5', artifacts: ['x.dmg'] }));
  assert.equal(m.seenManifest.notes, null);
});

// S-1330: GPL-3.0 asks for the source of the very version that people download.
test('each entry gets the link to its platform\'s source, and the link is checked after the tags are pushed', async () => {
  const { a, events } = adapter();
  const seen = [];
  a.manifest = async uploads => { seen.push(...uploads); return { writes: [{ base: doc(), doc: doc() }] }; };
  await publishPlatform(a, { verifySource: async (...args) => { events.push('source'); seen.push(args); } });
  const sourceUrl = 'https://github.com/signalsandsorcery/studio/tree/v6.0.5-linux';
  assert.deepEqual(seen.slice(0, 2).map(({ entry }) => entry), [{ version: '6.0.5', sourceUrl }, { version: '6.0.5', sourceUrl }]);
  assert.deepEqual(seen.slice(2), [['6.0.5', 'linux', {}]], 'two installers, one tag, one check');
  assert.deepEqual(events.slice(-2), ['finalize', 'source']);
});

test('a source link that leads nowhere fails the publication, at once when the tag was not pushed', async () => {
  for (const [status, options] of [['remote', {}], ['local', { attempts: 1 }], ['skipped', { attempts: 1 }]]) {
    const { a } = adapter({ over: { finalize: async () => ({ status }) } });
    const verifySource = async (version, platform, given) => { assert.deepEqual(given, options); throw new Error('no tag'); };
    await assert.rejects(publishPlatform(a, { verifySource }), /no tag/);
  }
});

test('mac: a release.js that leaves the source link out stops before the manifest is public', async () => {
  const m = manager();
  m.downloadPreview = { entry: { version: '6.0.5' } };
  await assert.rejects(publishPlatform(macAdapter(m, { version: '6.0.5', artifacts: ['x.dmg'] })), /does not name the installer's source/);
  assert.ok(!m.calls.includes('uploadDownloadsManifest'));
  const good = manager();
  good.downloadPreview = { entry: { version: '6.0.5', sourceUrl: publication.releaseSourceUrl('6.0.5', 'mac') } };
  await publishPlatform(macAdapter(good, { version: '6.0.5', artifacts: ['x.dmg'] }));
});
