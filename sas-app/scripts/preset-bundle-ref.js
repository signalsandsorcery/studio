'use strict';

/**
 * Finds the bundled Surge XT preset set at a git ref by its marker file, not by its folder name, so the
 * PRESET_VERSION release gates keep working across a rename of the resource folder.
 *
 * A bundle is a direct child of `resources/` holding a `PRESET_VERSION` file and a `SurgeXT/` folder.
 * Content is compared by git object ids (the SurgeXT tree and the PRESET_VERSION blob), so a pure rename
 * reads as unchanged and a content change reads as changed whatever the folder is called.
 */
const { execFileSync } = require('child_process');

const MARKER = 'PRESET_VERSION';
const SET = 'SurgeXT';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** The bundle at `ref` as `{ dir, set, version }` (repo-relative dir, object ids), or null if there is none. */
function presetBundleAt(ref, cwd, resourcesDir = 'resources') {
  const prefix = git(['rev-parse', '--show-prefix'], cwd).trim();
  const root = (prefix + resourcesDir).replace(/\/+$/, '');
  const names = git(['ls-tree', '-r', '--full-name', '--name-only', ref, '--', resourcesDir], cwd)
    .split('\n')
    .filter(Boolean);
  const dirs = names
    .filter((name) => name.endsWith(`/${MARKER}`))
    .map((name) => name.slice(0, -(MARKER.length + 1)))
    .filter((dir) => dir.startsWith(`${root}/`) && !dir.slice(root.length + 1).includes('/'))
    .filter((dir) => names.some((name) => name.startsWith(`${dir}/${SET}/`)));
  if (dirs.length > 1) {
    throw new Error(`More than one preset bundle at ${ref}: ${dirs.join(', ')}`);
  }
  if (dirs.length === 0) return null;
  const dir = dirs[0];
  return {
    dir,
    set: git(['rev-parse', `${ref}:${dir}/${SET}`], cwd).trim(),
    version: git(['rev-parse', `${ref}:${dir}/${MARKER}`], cwd).trim(),
  };
}

/**
 * Whether the preset content and PRESET_VERSION changed between the merge base of `ref` and HEAD
 * (the same span as `git diff ref...HEAD`). With no bundle at the base, both count as changed.
 */
function presetChangesSince(ref, cwd, resourcesDir = 'resources') {
  const base = git(['merge-base', ref, 'HEAD'], cwd).trim();
  const after = presetBundleAt('HEAD', cwd, resourcesDir);
  if (!after) throw new Error('No preset bundle at HEAD (a resources/<folder> with PRESET_VERSION and SurgeXT/)');
  const before = presetBundleAt(base, cwd, resourcesDir);
  if (!before) return { presetsChanged: true, versionChanged: true, before: null, after };
  return {
    presetsChanged: before.set !== after.set,
    versionChanged: before.version !== after.version,
    before,
    after,
  };
}

module.exports = { presetBundleAt, presetChangesSince, MARKER, SET };
