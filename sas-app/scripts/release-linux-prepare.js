#!/usr/bin/env node
/**
 * #561 phase A: prepare a Linux release for review. On a release branch (never main), from the reviewed native payload
 * (`--inputs`: the core and plugin-host executables plus their inventories, as scripts/linux-payload.json selects, and the
 * folders `synth-presets` and `ableton-extension`, as scripts/release-folders.json pins):
 *
 *   1. bump the version as the commit the tags need (release-linux-bump.js: `Release vX.Y.Z`, the version fields only);
 *   2. stage the payload, build the app (`npm run build`: the installers package dist/ as it is), then build the .deb
 *      and the AppImage into dist/linux-<version>/;
 *   3. run the packaged smokes in containers (scripts/linux-real-audio-smoke/container; no network, no host data;
 *      recording-smoke.py records and attaches a take, and checks the no-input refusal; split-smoke.py splits a mix
 *      into four stems through sas_split_stems; sas-smoke.py makes a song with the sas command alone):
 *      real audio into a temporary null sink, the AppImage starting, the AppImage refusing where user namespaces are
 *      refused, and (given `--surge <a Surge XT .deb>`) the plugin editor opened and closed three times;
 *   4. write the acceptance record of these exact artifacts (linux-release-acceptance.js, which runs the publisher's
 *      own checks against it);
 *   5. commit the record on the branch.
 *
 * Nothing is pushed or uploaded. Open the PR with both commits; once it is merged, publish the same two files with
 * `npm run publish -- --platform linux --publish-built <the .deb> <the AppImage>`. Any rebuild needs a new record.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { bumpForLinuxRelease } = require('./release-linux-bump');

const APP_ROOT = path.resolve(__dirname, '..');
const KIT = path.join(APP_ROOT, 'scripts', 'linux-real-audio-smoke');
const IMAGE = 'sas-linux-smoke';
const RECORD = path.join('build', 'release-evidence', 'linux-release.json');
// A desktop's memory-lock limit (Ubuntu's default): Docker's own is below what the core needs to pin a clip.
const MEMLOCK = '--ulimit=memlock=8388608:8388608';

/** The container smokes: each one's docker arguments, and whether its output passed. */
function smokePlan({ deb, appimage, surge, out }) {
  const seccomp = path.join(KIT, 'container', 'no-userns.json');
  const mount = (from, to, mode = 'ro') => ['-v', `${from}:${to}:${mode}`];
  const base = name => ['run', '--rm', '--network', 'none', ...mount(path.join(KIT, 'container'), '/s'), ...mount(path.join(out, name), '/out', 'rw')];
  const lastJson = text => {
    const line = text.trim().split('\n').reverse().find(l => l.trim().startsWith('{'));
    try { return line ? JSON.parse(line) : null; } catch { return null; }
  };
  const smokes = [
    {
      name: 'real-audio', label: 'packaged real audio into a null sink (END ok)',
      // As installed by `sudo dpkg -i` (INSTALL_SUDO_USER: the after-install sets the audio group's memory-lock limit,
      // D-861), with the sandbox Chromium needs and no unprivileged user namespaces (as Ubuntu 24.04).
      args: [...base('real-audio'), MEMLOCK, '--cap-add', 'SYS_RESOURCE', '-e', 'INSTALL_SUDO_USER=fixture', '--cap-add', 'SYS_ADMIN',
        '--security-opt', `seccomp=${seccomp}`, ...mount(deb, '/w/x.deb'), ...mount(KIT, '/smoke'), IMAGE, 'bash', '/s/realaudio-container.sh', '/w/x.deb'],
      passed: text => /^END ok$/m.test(text) && !/^END FAIL$/m.test(text),
    },
    {
      name: 'appimage-start', label: 'AppImage start (API door, project created)',
      args: [...base('appimage-start'), '--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined',
        ...mount(appimage, '/w/app.AppImage'), IMAGE, 'python3', '/s/appimage-smoke.py', 'start'],
      passed: text => lastJson(text)?.verdict === 'PASS',
    },
    {
      name: 'appimage-refuse', label: 'AppImage sandbox refusal without user namespaces (points to the .deb)',
      args: [...base('appimage-refuse'), '--cap-add', 'SYS_ADMIN', '--security-opt', `seccomp=${seccomp}`,
        ...mount(appimage, '/w/app.AppImage'), IMAGE, 'python3', '/s/appimage-smoke.py', 'refuse'],
      passed: text => lastJson(text)?.verdict === 'PASS',
    },
    // #575 prep: store recording (SAS_STORE_RECORDING=1) through the headless API. A take from a null sink's monitor
    // is recorded, attached and compared with its source sample for sample; with no sound server the take is refused
    // with NO_INPUT_DEVICE and the device remediation (D-872).
    ...[['recording', 'take', 'packaged recording: a take identical to its source, attached to a track'],
      ['recording-no-input', 'no-input', 'packaged recording with no input: refused with NO_INPUT_DEVICE']].map(([name, mode, label]) => ({
      name, label,
      args: [...base(name), MEMLOCK, '--cap-add', 'SYS_ADMIN', '--security-opt', `seccomp=${seccomp}`, ...mount(deb, '/w/x.deb'),
        IMAGE, 'python3', '/s/recording-smoke.py', mode, '/w/x.deb'],
      passed: text => {
        const r = lastJson(text);
        return r?.verdict === 'PASS' && r.mode === mode;
      },
    })),
    // The sas command alone, on a system with no display and no Node.js: the .deb's, and the AppImage's own.
    ...[['deb', deb, '/w/x.deb', ['--cap-add', 'SYS_ADMIN', '--security-opt', `seccomp=${seccomp}`]],
      ['appimage', appimage, '/w/app.AppImage', ['--security-opt', 'seccomp=unconfined', '--security-opt', 'apparmor=unconfined']]].map(([mode, file, at, security]) => ({
      name: `sas-${mode}`, label: `the sas command of the ${mode === 'deb' ? '.deb' : 'AppImage'}, without a display: a song made, kept and found again`,
      args: [...base(`sas-${mode}`), ...security, ...mount(file, at), IMAGE, 'python3', '/s/sas-smoke.py', mode, at],
      passed: text => {
        const r = lastJson(text);
        return r?.verdict === 'PASS' && r.mode === `sas-${mode}`;
      },
    })),
    // One stem split through the headless API: a 30 s synthetic mix in, four stems of its length out, not all silent.
    {
      name: 'split', label: 'packaged stem split: four stems of the mix\'s length',
      args: [...base('split'), '--cap-add', 'SYS_ADMIN', '--security-opt', `seccomp=${seccomp}`, ...mount(deb, '/w/x.deb'),
        IMAGE, 'python3', '/s/split-smoke.py', '/w/x.deb'],
      passed: text => {
        const r = lastJson(text);
        return r?.verdict === 'PASS' && r.mode === 'split';
      },
    },
  ];
  if (surge) {
    smokes.push({
      name: 'editor', label: 'Surge XT editor opened and closed 3 times',
      args: [...base('editor'), '--cap-add', 'SYS_ADMIN', '--security-opt', `seccomp=${seccomp}`, ...mount(deb, '/w/x.deb'),
        ...mount(surge, '/w/surge.deb'), IMAGE, 'python3', '/s/editor-smoke.py', '/w/x.deb', '/w/surge.deb'],
      passed: text => {
        const r = lastJson(text);
        return Boolean(r?.door && r.create && r.alive && Array.isArray(r.rounds) && r.rounds.length === 3 &&
          r.rounds.every(x => x.open && x.window_shown && x.close && x.window_gone));
      },
    });
  }
  return smokes;
}

/**
 * Run phase A. `deps` replaces the effects (tests): `exec(cmd, args, opts)` for git, node and docker; `build` for the
 * two installers; `bump` for the version commit; `log`.
 */
async function prepareLinuxRelease({ type = 'patch', inputs, surge, manager, platform = process.platform, arch = process.arch, deps = {} }) {
  const exec = deps.exec ?? ((cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts }));
  const log = deps.log ?? console.log;
  const exists = deps.exists ?? (p => fs.existsSync(p));
  if (platform !== 'linux' || arch !== 'x64') throw new Error(`Phase A builds the Linux x64 release on Linux x64 (this is ${platform} ${arch})`);
  if (typeof inputs !== 'string' || !path.isAbsolute(inputs) || !exists(inputs)) throw new Error('--inputs must be the absolute directory of the reviewed native payload');
  for (const file of ['core-inventory.json', 'host-inventory.json']) {
    if (!exists(path.join(inputs, file))) throw new Error(`--inputs has no ${file}`);
  }
  if (surge !== undefined && (!path.isAbsolute(surge) || !exists(surge))) throw new Error('--surge must be the absolute path of a Surge XT .deb');
  exec('docker', ['version', '--format', '{{.Server.Version}}']);

  // 1. The version commit (refuses on main, or with the version files changed).
  const { version, commit: bumpCommit, branch } = (deps.bump ?? bumpForLinuxRelease)(manager, type);
  log(`1/5 Release v${version} committed on ${branch} (${bumpCommit})`);

  // 2. The payload and the installers.
  exec(process.execPath, [path.join(APP_ROOT, 'scripts', 'stage-linux-payload.js'), '--from', inputs], { cwd: APP_ROOT, stdio: 'inherit' });
  exec(process.execPath, [path.join(APP_ROOT, 'scripts', 'release-folders.js'), '--from', inputs], { cwd: APP_ROOT, stdio: 'inherit' });
  // The installer builders package dist/ as it stands (their contract is `npm run build && …`): build it from this tree.
  exec('npm', ['run', 'build'], { cwd: APP_ROOT, stdio: 'inherit' });
  const dist = deps.dist ?? path.join(APP_ROOT, 'dist', `linux-${version}`);
  const build = deps.build ?? {
    deb: out => require('./release-linux-deb').buildLinuxDeb({ appRoot: APP_ROOT, out }),
    appimage: out => require('./release-linux-appimage').buildLinuxAppImage({ appRoot: APP_ROOT, out }),
  };
  const deb = build.deb(path.join(dist, 'deb')).artifact;
  const appimage = build.appimage(path.join(dist, 'appimage')).artifact;
  log(`2/5 Built ${deb} and ${appimage}`);

  // 3. The smokes, each in its own container; any failure stops here (no record, no commit).
  const out = path.join(dist, 'smokes');
  exec('docker', ['build', '-q', '-t', IMAGE, path.join(KIT, 'container')]);
  const passed = [];
  for (const smoke of smokePlan({ deb, appimage, surge, out })) {
    fs.mkdirSync(path.join(out, smoke.name), { recursive: true });
    let text;
    try {
      text = exec('docker', smoke.args);
    } catch (error) {
      text = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    }
    fs.writeFileSync(path.join(out, `${smoke.name}.log`), text);
    if (!smoke.passed(text)) throw new Error(`The ${smoke.name} smoke failed (${path.join(out, `${smoke.name}.log`)}); no acceptance record was written`);
    passed.push(smoke.label);
    log(`3/5 smoke passed: ${smoke.label}`);
  }
  if (!surge) log('3/5 the editor smoke was not run (no --surge); the record says so');
  const smokes = `${passed.join('; ')}${surge ? '' : '; editor smoke not run'}`;

  // 4. The acceptance record (it runs the publisher's own checks against these files first).
  exec(process.execPath, [path.join(APP_ROOT, 'scripts', 'linux-release-acceptance.js'), '--deb', deb, '--appimage', appimage,
    '--inputs', inputs, '--smokes', smokes], { cwd: APP_ROOT, stdio: 'inherit' });
  log(`4/5 ${RECORD} written`);

  // 5. The record's commit, beside the version commit.
  const repo = path.dirname(APP_ROOT);
  const record = path.relative(repo, path.join(APP_ROOT, RECORD)).split(path.sep).join('/');
  exec('git', ['-C', repo, 'add', '--', record]);
  exec('git', ['-C', repo, 'commit', '--only', '-m', `The Linux acceptance record for v${version}`, '--', record]);
  log(`5/5 Committed the record. Push ${branch}, open its PR; after it is merged:`);
  log(`    npm run publish -- --platform linux --publish-built ${deb} ${appimage}`);
  return { version, branch, deb, appimage, smokes };
}

module.exports = { prepareLinuxRelease, smokePlan, IMAGE };
