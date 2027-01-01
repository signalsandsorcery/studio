#!/usr/bin/env node
/**
 * #561 phase A, step 1: the Linux release's version bump, as the commit its tags need. On a branch (never main), with
 * package.json and package-lock.json unchanged, it bumps both version fields (patch by default) and commits only them
 * as `Release vX.Y.Z`. That branch's PR also carries the acceptance record built from the bumped version; once it is
 * merged, `release.js --publish-built` tags `vX.Y.Z` at this commit (when no platform has that version yet).
 * Nothing is pushed.
 *
 *   node scripts/release-linux-bump.js [patch|minor|major]
 */
const path = require('path');

function bumpForLinuxRelease(manager, type = 'patch') {
  if (!['patch', 'minor', 'major'].includes(type)) throw new Error(`Unknown bump type: ${type}`);
  const app = path.dirname(manager.packagePath);
  const repo = path.dirname(app);
  const files = ['package.json', 'package-lock.json'].map(f => path.relative(repo, path.join(app, f)).split(path.sep).join('/'));
  const git = args => {
    const r = manager.git(repo, args);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
    return r.stdout.trim();
  };
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === 'main' || branch === 'HEAD') throw new Error('Bump on a release branch (its PR is reviewed and merged), not on main or a detached HEAD');
  if (git(['status', '--porcelain', '--', ...files]) !== '') throw new Error(`${files.join(' and ')} have uncommitted changes`);
  const version = manager.bumpVersion(type);
  git(['commit', '--only', '-m', `Release v${version}`, '--', ...files]);
  return { version, commit: git(['rev-parse', 'HEAD']), branch };
}

module.exports = { bumpForLinuxRelease };

if (require.main === module) {
  const { ReleaseManager } = require('./release');
  const manager = new ReleaseManager();
  try {
    const { version, commit, branch } = bumpForLinuxRelease(manager, process.argv[2] || 'patch');
    console.log(`Release v${version} committed at ${commit} on ${branch}. Build, smoke and record the acceptance, then open the PR.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
