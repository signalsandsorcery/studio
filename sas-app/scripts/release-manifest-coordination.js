// Shared publication: the object generation fences the cloud write, and Git
// fast-forward pushes fence the docs projection. No remote is force-updated.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { isDeepStrictEqual: same } = require('util');
const publication = require('./release-publication');

const ATTEMPTS = 8;

/**
 * A fresh temporary directory, by its long path. On Windows `os.tmpdir()` can be an 8.3 short form
 * (`C:\\Users\\STEVEH~1\\...`), and gcloud's local-path matching does not resolve `~` short names ("matched no objects or
 * files"), so every path handed to gcloud must come from here. `realpathSync.native` asks the OS for the long form.
 */
function longTempDir(prefix, { tmpdir = os.tmpdir(), platform = process.platform, realpath = fs.realpathSync.native } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpdir, prefix));
  return platform === 'win32' ? realpath(dir) : dir;
}


/** Windows: the Cloud SDK root, from `gcloud.cmd` on PATH (`<root>\bin\gcloud.cmd`). */
function gcloudRootFromPath() {
  const first = execFileSync('where', ['gcloud.cmd'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim();
  if (!first) throw new Error('gcloud.cmd is not on PATH (install the Google Cloud SDK)');
  return path.dirname(path.dirname(first));
}

/**
 * The program and arguments that run `gcloud <args>`. macOS and Linux: `gcloud` itself, as before. Windows: the SDK's
 * own entry point (`<root>\lib\gcloud.py`) under its Python (CLOUDSDK_PYTHON, else the SDK's bundled one), which is
 * what `gcloud.cmd` runs: execFileSync cannot start a .cmd without a shell, and a shell would re-quote the arguments.
 */
function gcloudCommand(args, platform = process.platform, env = process.env, sdkRoot = gcloudRootFromPath) {
  if (platform !== 'win32') return ['gcloud', args];
  const root = env.CLOUDSDK_ROOT_DIR || sdkRoot();
  const python = env.CLOUDSDK_PYTHON || path.join(root, 'platform', 'bundledpython', 'python.exe');
  return [python, [path.join(root, 'lib', 'gcloud.py'), ...args]];
}

/** The default runner for the release's commands: execFileSync, with `gcloud` started as {@link gcloudCommand} says. */
function runCommand(program, args, options) {
  if (program !== 'gcloud') return execFileSync(program, args, options);
  const [p, a] = gcloudCommand(args);
  return execFileSync(p, a, options);
}
const encode = doc => JSON.stringify(doc, null, 2);
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const version = value => publication.versionAtLeast(value, '0.0.0');
const safeKey = key => !['__proto__', 'constructor', 'prototype'].includes(key);
const hasBytes = entry => typeof entry.sha256 === 'string' && Number.isSafeInteger(entry.bytes);
function validate(doc) {
  if (!record(doc) || !record(doc.platforms) || (doc.versions !== undefined && !Array.isArray(doc.versions))) {
    throw new Error('Existing download manifest is missing its platform records');
  }
  return doc;
}

function compare(a, b) {
  return a.localeCompare(b, 'en', { numeric: true });
}

const artifactFields = ['url', 'bytes', 'sha256', 'releaseNotesUrl', 'sourceUrl'];
function selectEntry(current, incoming) {
  if (!record(incoming) || (incoming.version !== undefined && !version(incoming.version))) {
    throw new Error('Malformed platform release entry');
  }
  if (!current) return incoming;
  if (!record(current) || (current.version !== undefined && !version(current.version))) {
    throw new Error('Malformed platform release entry');
  }
  if (!current.version || !incoming.version || compare(current.version, incoming.version) === 0) {
    if (current.version === incoming.version && hasBytes(current) && hasBytes(incoming) &&
        (current.releaseNotesUrl ?? null) !== (incoming.releaseNotesUrl ?? null)) {
      throw new Error(`Conflicting release notes identity for ${incoming.version}`);
    }
    for (const field of artifactFields) {
      if (current[field] != null && incoming[field] != null && current[field] !== incoming[field]) {
        throw new Error(`Conflicting artifact identity for ${incoming.version || current.version}`);
      }
    }
    // A legacy record can be completed with the matching verified identity.
    return hasBytes(incoming) && !hasBytes(current)
      ? { ...current, ...incoming }
      : { ...incoming, ...current };
  }
  return compare(current.version, incoming.version) > 0 ? current : incoming;
}

function mergeHistory(preferred, earlier) {
  const byVersion = new Map();
  for (const item of [...earlier, ...preferred]) {
    if (!record(item) || !version(item.version)) throw new Error('Malformed release history entry');
    const prior = byVersion.get(item.version);
    const downloads = { ...(prior?.downloads || {}) };
    for (const [platform, arches] of Object.entries(item.downloads || {})) {
      if (!safeKey(platform) || !record(arches) || !Object.keys(arches).every(safeKey)) {
        throw new Error('Malformed release history downloads');
      }
      downloads[platform] = { ...downloads[platform], ...arches };
    }
    byVersion.set(item.version, { ...prior, ...item, downloads });
  }
  return [...byVersion.values()].sort((a, b) => compare(b.version, a.version)).slice(0, 10);
}

function mergeManifests(preferred, earlier) {
  validate(preferred);
  validate(earlier);
  const platforms = {};
  for (const documents of [preferred, earlier]) {
    for (const [platform, entries] of Object.entries(documents.platforms)) {
      if (!safeKey(platform) || !record(entries) || !Object.keys(entries).every(safeKey)) {
        throw new Error('Malformed manifest platform records');
      }
      platforms[platform] ??= {};
      for (const [arch, entry] of Object.entries(entries)) {
        platforms[platform][arch] = selectEntry(platforms[platform][arch], entry);
      }
    }
  }
  const entries = Object.values(platforms).flatMap(arches => Object.values(arches));
  const latest = [preferred.latest, earlier.latest, ...entries]
    .filter(entry => version(entry?.version))
    .reduce((greater, entry) => !greater || compare(entry.version, greater.version) > 0 ? entry : greater, null);
  return {
    ...earlier,
    ...preferred,
    latest: latest ? { ...preferred.latest, version: latest.version, ...(latest.date ? { date: latest.date } : {}) } : preferred.latest,
    platforms,
    versions: mergeHistory(preferred.versions || [], earlier.versions || []),
  };
}

function manifestForRelease(base, platform, entry, arch = publication.releaseArch(platform)) {
  const current = validate(base).platforms[platform]?.[arch];
  // Older interrupted runs may reconcile already-published bytes, but cannot move this platform backwards.
  if (version(current?.version) && compare(current.version, entry.version) > 0) return base;
  const note = entry.releaseNotesUrl;
  // The version's own line in the history is shared by its platforms: it names `vX.Y.Z`, which the first one sets.
  const source = entry.sourceUrl && publication.releaseSourceUrl(entry.version);
  const history = {
    version: entry.version, date: entry.date, downloads: { [platform]: { [arch]: entry.url } },
    changelog: `Version ${entry.version} release${note ? `. Release notes: ${note}` : ''}`,
    ...(note ? { releaseNotesUrl: note } : {}),
    ...(source ? { sourceUrl: source } : {}),
  };
  const prior = base.versions?.find(item => item.version === entry.version);
  const candidate = {
    platforms: { [platform]: { [arch]: entry } },
    versions: [{ ...history, ...prior, ...(note && !prior?.releaseNotesUrl ? {
      releaseNotesUrl: note, changelog: history.changelog,
    } : {}), ...(source && !prior?.sourceUrl ? {
      sourceUrl: source,
    } : {}), downloads: history.downloads }],
  };
  // Preserve the existing verified entry and timestamp on exact retries.
  return mergeManifests(base, candidate);
}

class Changed extends Error {}

async function uploadManifest(store, seed, platform, entry, arch = publication.releaseArch(platform)) {
  return (await uploadManifestWithBase(store, seed, platform, entry, arch)).doc;
}

/** #561: {@link uploadManifest}, answering also the manifest its write was computed from (`base`). */
async function uploadManifestWithBase(store, seed, platform, entry, arch = publication.releaseArch(platform)) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      const cloud = await store.read();
      const base = cloud.doc ? mergeManifests(cloud.doc, seed) : validate(seed);
      const doc = manifestForRelease(base, platform, entry, arch);
      if (!cloud.doc || !same(cloud.doc, doc)) await store.write(cloud.generation, doc);
      return { base, doc };
    } catch (error) {
      if (!(error instanceof Changed)) throw error;
    }
  }
  throw new Error('Download manifest kept changing in Cloud Storage');
}

async function synchronizeDocs(store, docs) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      const current = await docs.read();
      const cloud = await store.read();
      if (!cloud.doc) throw new Error('Published Cloud Storage manifest is missing');
      const merged = mergeManifests(cloud.doc, current.doc);
      if (!same(merged, cloud.doc)) {
        await store.write(cloud.generation, merged);
        continue;
      }
      const cloudText = cloud.text ?? encode(cloud.doc);
      if ((current.text ?? encode(current.doc)) !== cloudText) {
        await docs.write(current.sha, cloud.doc, cloudText);
        continue;
      }
      // A concurrent upload after the projection was written must be projected too.
      const latest = await store.read();
      if (latest.generation === cloud.generation) return { sha: current.sha, doc: current.doc, generation: cloud.generation };
    } catch (error) {
      if (!(error instanceof Changed)) throw error;
    }
  }
  throw new Error('Downloads manifest and docs did not converge');
}

async function verifyCloudView({ store, request, publicUrl, merged, expected, platform, bucket }) {
  const arch = publication.releaseArch(platform);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const response = await request(publicUrl, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Manifest verify failed: HTTP ${response.status} fetching ${publicUrl}`);
    const publicDoc = await response.json();
    const winner = publicDoc?.platforms?.[platform]?.[arch];
    if (winner?.version === expected.version && merged.platforms[platform]?.[arch]?.version === expected.version) {
      publication.assertManifest(publicDoc, expected, platform, merged.latest.version, true);
      return;
    }
    if (!version(winner?.version) || compare(winner.version, expected.version) <= 0) {
      throw new Error('Published manifest differs from release artifact');
    }

    // An apparently newer public tuple is not enough. Bind it to the live,
    // authenticated Storage generation before allowing it into docs recovery.
    const generation = response.headers?.get('x-goog-generation');
    if (!/^[1-9]\d*$/.test(generation ?? '')) throw new Error('Superseding manifest has no Storage generation');
    let live;
    try {
      live = await store.read();
    } catch (error) {
      if (error instanceof Changed) continue;
      throw error;
    }
    if (live.generation !== generation) {
      if (version(live.doc?.platforms?.[platform]?.[arch]?.version) &&
          compare(live.doc.platforms[platform][arch].version, expected.version) > 0) continue;
      throw new Error('Public supersession is not the current Cloud Storage generation');
    }
    if (!same(publicDoc, live.doc)) throw new Error('Public superseding manifest differs from its Storage generation');
    publication.assertArtifact(winner, bucket, platform);
    if (winner.releaseNotesUrl != null && winner.releaseNotesUrl !== publication.releaseNotesPageUrl(winner.version)) {
      throw new Error('Invalid release notes URL on superseding manifest');
    }
    if (winner.sourceUrl != null && !publication.isReleaseSourceUrl(winner.sourceUrl, winner.version, platform)) {
      throw new Error('Invalid source URL on superseding manifest');
    }
    publication.assertManifest(publicDoc, winner, platform, winner.version, true);
    return { generation, winner };
  }
  throw new Error('Could not match a stable superseding Cloud Storage generation');
}

function preconditionFailed(error) {
  return /(?:HTTP(?:Error)?|status)[: ]+412\b|conditionNotMet|Precondition Failed/i.test(String(error.stderr || error.message));
}

function createArtifact(bucket, filename, artifact, run = runCommand) {
  try {
    run('gcloud', ['storage', 'cp', artifact, `gs://${bucket}/${filename}`,
      '--if-generation-match=0', '--predefined-acl=publicRead'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 15 * 60_000 });
  } catch (error) {
    if (!preconditionFailed(error)) throw error;
  }
}

function gcsManifestStore(bucket, run = runCommand) {
  const url = `gs://${bucket}/downloads.json`;
  const call = args => run('gcloud', ['storage', ...args], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const details = error => String(error.stderr || error.message);
  const missing = error => /(?:HTTP(?:Error)?|status)[: ]+404\b|No URLs matched|matched no objects/i.test(details(error));
  return {
    read() {
      let generation;
      try {
        generation = call(['objects', 'describe', url, '--format=value(generation)']).trim();
      } catch (error) {
        if (missing(error)) return { generation: '0', doc: null };
        throw error;
      }
      if (!/^[1-9]\d*$/.test(generation)) throw new Error('Missing Cloud Storage object generation');
      try {
        const text = call(['cat', `${url}#${generation}`]);
        return { generation, doc: validate(JSON.parse(text)), text };
      } catch (error) {
        if (missing(error)) throw new Changed('Manifest generation replaced during read');
        throw error;
      }
    },
    write(generation, doc) {
      const dir = longTempDir('release-manifest-');
      try {
        const local = path.join(dir, 'downloads.json');
        fs.writeFileSync(local, encode(doc));
        call(['cp', local, url, `--if-generation-match=${generation}`,
          '--cache-control=no-cache, max-age=0', '--content-type=application/json', '--predefined-acl=publicRead']);
      } catch (error) {
        if (preconditionFailed(error)) {
          throw new Changed('Cloud Storage manifest generation changed');
        }
        throw error;
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

const managedCommit = 'Studio release publication:';

function gitManifestDocs(repo, relativePath, assertPath, waitForDeploy = publication.waitForDocsDeploy) {
  // The docs files are compared and written as bytes: no line-ending conversion on checkout or commit, whatever the
  // machine's git says (Git for Windows defaults core.autocrlf to true; a text=auto attribute follows core.eol).
  const git = (args, cwd = repo) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-C', cwd, ...args], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const inside = name => !path.isAbsolute(name) && name !== '..' && !name.startsWith('../');
  if (!inside(relativePath)) throw new Error('Docs path must be inside the repository');
  const remoteHead = () => {
    const sha = git(['ls-remote', '--exit-code', 'origin', 'refs/heads/main']).trim().split(/\s+/)[0];
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('Could not verify docs origin/main');
    git(['fetch', '--no-tags', 'origin', sha]);
    return sha;
  };

  const isManaged = commit => commit && git(['show', '-s', '--format=%s', commit]).startsWith(managedCommit);
  function managedWriter(sha, files) {
    const commit = git(['log', '-1', '--first-parent', '--format=%H', sha, '--', ...files]).trim();
    return isManaged(commit) ? commit : undefined;
  }

  function workflowForManifest(sha, platform, entry) {
    if (!entry) return undefined;
    const arch = publication.releaseArch(platform);
    const identity = record => [record?.version, record?.url, record?.sha256, record?.bytes, record?.releaseNotesUrl ?? null, record?.sourceUrl ?? null];
    const expected = identity(entry);
    const history = git(['log', '--first-parent', '--format=%H', sha, '--', relativePath]).trim().split(/\s+/);
    let writer;
    for (const commit of history.filter(Boolean)) {
      const candidate = JSON.parse(git(['show', `${commit}:${relativePath}`])).platforms?.[platform]?.[arch];
      if (!same(expected, identity(candidate))) break;
      writer = commit;
    }
    // Ordinary docs edits can retain a release tuple. Its originating managed
    // workflow is still the exact run required to report that release's success.
    return isManaged(writer) ? writer : undefined;
  }

  async function publish(expected, files, subject, immutable = false) {
    const previous = git(['log', '-1', '--first-parent', '--format=%H', `--grep=^${managedCommit}`, expected]).trim();
    if (previous) {
      try {
        await waitForDeploy(previous);
      } catch (failure) {
        // #565: no supersession recovery (the live deploy writes no receipts to prove one). The previous managed
        // publication's deploy must succeed first; a re-run after that re-projects from the current manifest.
        if (!(failure instanceof publication.DocsDeployError)) throw failure;
        throw new Error(`The docs deploy of the previous release publication ${previous} (run ${failure.run.id}) ended ` +
          `${failure.run.conclusion}. Re-run or fix that Deploy Docs run, then re-run this release; it re-projects downloads.json.`,
        { cause: failure });
      }
    }
    if (remoteHead() !== expected) throw new Changed('Docs main advanced before publication');

    const dir = longTempDir('release-docs-');
    const tree = path.join(dir, 'tree');
    let created = false;
    try {
      git(['worktree', 'add', '--detach', tree, expected]);
      created = true;
      const changed = [];
      for (const [name, bytes] of files) {
        if (!inside(name)) throw new Error('Docs path must be inside the repository');
        const target = path.join(tree, name);
        assertPath(tree, target);
        if (fs.existsSync(target)) {
          if (fs.readFileSync(target).equals(bytes)) continue;
          if (immutable) throw new Error(`Different release notes already published at ${name}`);
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
        changed.push(name);
      }
      if (!changed.length) return managedWriter(expected, files.map(([name]) => name)) ?? expected;

      git(['add', '--', ...changed], tree);
      git(['commit', '--only', '-m', `${managedCommit} ${subject}`, '--', ...changed], tree);
      const commit = git(['rev-parse', 'HEAD'], tree).trim();
      try {
        git(['push', 'origin', 'HEAD:refs/heads/main'], tree);
      } catch (error) {
        if (remoteHead() !== expected) throw new Changed('Docs main advanced during publication');
        throw error;
      }
      git(['merge-base', '--is-ancestor', commit, remoteHead()]);
      return commit;
    } finally {
      if (created) git(['worktree', 'remove', '--force', tree]);
      fs.rmdirSync(dir);
    }
  }

  return {
    read() {
      const sha = remoteHead();
      const text = git(['show', `${sha}:${relativePath}`]);
      return { sha, doc: validate(JSON.parse(text)), text };
    },
    workflowForManifest,
    write(expected, doc, text = encode(doc)) {
      return publish(expected, [[relativePath, Buffer.from(text)]], 'reconcile download links');
    },
    async publishNotes(version, files, bytes) {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        try {
          return await publish(remoteHead(), files.map(name => [name, bytes]), `release notes for v${version}`, true);
        } catch (error) {
          if (!(error instanceof Changed)) throw error;
        }
      }
      throw new Error('Docs main kept changing during release-note publication');
    },
  };
}

module.exports = { Changed, mergeManifests, manifestForRelease, uploadManifest, uploadManifestWithBase, synchronizeDocs, gcsManifestStore, gitManifestDocs, createArtifact, verifyCloudView, gcloudCommand, runCommand, longTempDir };
