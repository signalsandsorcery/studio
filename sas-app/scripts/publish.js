#!/usr/bin/env node
/**
 * #561: one entry point to publish Signals & Sorcery Studio for a platform.
 *
 *   npm run publish -- --platform mac [patch|minor|major|current] [-y] [--build-only | --publish-built]
 *   npm run publish -- --platform linux --prepare [patch|minor|major] --inputs <payload dir> [--surge <Surge XT .deb>]
 *   npm run publish -- --platform linux --publish-built <the .deb> <the AppImage>
 *   npm run publish -- --platform windows --publish-built <the NSIS installer>     (`win` is the same)
 *
 * `--platform` defaults to this machine's. A platform this machine cannot build and publish is refused before
 * anything else runs. Each platform publishes through the shared flow (release-platform.js): its installers uploaded
 * create-only and checked byte for byte, its own downloads.json keys, the docs projection deployed and checked on the
 * site, then its tags (`vX.Y.Z` for the first platform at that version, and `vX.Y.Z-<platform>`).
 * - mac: release.js, as `npm run release` runs it (the same prompts and arguments).
 * - linux: two phases. `--prepare` (phase A) bumps, builds, smokes and records the release on a branch for review;
 *   after its PR is merged, `--publish-built` (phase B) publishes exactly those files.
 * - windows (#562): the NSIS installer `dist:win` built, after its packaged smoke passed on a GitHub-hosted runner and
 *   was recorded (build/release-evidence/windows-release.json, release-platform-windows.js). The version is already
 *   the repo's; nothing is bumped.
 */
const path = require('path');

const HOSTS = { mac: ['darwin', 'arm64'], linux: ['linux', 'x64'], windows: ['win32', 'x64'] };
const HOST_PLATFORM = { darwin: 'mac', linux: 'linux', win32: 'windows' };
const ALIASES = { win: 'windows' };

const USAGE = `usage:
  npm run publish -- --platform mac [patch|minor|major|current] [-y] [--build-only | --publish-built]
  npm run publish -- --platform linux --prepare [patch|minor|major] --inputs <payload dir> [--surge <Surge XT .deb>]
  npm run publish -- --platform linux --publish-built <the .deb> <the AppImage>
  npm run publish -- --platform windows --publish-built <the NSIS installer>`;

/** `--platform <p>` (or this machine's) and the remaining arguments, checked against this machine. */
function parse(argv, { platform = process.platform, arch = process.arch } = {}) {
  const rest = [...argv];
  let target = HOST_PLATFORM[platform];
  const at = rest.indexOf('--platform');
  if (at >= 0) {
    target = Object.hasOwn(ALIASES, rest[at + 1] ?? '') ? ALIASES[rest[at + 1]] : rest[at + 1];
    rest.splice(at, 2);
  }
  if (!Object.hasOwn(HOSTS, target ?? '')) throw new Error(`Unknown platform: ${target}\n${USAGE}`);
  const [os, cpu] = HOSTS[target];
  if (platform !== os || arch !== cpu) {
    throw new Error(`The ${target} release is built and published on ${os} ${cpu}; this machine is ${platform} ${arch}`);
  }
  return { target, rest };
}

/** The value after `name`, removed from `rest`; undefined when absent. */
function take(rest, name) {
  const at = rest.indexOf(name);
  if (at < 0) return undefined;
  const value = rest[at + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} needs a value\n${USAGE}`);
  rest.splice(at, 2);
  return value;
}

/** Run one publication. `deps` replaces the release manager and phase A (tests). */
async function publish(argv, { platform = process.platform, arch = process.arch, env = process.env, deps = {} } = {}) {
  // npm runs a script named `publish` after `npm publish` too, and under `npm publish --dry-run` even though the
  // package is private (a real `npm publish` refuses a private package first). Only `npm run publish` publishes.
  if (env.npm_command === 'publish') throw new Error('npm publish does not release Studio: use npm run publish -- --platform <p>');
  const { target, rest } = parse(argv, { platform, arch });
  const { ReleaseManager } = deps.release ?? require('./release');
  const manager = deps.manager ?? new ReleaseManager();
  if (target === 'mac') {
    // release.js reads process.argv for its bump type and -y: hand it the same arguments `npm run release` would.
    process.argv = [process.argv[0], path.join(__dirname, 'release.js'), ...rest];
    manager.argv = rest;
    return manager.run();
  }
  if (target === 'windows') {
    if (rest[0] !== '--publish-built' || rest.length !== 2 || rest[1].startsWith('-')) {
      throw new Error(`Windows takes --publish-built <the NSIS installer>\n${USAGE}`);
    }
    manager.argv = rest;
    return manager.run();
  }
  if (rest[0] === '--prepare') {
    rest.shift();
    const inputs = take(rest, '--inputs');
    const surge = take(rest, '--surge');
    const type = rest.length === 0 ? 'patch' : rest[0];
    if (rest.length > 1 || !['patch', 'minor', 'major'].includes(type)) throw new Error(`Unexpected arguments: ${rest.join(' ')}\n${USAGE}`);
    const { prepareLinuxRelease } = deps.prepare ?? require('./release-linux-prepare');
    return prepareLinuxRelease({ type, inputs: inputs && path.resolve(inputs), surge: surge && path.resolve(surge), manager, platform, arch });
  }
  if (rest[0] === '--publish-built' && rest.length === 3) {
    manager.argv = rest;
    return manager.run();
  }
  throw new Error(`Linux takes --prepare or --publish-built <the .deb> <the AppImage>\n${USAGE}`);
}

module.exports = { publish, parse, USAGE };

if (require.main === module) {
  publish(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
