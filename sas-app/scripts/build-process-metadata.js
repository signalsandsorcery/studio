#!/usr/bin/env node
/** Production helper build/stage. Import is inert; tests inject the command runner. */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const c = require('./rust-release-contract');
const artifact = require('./process-metadata-artifact');
function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', timeout: 60000, maxBuffer: 65536, ...options }).trim();
}
function buildHelper(appRoot, deps = {}) {
  const invoke = deps.run || run;
  if ((deps.platform || process.platform) !== 'darwin' || (deps.arch || process.arch) !== 'arm64') throw new Error('Helper requires macOS arm64');
  (deps.assertIdle || c.assertAppIdle)();
  const resources = path.join(appRoot, 'resources');
  const parent = path.join(resources, 'release-smoke');
  const dest = path.join(parent, 'arm64');
  c.assertStagePath(appRoot, dest);
  fs.mkdirSync(parent, { recursive: true });
  // A failed new attempt must not leave an old complete stage eligible for packaging.
  if (fs.existsSync(dest)) {
    for (const name of ['staged-from.json', 'packaged-helper.json']) fs.rmSync(path.join(dest, name), { force: true });
  }
  const temp = fs.mkdtempSync(path.join(parent, '.build-'));
  fs.chmodSync(temp, 0o700);
  const execute = (cmd, args, options = {}) => invoke(cmd, args, { ...options, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', HOME: temp, TMPDIR: temp } });
  try {
    const appSourceSha256 = c.sourceHash(appRoot), inputs = artifact.inputs(appRoot);
    const compiler = execute('/usr/bin/xcrun', ['--sdk', 'macosx', '--find', 'clang']);
    const sdkPath = execute('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path']);
    const sdkVersion = execute('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-version']);
    const sdkBuild = execute('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-build-version']);
    if (!path.isAbsolute(compiler) || !path.isAbsolute(sdkPath) || !sdkVersion || !sdkBuild) throw new Error('Incomplete local SDK identity');
    const compilerVersion = execute(compiler, ['--version']);
    const output = path.join(temp, artifact.NAME);
    const args = artifact.compileArgs(appRoot, sdkPath, output);
    execute(compiler, args, { cwd: appRoot });
    fs.chmodSync(output, 0o755);
    const unsignedSha256 = c.sha256(artifact.binary(output));
    if (c.sourceHash(appRoot) !== appSourceSha256 || !c.sameMap(inputs, artifact.inputs(appRoot))) throw new Error('Helper inputs changed while building');
    const stage = path.join(temp, 'stage'); fs.mkdirSync(stage, { mode: 0o700 });
    fs.copyFileSync(output, path.join(stage, artifact.NAME), fs.constants.COPYFILE_EXCL);
    fs.chmodSync(path.join(stage, artifact.NAME), 0o755);
    if (c.sha256(artifact.binary(path.join(stage, artifact.NAME))) !== unsignedSha256) throw new Error('Helper copied bytes differ');
    const manifest = { schema: 1, protocol: 1, complete: true, arch: 'arm64', deploymentTarget: artifact.TARGET, inputs, appSourceSha256, compiler, compilerVersion, sdkPath, sdkVersion, sdkBuild, args, unsignedSha256 };
    fs.writeFileSync(path.join(stage, 'staged-from.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    // Only this helper's destination is replaced; no shared build tree or dependency is modified.
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true });
    fs.renameSync(stage, dest);
    fs.rmSync(temp, { recursive: true, force: true });
    return artifact.validate(appRoot, resources);
  } catch (error) {
    if (fs.existsSync(dest)) fs.rmSync(path.join(dest, 'staged-from.json'), { force: true });
    throw error;
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
module.exports = { buildHelper };
if (require.main === module) {
  try { buildHelper(path.resolve(__dirname, '..')); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
