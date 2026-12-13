// The program and arguments the release runs for `gcloud`: `gcloud` itself on macOS and Linux (as before), and on
// Windows the SDK's own entry point (`lib\gcloud.py`) under its Python, since execFileSync cannot start gcloud.cmd.
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { gcloudCommand } = require('../release-manifest-coordination');

const never = () => { throw new Error('never asked'); };

test('gcloudCommand runs gcloud itself on macOS and Linux', () => {
  for (const platform of ['darwin', 'linux']) {
    assert.deepEqual(gcloudCommand(['storage', 'ls'], platform, {}, never), ['gcloud', ['storage', 'ls']]);
  }
});

test('gcloudCommand runs the SDK entry point under CLOUDSDK_PYTHON on Windows', () => {
  const root = path.join('C:', 'SDK', 'google-cloud-sdk');
  const env = { CLOUDSDK_PYTHON: path.join('C:', 'Py312', 'python.exe') };
  assert.deepEqual(gcloudCommand(['storage', 'cp', 'a b.exe', 'gs://x/y'], 'win32', env, () => root),
    [env.CLOUDSDK_PYTHON, [path.join(root, 'lib', 'gcloud.py'), 'storage', 'cp', 'a b.exe', 'gs://x/y']]);
});

test('gcloudCommand falls back to the bundled Python and honours CLOUDSDK_ROOT_DIR on Windows', () => {
  const root = path.join('D:', 'gcloud');
  assert.deepEqual(gcloudCommand(['info'], 'win32', { CLOUDSDK_ROOT_DIR: root }, never),
    [path.join(root, 'platform', 'bundledpython', 'python.exe'), [path.join(root, 'lib', 'gcloud.py'), 'info']]);
});
