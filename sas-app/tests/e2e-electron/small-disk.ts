import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { test } from '@playwright/test';

export type SmallDisk = { pull(): void; plug(): void; remove(): void };

/**
 * A disk of the test's own at the folder `at`, thrown away with `remove`. On macOS a disk image. On Linux a part of the
 * memory, which only a runner with mounts of its own can give:
 * `unshare --user --map-current-user --mount --keep-caps <the runner>`. Where there is none, the test is skipped.
 * `image` names where its content is kept while it is pulled out.
 */
export function smallDisk(at: string, image: string, size: `${number}m`): SmallDisk {
  const linux = process.platform === 'linux';
  test.skip(!linux && process.platform !== 'darwin', 'The small disk is for macOS and Linux');
  const run = (command: string, ...args: string[]) => execFileSync(command, args, { stdio: 'pipe' });
  const kept = linux ? `${image}-kept` : `${image}.sparseimage`;
  let there = false;
  const plug = (): void => {
    mkdirSync(at, { recursive: true });
    if (linux) run('mount', '--bind', kept, at); else run('hdiutil', 'attach', '-quiet', '-nobrowse', '-mountpoint', at, kept);
    there = true;
  };
  const pull = (): void => {
    if (linux) run('umount', '--lazy', at); else run('hdiutil', 'detach', '-quiet', '-force', at);
    there = false;
  };
  const remove = (): void => {
    if (there) pull();
    if (linux) run('umount', '--lazy', kept);
  };
  try {
    if (linux) {
      mkdirSync(kept);
      run('mount', '-t', 'tmpfs', '-o', `size=${size}`, `small${process.pid}`, kept);
    } else run('hdiutil', 'create', '-quiet', '-size', size, '-type', 'SPARSE', '-fs', 'HFS+', '-volname', `Small${process.pid}`, image);
    plug();
  } catch (error) {
    test.skip(true, `This computer makes no small disk here: ${String(error)}`);
  }
  return { pull, plug, remove };
}
