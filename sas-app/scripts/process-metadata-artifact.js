/** Independent app-authored native inventory; never attributed to Rust core/child pins. */
const fs = require('fs');
const path = require('path');
const c = require('./rust-release-contract');
const NAME = 'owned-process-metadata';
const RELATIVE = `release-smoke/arm64/${NAME}`;
const TARGET = '11.0';
const INPUTS = ['native/owned-process-metadata/owned-process-metadata.c', 'native/owned-process-metadata/LICENSE', 'native/owned-process-metadata/README.md', 'scripts/build-process-metadata.js', 'scripts/process-metadata-artifact.js'];
const HASH = /^[a-f0-9]{64}$/;
function inputs(appRoot) { return Object.fromEntries(INPUTS.map(name => [name, c.sha256(c.regular(path.join(appRoot, name)))])); }
function binary(file, stat = fs.lstatSync) {
  const st = stat(file);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o7777) !== 0o755) throw new Error('Unsafe process metadata helper mode/type');
  const bytes = c.assertArm64(file);
  if (bytes.length > 1024 * 1024 || bytes.readUInt32LE(12) !== 2) throw new Error('Invalid process metadata executable');
  return bytes;
}
function compileArgs(appRoot, sdkPath, output) {
  return ['-arch', 'arm64', '-isysroot', sdkPath, `-mmacosx-version-min=${TARGET}`, '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-fstack-protector-strong', path.join(appRoot, INPUTS[0]), '-lproc', '-o', output];
}
function validate(appRoot, resources, packaged = false) {
  const dir = path.join(resources, 'release-smoke/arm64');
  c.assertStagePath(resources, dir);
  if (fs.readdirSync(path.dirname(dir)).join(',') !== 'arm64') throw new Error('Unexpected helper architecture inventory');
  const names = [NAME, 'staged-from.json', ...(packaged ? ['packaged-helper.json'] : [])].sort();
  if (JSON.stringify(fs.readdirSync(dir).sort()) !== JSON.stringify(names)) throw new Error('Incomplete/extra process metadata inventory');
  const m = c.readJson(path.join(dir, 'staged-from.json'));
  if (m.schema !== 1 || m.complete !== true || m.protocol !== 1 || m.deploymentTarget !== TARGET || m.arch !== 'arm64' ||
      !c.sameMap(m.inputs, inputs(appRoot)) || m.appSourceSha256 !== c.sourceHash(appRoot) || !HASH.test(m.unsignedSha256 || '') ||
      !['compiler', 'compilerVersion', 'sdkVersion', 'sdkBuild', 'sdkPath'].every(key => typeof m[key] === 'string' && m[key].length > 0 && m[key].length < 8192) || !path.isAbsolute(m.compiler) || !path.isAbsolute(m.sdkPath) || !Array.isArray(m.args) || typeof m.args.at(-1) !== 'string' || !path.isAbsolute(m.args.at(-1)) || JSON.stringify(m.args) !== JSON.stringify(compileArgs(appRoot, m.sdkPath, m.args.at(-1)))) throw new Error('Stale/incomplete process metadata stage');
  const stageReceiptSha256 = c.sha256(c.regular(path.join(dir, 'staged-from.json')));
  const receipt = packaged ? c.readJson(path.join(dir, 'packaged-helper.json')) : null;
  if (packaged && (receipt.schema !== 1 || receipt.protocol !== 1 || receipt.stageReceiptSha256 !== stageReceiptSha256 || receipt.unsignedSha256 !== m.unsignedSha256)) throw new Error('Stale signed process metadata receipt');
  const digest = c.sha256(binary(path.join(dir, NAME)));
  if (digest !== (packaged ? receipt.sha256 : m.unsignedSha256)) throw new Error('Process metadata helper bytes differ');
  return { schema: 1, relativePath: RELATIVE, sha256: digest, stageReceiptSha256 };
}
module.exports = { NAME, RELATIVE, TARGET, INPUTS, inputs, binary, compileArgs, validate };
