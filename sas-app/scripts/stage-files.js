'use strict';
/** The small file checks that staging and packaging share. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** The bytes of a real file; a link, a folder or a device is refused. */
function regular(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error(`Required regular file: ${file}`);
  return fs.readFileSync(file);
}

/** Refuses a destination outside `root`, or one that is reached through a link. A part that does not exist yet is fine. */
function assertStagePath(root, destination) {
  const relative = path.relative(root, destination);
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Stage destination escapes app root');
  let current = root;
  for (const segment of ['', ...relative.split(path.sep)]) {
    current = path.join(current, segment);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Stage path is a symlink: ${current}`);
  }
}

module.exports = { assertStagePath, regular, sha256 };
