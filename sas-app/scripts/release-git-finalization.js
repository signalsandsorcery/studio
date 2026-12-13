const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: same } = require('node:util');
const { versionAtLeast } = require('./release-publication');

const MAIN = 'refs/heads/main';
const SHA = /^[0-9a-f]{40}$/;
function describeVersionFiles(manifest, lock) {
  const version = manifest.version;
  if (!versionAtLeast(version, '0.0.0') || lock.version !== version ||
      (lock.packages?.[''] && lock.packages[''].version !== version)) {
    throw new Error('Release package.json and package-lock.json versions disagree');
  }
  return version;
}

function assertVersionOnly(before, after, version) {
  const earlier = describeVersionFiles(...before);
  if (describeVersionFiles(...after) !== version || earlier === version || !versionAtLeast(version, earlier)) {
    throw new Error(`Expected a version bump from ${earlier} to ${version}`);
  }
  const withoutVersion = (value, index) => {
    const copy = structuredClone(value);
    delete copy.version;
    if (index === 1 && copy.packages?.['']) delete copy.packages[''].version;
    return copy;
  };
  if (!before.every((value, index) => same(withoutVersion(value, index), withoutVersion(after[index], index)))) {
    throw new Error('Release includes changes outside the two package version fields');
  }
}

async function finalizeReleaseGit({ repo, files, version, git: run, guard, confirm, verifyOnly = false, platformTag, published }) {
  const git = args => run(['--no-replace-objects', ...args]);
  if (!versionAtLeast(version, '0.0.0')) throw new Error('Invalid Git release version');
  if (platformTag !== undefined && !['mac', 'linux', 'windows'].includes(platformTag)) throw new Error(`Unknown release platform: ${platformTag}`);
  const tag = `v${version}`, tagRef = `refs/tags/${tag}`;
  // #561: `platformTag` adds `vX.Y.Z-<platform>`, this platform's own publication, at `published` (default: the release
  // commit when this run makes it, else local main's HEAD), pushed with the shared tag (or alone when the shared tag is
  // already on origin). Without it nothing changes.
  const own = platformTag ? `${tag}-${platformTag}` : null, ownRef = own ? `refs/tags/${own}` : null;
  const subject = `Release ${tag}`;
  const checked = args => {
    const result = git(args);
    if (result.code !== 0) throw new Error(`Git ${args[0]} failed: ${result.stderr.trim()}`);
    return result.stdout.trim();
  };
  const resolve = ref => checked(['rev-parse', '--verify', ref]);
  const ancestor = (first, last) => {
    const result = git(['merge-base', '--is-ancestor', first, last]);
    if (![0, 1].includes(result.code)) throw new Error(`Cannot verify Git ancestry: ${result.stderr.trim()}`);
    return result.code === 0;
  };
  const committedFiles = commit => files.map(file => JSON.parse(checked(['show', `${commit}:${file}`])));
  const workingFiles = () => files.map(file => JSON.parse(fs.readFileSync(path.join(repo, file), 'utf8')));
  function assertReleaseCommit(commit) {
    const [sha, parent, extra] = checked(['rev-list', '--parents', '-n', '1', commit]).split(' ');
    const names = checked(['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', commit]).split('\0').filter(Boolean);
    if (sha !== commit || !parent || extra || checked(['show', '-s', '--format=%s', commit]) !== subject ||
        !same([...names].sort(), [...files].sort())) {
      throw new Error(`Tag ${tag} is not bound to the intended release commit`);
    }
    assertVersionOnly(committedFiles(parent), committedFiles(commit), version);
    return parent;
  }
  const archived = require('./private-release-producer-policy').archivedReleases.get(version);
  function assertPublishedRelease(binding) {
    if (!archived) {
      assertReleaseCommit(binding.commit);
      return;
    }
    if (binding.object !== archived.object || binding.commit !== archived.commit) {
      throw new Error(`Origin ${tag} conflicts with the archived release identity`);
    }
    const app = path.posix.dirname(files[0]);
    if (resolve(`${binding.commit}^{tree}`) !== archived.tree ||
        resolve(`${binding.commit}:${app}/build/rust-release-readiness.json`) !== archived.readiness ||
        resolve(`${binding.commit}:${app}/build/release-evidence`) !== archived.evidence ||
        describeVersionFiles(...committedFiles(binding.commit)) !== version) {
      throw new Error(`Archived release inputs differ for ${tag}`);
    }
  }
  function localTagAt(name, label) {
    const result = git(['show-ref', '--verify', '--quiet', name]);
    if (result.code === 1) return undefined;
    if (result.code !== 0) throw new Error(`Cannot inspect local tag ${label}`);
    return { object: resolve(name), commit: resolve(`${name}^{commit}`) };
  }
  const localTag = () => localTagAt(tagRef, tag);
  const localOwn = () => (own ? localTagAt(ownRef, own) : undefined);
  /** The own tag's local binding at `commit`, made now if missing; null when origin already has it there. */
  function ownTagFor(remoteOwn, commit) {
    if (!own) return null;
    const local = localOwn();
    if (remoteOwn) {
      if (remoteOwn.commit !== commit) throw new Error(`${own} already names ${remoteOwn.commit}, not ${commit}`);
      if (local && !same(local, remoteOwn)) throw new Error(`Conflicting remote binding for ${own}`);
      return null;
    }
    if (local && local.commit !== commit) throw new Error(`Local tag ${own} names ${local.commit}, not ${commit}`);
    if (!local) checked(['tag', '-a', own, commit, '-m', `Release ${own}`]);
    return localOwn();
  }
  function inspectRemote() {
    const reads = checked(['remote', 'get-url', '--all', 'origin']).split('\n');
    const writes = checked(['remote', 'get-url', '--push', '--all', 'origin']).split('\n');
    if (reads.length !== 1 || !same(reads, writes)) throw new Error('Origin read and push endpoints disagree');
    const refs = new Map();
    const wanted = [MAIN, tagRef, `${tagRef}^{}`, ...(own ? [ownRef, `${ownRef}^{}`] : [])];
    for (const line of checked(['ls-remote', '--', 'origin', ...wanted]).split('\n')) {
      const [sha, ref] = line.split('\t');
      if (!SHA.test(sha) || !wanted.includes(ref) || refs.has(ref)) {
        throw new Error('Invalid origin release refs');
      }
      refs.set(ref, sha);
    }
    const main = refs.get(MAIN);
    if (!main) throw new Error('Origin main is missing');
    if (git(['cat-file', '-e', `${main}^{commit}`]).code !== 0) {
      checked(['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', main]);
    }
    const object = refs.get(tagRef);
    const remoteTag = object ? { object, commit: refs.get(`${tagRef}^{}`) ?? object } : undefined;
    const ownObject = own ? refs.get(ownRef) : undefined;
    const remoteOwn = ownObject ? { object: ownObject, commit: refs.get(`${ownRef}^{}`) ?? ownObject } : undefined;
    return { endpoint: reads[0], main, tag: remoteTag, own: remoteOwn };
  }
  function assertCheckout(commit) {
    if (checked(['symbolic-ref', '--quiet', 'HEAD']) !== MAIN) throw new Error('Release finalization requires local main');
    if (!verifyOnly && describeVersionFiles(...workingFiles()) !== version) throw new Error('Working package version differs from requested release');
    if (commit && !ancestor(commit, resolve('HEAD'))) throw new Error(`Release commit for ${tag} is outside local main`);
  }
  function remoteConfirmed(remote, expected) {
    if (!remote.tag) return false;
    if (expected && !same(remote.tag, expected)) throw new Error(`Conflicting remote binding for ${tag}`);
    if (git(['cat-file', '-e', `${remote.tag.commit}^{commit}`]).code !== 0 || !ancestor(remote.tag.commit, remote.main)) throw new Error(`Remote tag ${tag} is outside origin main`);
    return true;
  }

  guard();
  assertCheckout();
  let local = localTag();
  const remote = inspectRemote();
  if (remote.tag) {
    if (local && !same(local, remote.tag)) throw new Error(`Conflicting remote binding for ${tag}`);
    remoteConfirmed(remote, local);
    assertPublishedRelease(remote.tag);
    assertCheckout(remote.tag.commit);
    if (!own || verifyOnly) return { status: 'remote', tag, commit: remote.tag.commit };
    // #561: the shared tag is published (by this platform's earlier run or another platform): only the own tag is left.
    const head = published ?? resolve('HEAD');
    if (!ancestor(head, remote.main)) throw new Error(`${own} must name a commit on origin main; local main has unpublished commits`);
    const pendingOwn = ownTagFor(remote.own, head);
    const result = status => ({ status, tag, commit: remote.tag.commit, platformTag: own });
    if (!pendingOwn) return result('remote');
    const approvedOwn = await confirm({ tag: own, tags: [own], commit: head, updateMain: false });
    guard();
    if (!same(localOwn(), pendingOwn)) throw new Error(`Local tag ${own} changed while awaiting approval`);
    const now = inspectRemote();
    if (now.endpoint !== remote.endpoint) throw new Error('Origin endpoint changed while awaiting approval');
    if (now.own) {
      if (same(now.own, pendingOwn)) return result('remote');
      throw new Error(`Conflicting remote binding for ${own}`);
    }
    if (!approvedOwn) return result('local');
    const pushedOwn = git(['-c', 'remote.origin.mirror=false', 'push', '--atomic', '--no-follow-tags', 'origin', `${pendingOwn.object}:${ownRef}`]);
    if (!same(inspectRemote().own, pendingOwn)) throw new Error(`Remote ${own} is unconfirmed; the local tag remains for retry. ${pushedOwn.stderr.trim()}`);
    return result('remote');
  }

  if (archived) throw new Error(`Published archived tag ${tag} is missing from origin`);
  if (verifyOnly) {
    if (local) {
      const parent = assertReleaseCommit(local.commit);
      assertCheckout(local.commit);
      if (!ancestor(local.commit, remote.main) && parent !== remote.main) {
        throw new Error(`Origin main diverged from ${tag}; resolve it before releasing`);
      }
    }
    return;
  }

  const head = resolve('HEAD');
  const commit = local?.commit ?? head;
  assertCheckout(commit);
  let release = local?.commit;
  if (!release && describeVersionFiles(...committedFiles(head)) === version) release = head;
  if (!release) {
    if (head !== remote.main) throw new Error('Origin main changed or local main has other unpublished commits');
    assertVersionOnly(committedFiles(head), workingFiles(), version);
    checked(['commit', '--only', '-m', subject, '--', ...files]);
    release = resolve('HEAD');
  }
  const parent = assertReleaseCommit(release);
  const updateMain = !ancestor(release, remote.main);
  if (updateMain && parent !== remote.main) throw new Error(`Origin main diverged from ${tag}; preserve the local refs and resolve it before retrying`);
  if (!local) {
    checked(['tag', '-a', tag, release, '-m', `Release version ${version}`]);
    local = localTag();
  }
  if (local?.commit !== release) throw new Error(`Local tag ${tag} changed during finalization`);
  const ownLocal = ownTagFor(remote.own, published ?? release);
  const done = status => ({ status, tag, commit: release, ...(own ? { platformTag: own } : {}) });
  const approved = await confirm({ tag, ...(own ? { tags: [tag, ...(ownLocal ? [own] : [])] } : {}), commit: release, updateMain });

  guard();
  assertCheckout(release);
  if (!same(localTag(), local)) throw new Error(`Local tag ${tag} changed while awaiting approval`);
  if (ownLocal && !same(localOwn(), ownLocal)) throw new Error(`Local tag ${own} changed while awaiting approval`);
  const current = inspectRemote();
  if (current.endpoint !== remote.endpoint) throw new Error('Origin endpoint changed while awaiting approval');
  if (ownLocal && current.own && !same(current.own, ownLocal)) throw new Error(`Conflicting remote binding for ${own}`);
  const ownLeft = Boolean(ownLocal && !current.own);
  const sharedDone = remoteConfirmed(current, local);
  if (sharedDone && !ownLeft) return done('remote');
  if (!approved) return done('local');
  if (!sharedDone && current.main !== remote.main) throw new Error('Origin main changed while awaiting approval; retry with a fresh push decision');
  // Pin both source objects and send the branch/tag as one non-force transaction.
  const push = git(['-c', 'remote.origin.mirror=false', 'push', '--atomic', '--no-follow-tags', 'origin',
    ...(sharedDone ? [] : [...(updateMain ? [`${release}:${MAIN}`] : []), `${local.object}:${tagRef}`]),
    ...(ownLeft ? [`${ownLocal.object}:${ownRef}`] : [])]);
  // Git transport can fail after the server accepts the transaction. Only the
  // observed refs can establish success.
  const final = inspectRemote();
  if (final.endpoint !== remote.endpoint) throw new Error('Origin endpoint changed during the push');
  if (!remoteConfirmed(final, local)) {
    throw new Error(`Remote release ${tag} is unconfirmed; local commit and tag remain for retry. ${push.stderr.trim()}`);
  }
  if (ownLeft && !same(final.own, ownLocal)) throw new Error(`Remote ${own} is unconfirmed; the local tag remains for retry. ${push.stderr.trim()}`);
  return done('remote');
}

/**
 * #561: the tags of one platform's publication, for a platform whose version bump was merged before it built (Linux:
 * phase A's PR carries a version-only commit titled `Release vX.Y.Z`). Two annotated tags, pushed together (never a
 * branch):
 * - `vX.Y.Z`, the shared tag, at that release commit, if no platform has published X.Y.Z yet; already on origin, it
 *   is checked instead (on origin main), and this platform's engine must be the one it was published with
 *   (`leaderPin(commit)` against `enginePin`: publishing an existing version on another engine needs a bump);
 * - `vX.Y.Z-<platform>` at `published`, the origin main commit whose evidence this run published. Already on origin
 *   at another commit, the platform has published X.Y.Z: refused (the uploads are create-only; bump to publish again).
 *   #581: given `record` (the platform's committed release record, repo-relative), `published` is the newest commit
 *   on origin main's first-parent line that added or changed it (the release PR's merge), never main's later HEAD; a
 *   record not on origin main, or whose checked-out bytes differ from origin main's, is refused.
 * A re-run after a declined or failed push finds its local tags and continues; after a successful push it answers
 * `remote` without writing. `verifyOnly` makes every check and writes nothing (`checked`).
 */
async function finalizePlatformTags({ repo, files, version, platform, published, record, enginePin, leaderPin, git: run, guard, confirm, verifyOnly = false }) {
  const git = args => run(['--no-replace-objects', ...args]);
  if (!versionAtLeast(version, '0.0.0')) throw new Error('Invalid Git release version');
  if (!['mac', 'linux', 'windows'].includes(platform)) throw new Error(`Unknown release platform: ${platform}`);
  if (!record && !SHA.test(published ?? '')) throw new Error('The published commit must be a full commit id');
  const shared = `v${version}`, own = `v${version}-${platform}`;
  const ref = tag => `refs/tags/${tag}`;
  const subject = `Release ${shared}`;
  const checked = args => {
    const result = git(args);
    if (result.code !== 0) throw new Error(`Git ${args[0]} failed: ${result.stderr.trim()}`);
    return result.stdout.trim();
  };
  const resolve = name => checked(['rev-parse', '--verify', name]);
  const ancestor = (first, last) => {
    const result = git(['merge-base', '--is-ancestor', first, last]);
    if (![0, 1].includes(result.code)) throw new Error(`Cannot verify Git ancestry: ${result.stderr.trim()}`);
    return result.code === 0;
  };
  const committedFiles = commit => files.map(file => JSON.parse(checked(['show', `${commit}:${file}`])));
  const localTag = tag => {
    const result = git(['show-ref', '--verify', '--quiet', ref(tag)]);
    if (result.code === 1) return undefined;
    if (result.code !== 0) throw new Error(`Cannot inspect local tag ${tag}`);
    return { object: resolve(ref(tag)), commit: resolve(`${ref(tag)}^{commit}`) };
  };
  function inspectRemote() {
    const reads = checked(['remote', 'get-url', '--all', 'origin']).split('\n');
    const writes = checked(['remote', 'get-url', '--push', '--all', 'origin']).split('\n');
    if (reads.length !== 1 || !same(reads, writes)) throw new Error('Origin read and push endpoints disagree');
    const wanted = [MAIN, ref(shared), `${ref(shared)}^{}`, ref(own), `${ref(own)}^{}`];
    const refs = new Map();
    for (const line of checked(['ls-remote', '--', 'origin', ...wanted]).split('\n').filter(Boolean)) {
      const [sha, name] = line.split('\t');
      if (!SHA.test(sha) || !wanted.includes(name) || refs.has(name)) throw new Error('Invalid origin release refs');
      refs.set(name, sha);
    }
    const main = refs.get(MAIN);
    if (!main) throw new Error('Origin main is missing');
    if (git(['cat-file', '-e', `${main}^{commit}`]).code !== 0) {
      checked(['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', main]);
    }
    const tagOf = tag => {
      const object = refs.get(ref(tag));
      return object ? { object, commit: refs.get(`${ref(tag)}^{}`) ?? object } : undefined;
    };
    return { endpoint: reads[0], main, tags: { [shared]: tagOf(shared), [own]: tagOf(own) } };
  }
  /** #581: the origin main commit that landed this platform's record at main's bytes: what this run published. */
  function recordCommit(main) {
    const blob = git(['rev-parse', '--verify', '--quiet', `${main}:${record}`]);
    const commit = blob.code !== 0 ? '' :
      checked(['log', '--first-parent', '--no-renames', '--diff-filter=AM', '-n', '1', '--format=%H', main, '--', record]);
    if (!commit) throw new Error(`The release record ${record} is not on origin main; merge it before publishing`);
    if (checked(['hash-object', '--', record]) !== blob.stdout.trim()) {
      throw new Error(`The release record ${record} differs from origin main's; publish only the merged record`);
    }
    return commit;
  }
  /** The version-only commit titled `Release vX.Y.Z` on origin main that the shared tag names. */
  function releaseCommit(main) {
    const found = checked(['log', '--format=%H%x09%s', main]).split('\n')
      .map(line => line.split('\t')).filter(([, s]) => s === subject).map(([sha]) => sha);
    if (found.length !== 1) {
      throw new Error(`Expected one commit titled "${subject}" on origin main (the version bump merged before the build), found ${found.length}`);
    }
    const [commit] = found;
    const [sha, parent, extra] = checked(['rev-list', '--parents', '-n', '1', commit]).split(' ');
    const names = checked(['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', commit]).split('\0').filter(Boolean);
    if (sha !== commit || !parent || extra || !same([...names].sort(), [...files].sort())) {
      throw new Error(`"${subject}" must be a single-parent commit that changes only ${files.join(' and ')}`);
    }
    assertVersionOnly(committedFiles(parent), committedFiles(commit), version);
    return commit;
  }

  guard();
  if (checked(['symbolic-ref', '--quiet', 'HEAD']) !== MAIN) throw new Error('Release finalization requires local main');
  const remote = inspectRemote();
  if (record) published = recordCommit(remote.main);
  if (git(['cat-file', '-e', `${published}^{commit}`]).code !== 0 || !ancestor(published, remote.main)) {
    throw new Error(`The published commit ${published} is not on origin main`);
  }
  if (describeVersionFiles(...committedFiles(published)) !== version) throw new Error(`The published commit is not at version ${version}`);
  const ownRemote = remote.tags[own];
  if (ownRemote && ownRemote.commit !== published) {
    throw new Error(`${own} already names ${ownRemote.commit}: ${platform} ${version} is published; bump the version to publish again`);
  }

  // Each tag: its commit, its remote binding (or none), its local binding (made now if missing).
  const plan = [];
  const sharedRemote = remote.tags[shared];
  if (sharedRemote) {
    if (!ancestor(sharedRemote.commit, remote.main)) throw new Error(`Remote tag ${shared} is outside origin main`);
    if (!ownRemote) {
      const leader = leaderPin(sharedRemote.commit);
      if (!leader || leader !== enginePin) {
        throw new Error(`${shared} was published with engine ${leader ?? 'unknown'}, this ${platform} build carries ${enginePin}: bump the version`);
      }
    }
    plan.push({ tag: shared, commit: sharedRemote.commit, remote: sharedRemote });
  } else {
    const release = releaseCommit(remote.main);
    if (!ancestor(release, published)) throw new Error(`The published commit does not descend from "${subject}"`);
    plan.push({ tag: shared, commit: release });
  }
  plan.push({ tag: own, commit: published, remote: ownRemote });

  // verifyOnly (before any upload): every refusal above and the local tags' bindings, nothing written.
  for (const item of plan) {
    let local = localTag(item.tag);
    if (item.remote) {
      if (local && !same(local, item.remote)) throw new Error(`Conflicting remote binding for ${item.tag}`);
      continue;
    }
    if (local && local.commit !== item.commit) throw new Error(`Local tag ${item.tag} names ${local.commit}, not ${item.commit}`);
    if (verifyOnly) continue;
    if (!local) {
      checked(['tag', '-a', item.tag, item.commit, '-m', `Release ${item.tag}`]);
      local = localTag(item.tag);
    }
    item.local = local;
  }
  const pending = plan.filter(item => !item.remote);
  const tags = plan.map(item => item.tag);
  if (verifyOnly) return { status: 'checked', tags, commit: published };
  if (pending.length === 0) return { status: 'remote', tags, commit: published };

  const approved = await confirm({ tags: pending.map(item => item.tag), commit: published });
  guard();
  for (const item of pending) {
    if (!same(localTag(item.tag), item.local)) throw new Error(`Local tag ${item.tag} changed while awaiting approval`);
  }
  const current = inspectRemote();
  if (current.endpoint !== remote.endpoint) throw new Error('Origin endpoint changed while awaiting approval');
  for (const item of pending) {
    if (current.tags[item.tag]) throw new Error(`${item.tag} appeared on origin while awaiting approval; re-run to check it`);
  }
  if (!approved) return { status: 'local', tags, commit: published };
  // Both tags in one non-force transaction; no branch moves.
  const push = git(['-c', 'remote.origin.mirror=false', 'push', '--atomic', '--no-follow-tags', 'origin',
    ...pending.map(item => `${item.local.object}:${ref(item.tag)}`)]);
  const final = inspectRemote();
  for (const item of pending) {
    if (!same(final.tags[item.tag], item.local)) {
      throw new Error(`Remote ${item.tag} is unconfirmed; the local tags remain for retry. ${push.stderr.trim()}`);
    }
  }
  return { status: 'remote', tags, commit: published };
}

module.exports = { finalizeReleaseGit, finalizePlatformTags };
