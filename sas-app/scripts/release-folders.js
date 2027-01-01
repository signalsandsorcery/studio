#!/usr/bin/env node
'use strict';
/**
 * The folders that a Linux package holds and that this repository cannot make: the presets of Surge XT, and the
 * extension for Ableton Live (its kit is not public). release-folders.json pins what is in them. electron-builder leaves
 * out a folder that is not there and says nothing, so the pack hooks ask here before and after packing.
 *
 *   node scripts/release-folders.js --from <absolute folder that holds them>    puts them into resources/
 *   node scripts/release-folders.js --pins <absolute folder that holds them>    prints the pins of a new version
 */
const fs = require('node:fs');
const path = require('node:path');
const { assertStagePath, regular, sha256 } = require('./stage-files');

const PINS = require('./release-folders.json');

/** Every file below a folder, by its path with `/`, in one order on every system. A link or a device is refused. */
function filesOf(root, below = '') {
  return fs.readdirSync(path.join(root, below), { withFileTypes: true }).flatMap((entry) => {
    const name = below ? `${below}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return filesOf(root, name);
    if (!entry.isFile()) throw new Error(`Neither a file nor a folder: ${path.join(root, name)}`);
    return [name];
  }).sort();
}

/** The pin of a folder: how many files, and one SHA-256 of their names and contents. */
function pinOf(root) {
  const files = filesOf(root);
  return { files: files.length, sha256: sha256(files.map((name) => `${sha256(regular(path.join(root, name)))}  ${name}\n`).join('')) };
}

/** Each pinned folder is in `root`, whole and as pinned. */
function assertReleaseFolders({ root, pins = PINS }) {
  for (const [folder, want] of Object.entries(pins)) {
    const at = path.join(root, folder);
    if (!fs.lstatSync(at, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not staged: ${folder} (${at})`);
    const got = pinOf(at);
    if (got.sha256 !== want.sha256) {
      throw new Error(`${folder} is not the pinned one: ${got.files} files, ${got.sha256}; want ${want.files} files, ${want.sha256} (${at})`);
    }
  }
}

/** Copies the pinned folders from `from` into `resources`. All are checked before any is replaced. */
function stageReleaseFolders({ from, resources, pins = PINS }) {
  if (typeof from !== 'string' || !path.isAbsolute(from)) throw new Error('--from must be an absolute folder');
  assertReleaseFolders({ root: from, pins });
  for (const folder of Object.keys(pins)) {
    const to = path.join(resources, folder);
    if (path.resolve(from, folder) === path.resolve(to)) continue;
    assertStagePath(resources, to);
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(path.join(from, folder), to, { recursive: true });
  }
  assertReleaseFolders({ root: resources, pins });
}

module.exports = { assertReleaseFolders, pinOf, stageReleaseFolders };

if (require.main === module) {
  const [what, folder] = process.argv.slice(2);
  try {
    if (what === '--from') {
      stageReleaseFolders({ from: folder, resources: path.resolve(__dirname, '..', 'resources') });
      console.log(`Staged ${Object.keys(PINS).join(' and ')}`);
    } else if (what === '--pins' && folder) {
      console.log(JSON.stringify(Object.fromEntries(Object.keys(PINS).map((name) => [name, pinOf(path.join(folder, name))])), null, 2));
    } else {
      throw new Error('Usage: release-folders.js --from <absolute folder> | --pins <folder>');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
