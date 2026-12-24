/**
 * What this source is made without, and the tests that need it.
 *
 * The public source has no release payloads, no recorded material and no artwork of a release. A test that needs one of
 * them is skipped here BY NAME, with the missing file, and runs wherever the file is. So a red test is a fault again.
 *
 * A whole test file goes into LEFT_OUT (it cannot even be loaded); a single test uses `itWith`. A test that needs
 * nothing of the kind has no place here: mend it.
 */
const fs = require('fs');
const path = require('path');

const APP = path.resolve(__dirname, '../../..');

/** The missing file, and the test files that load it. */
const LEFT_OUT = {
  'errantry-tests-pi/goal-runner/fake-door.ts': ['cli', 'door-proxy', 'drivers', 'goal-runner', 'goal-spec', 'trace']
    .map((name) => `errantry-tests-pi/goal-runner/__tests__/${name}.test.ts`),
  'scripts/convert-e1/corpus.ts': ['scripts/__tests__/convert-e1.dry.test.ts'],
  'scripts/feature-census/album-shapes/build.ts': ['scripts/feature-census/__tests__/album-shapes.test.ts'],
};

const here = (file) => fs.existsSync(path.join(APP, file));
/** The test files that cannot be loaded here, as patterns for jest's `testPathIgnorePatterns`. */
const ignoredHere = () => Object.entries(LEFT_OUT).filter(([file]) => !here(file))
  .flatMap(([, tests]) => tests.map((test) => `[\\\\/]${test.replace(/[.\\]/g, '\\$&').replace(/\//g, '[\\\\/]')}$`));

/** A test that needs these files of the app: skipped, with the name of the first one that is missing. */
function itWith(files, name, run) {
  const missing = files.find((file) => !here(file));
  if (missing) it.skip(`${name} [not in this source: ${missing}]`, run);
  else it(name, run);
}

module.exports = { LEFT_OUT, here, ignoredHere, itWith };
