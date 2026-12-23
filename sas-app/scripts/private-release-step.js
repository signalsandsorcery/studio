'use strict';
/**
 * The project's own releases run extra steps (signing, release checks, stem models) from files that are not part of the
 * public source. `privateReleaseStep` answers the step's module, or null when this checkout does not have the file. A
 * file that is present but fails to load still throws.
 */
const fs = require('node:fs');
const path = require('node:path');

function privateReleaseStep(name, folder = __dirname) {
  const file = path.join(folder, `${name}.js`);
  return fs.existsSync(file) ? require(file) : null;
}

module.exports = { privateReleaseStep };
